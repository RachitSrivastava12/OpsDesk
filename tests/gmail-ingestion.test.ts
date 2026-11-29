// Gmail ingestion modes: label-based (default, preserved for existing workspaces) and all incoming
// email (dedicated support mailboxes, confirmed by an administrator). Covers activation and
// confirmation, mode switching, duplicate prevention, the historical-mail guard, exclusion filters,
// automatic-reply loop protection, polling/push/watch scope and tenant-safe reconnection.

import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.ts';
import { db } from '../src/db.ts';
import { ingestGmailMessage, MAX_THREAD_MESSAGES_PER_HOUR } from '../src/inbound.ts';
import { sweepDueWork } from '../src/integration-worker.ts';
import { gmailTokenData, parseGmailMessage, setGoogleJwks, syncGmailAccount, type GmailMessage } from '../src/integrations/gmail.ts';
import { setProviderFetch } from '../src/integrations/http.ts';
import { setJobDispatcher, type JobData } from '../src/jobs.ts';
import { composeFetch, FakeGoogle } from './fakes.ts';
import { browserClient, createFixture, startServer, type Fixture } from './helpers.ts';

let srv: Awaited<ReturnType<typeof startServer>>;
let google: FakeGoogle;
let fx: Fixture;
let jobs: JobData[];

beforeAll(async () => {
  srv = await startServer();
});
afterAll(async () => {
  await srv.close();
});
beforeEach(async () => {
  google = new FakeGoogle();
  google.mailbox = `support-${randomBytes(4).toString('hex')}@shop.example`;
  setProviderFetch(composeFetch(google.handler));
  jobs = [];
  setJobDispatcher(async (d) => void jobs.push(d));
  fx = await createFixture();
});
afterEach(() => {
  setProviderFetch(undefined);
  setJobDispatcher(undefined);
});

/** A connected mailbox as created before ingestion modes existed (no mode fields are written). */
async function connectMailbox(orgId: string, opts: { label?: string | null } = {}) {
  const a = await db.gmailAccount.create({
    data: { orgId, emailAddress: google.mailbox, status: 'CONNECTED', connectedAt: new Date(), labelId: opts.label === undefined ? 'Label_support' : opts.label, labelName: opts.label === null ? null : 'Support', backfillDays: 2 },
  });
  return db.gmailAccount.update({
    where: { id: a.id },
    data: { ...gmailTokenData(a, { access_token: google.issue(), expires_in: 3600, refresh_token: '1//fake-initial-refresh-token-xxxxxxxx', scope: google.grantScopes }), activeEmailAddress: google.mailbox },
  });
}
const sync = (id: string) => syncGmailAccount(id, ingestGmailMessage);
const settings = (body: Record<string, unknown>, token = fx.adminToken) => srv.request('PUT', '/api/integrations/gmail/settings', { token, body });
const activateAllInbox = (extra: Record<string, unknown> = {}) => settings({ mode: 'ALL_INBOX', confirmAllInbox: true, ...extra });
const account = () => db.gmailAccount.findUniqueOrThrow({ where: { orgId: fx.org.id } });
const gmailTickets = () => db.supportTicket.findMany({ where: { orgId: fx.org.id, source: 'GMAIL' }, orderBy: { createdAt: 'asc' } });
const ignoredReasons = async () => (await db.inboundMessage.findMany({ where: { orgId: fx.org.id, status: 'IGNORED' } })).map((m) => `${m.subject}: ${m.ignoreReason}`);
const asGmail = (m: ReturnType<FakeGoogle['add']>): GmailMessage => ({
  id: m.id,
  threadId: m.threadId,
  labelIds: m.labelIds,
  internalDate: m.internalDate,
  payload: { mimeType: 'text/plain', headers: Object.entries(m.headers).map(([name, value]) => ({ name, value })), body: { data: Buffer.from(m.text ?? 'hello').toString('base64url') } },
});
const HOUR = 3_600_000;

describe('label mode (existing workspaces are preserved)', () => {
  it('defaults pre-existing mailboxes to label mode through an additive migration', async () => {
    const a = await connectMailbox(fx.org.id);
    expect(a).toMatchObject({ ingestionMode: 'LABEL', labelId: 'Label_support', ingestionConfirmedAt: null, importFrom: null });

    // The migration only adds a type and columns: it never drops, rewrites or deletes data.
    const dir = 'prisma/migrations';
    const migration = readdirSync(dir).find((d) => d.endsWith('_gmail_ingestion_mode'))!;
    const sql = readFileSync(`${dir}/${migration}/migration.sql`, 'utf8').replace(/--.*$/gm, '');
    expect(sql).toMatch(/ADD COLUMN "ingestionMode" "GmailIngestionMode" NOT NULL DEFAULT 'LABEL'/);
    expect(sql).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE|RENAME)\b/i);

    google.add({ from: 'Friend <friend@example.com>', subject: 'Dinner?', text: 'personal', labelIds: ['INBOX'] });
    google.add({ from: 'Alex <alex@example.com>', subject: 'Order help', text: 'Where is NS-1004?' });
    expect(await sync(a.id)).toMatchObject({ created: 1 });
    expect(google.listCalls.at(-1)!.get('labelIds')).toBe('Label_support');
    expect(google.listCalls.at(-1)!.get('q')).not.toMatch(/-in:spam/); // label mode query is unchanged

    google.add({ from: 'Friend <friend@example.com>', subject: 'Movie?', text: 'personal', labelIds: ['INBOX'] });
    expect(await sync(a.id)).toMatchObject({ created: 0 });
    expect(google.historyCalls.at(-1)!.get('labelId')).toBe('Label_support');
    expect((await gmailTickets()).map((t) => t.subject)).toEqual(['Order help']);

    const status = await srv.request('GET', '/api/integrations/status', { token: fx.adminToken });
    expect(status.body.gmail).toMatchObject({ ingestionMode: 'LABEL', ingestionConfigured: true, labelName: 'Support' });
  });

  it('keeps label-mode filtering as before (Gmail categories are not filtered when the user labelled the mail)', () => {
    const msg = { id: 'x', threadId: 't', labelIds: ['INBOX', 'CATEGORY_PROMOTIONS', 'Label_support'], payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'alex@example.com' }, { name: 'Subject', value: 'Help' }, { name: 'Feedback-ID', value: 'a:b' }], body: { data: Buffer.from('hi').toString('base64url') } } };
    expect(parseGmailMessage(msg, 'support@shop.example').ignoreReason).toBeNull();
    expect(parseGmailMessage(msg, 'support@shop.example', new Set(), { mode: 'ALL_INBOX' }).ignoreReason).toMatch(/newsletter or promotion/);
  });

  it('does not offer the whole inbox as a "label" (that requires the confirmed all-incoming mode)', async () => {
    await connectMailbox(fx.org.id, { label: null });
    const r = await settings({ labelId: 'INBOX', backfillDays: 0 });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/All incoming emails/);
    // A mailbox that was already configured with INBOX as its label keeps working.
    await db.gmailAccount.update({ where: { orgId: fx.org.id }, data: { labelId: 'INBOX', labelName: 'INBOX' } });
    expect((await settings({ labelId: 'INBOX', backfillDays: 1 })).status).toBe(200);
  });
});

describe('all incoming emails mode', () => {
  it('requires an administrator’s explicit confirmation and records it', async () => {
    const a = await connectMailbox(fx.org.id, { label: null });
    expect(await sync(a.id)).toEqual({ skipped: true }); // nothing configured yet

    const unconfirmed = await settings({ mode: 'ALL_INBOX' });
    expect(unconfirmed.status).toBe(400);
    expect(JSON.stringify(unconfirmed.body)).toMatch(/access to every incoming email.*automatic replies/);
    expect((await settings({ mode: 'ALL_INBOX', confirmAllInbox: false })).status).toBe(400);
    expect((await account()).ingestionMode).toBe('LABEL');
    expect(await sync(a.id)).toEqual({ skipped: true });
    expect((await activateAllInbox()).status).toBe(200);
    expect((await account()).ingestionMode).toBe('ALL_INBOX');
  });

  it('activation: viewers are refused, history is capped, and only new mail is the default', async () => {
    await connectMailbox(fx.org.id, { label: null });
    expect((await settings({ mode: 'ALL_INBOX', confirmAllInbox: true }, fx.viewerToken)).status).toBe(403);
    expect((await activateAllInbox({ backfillDays: 30 })).status).toBe(400);
    expect((await activateAllInbox({ labelId: 'Label_support' })).status).toBe(400);
    expect((await account()).ingestionMode).toBe('LABEL');

    const before = Date.now();
    const r = await activateAllInbox();
    expect(r.status).toBe(200);
    expect(r.body.gmail).toMatchObject({ ingestionMode: 'ALL_INBOX', ingestionConfigured: true, backfillDays: 0, health: 'awaiting_sync' });
    const a = await account();
    expect(a).toMatchObject({ ingestionMode: 'ALL_INBOX', ingestionConfirmedBy: fx.admin.id, historyId: null });
    expect(a.importFrom!.getTime()).toBeGreaterThan(before - 5 * 60_000); // "from activation onward" (small clock-skew grace)
    expect(await db.auditEvent.findFirst({ where: { orgId: fx.org.id, action: 'integration.gmail_all_inbox_confirmed' } })).toMatchObject({ actorId: fx.admin.id });
    expect(jobs).toContainEqual({ kind: 'gmail-sync', accountId: a.id });

    // Re-saving while already active needs no new confirmation and does not move the cutoff.
    expect((await settings({ mode: 'ALL_INBOX', backfillDays: 1 })).status).toBe(200);
    expect((await account()).importFrom).toEqual(a.importFrom);
  });

  it('imports incoming inbox mail without any label, and excludes everything that is not a customer writing in', async () => {
    const a = await connectMailbox(fx.org.id, { label: null });
    // Mail that was already in the inbox before activation.
    google.add({ from: 'Old <old@example.com>', subject: 'Historical 1h', text: 'old', labelIds: ['INBOX'], internalDate: String(Date.now() - HOUR) });
    google.add({ from: 'Older <older@example.com>', subject: 'Historical 3d', text: 'old', labelIds: ['INBOX'], internalDate: String(Date.now() - 3 * 24 * HOUR) });
    await activateAllInbox();

    const inbox = ['INBOX'];
    google.add({ from: 'Alex Morgan <alex@example.com>', subject: 'Where is NS-1004?', text: 'Hi, where is my order?', labelIds: inbox });
    google.add({ from: 'Spammer <spam@example.net>', subject: 'Spam', text: 'buy', labelIds: ['INBOX', 'SPAM'] });
    google.add({ from: 'Trash <t@example.net>', subject: 'Trash', text: 'x', labelIds: ['INBOX', 'TRASH'] });
    google.add({ from: google.mailbox, subject: 'Draft', text: 'x', labelIds: ['INBOX', 'DRAFT'] });
    google.add({ from: google.mailbox, subject: 'Outgoing', text: 'x', labelIds: ['INBOX', 'SENT'] });
    google.add({ from: `Me <${google.mailbox}>`, subject: 'Self-sent note', text: 'note to self', labelIds: inbox });
    google.add({ from: 'Shop News <hello@brand.example>', subject: 'Newsletter', text: 'sale', labelIds: inbox, headers: { 'List-Unsubscribe': '<mailto:u@brand.example>' } });
    google.add({ from: 'Deals <deals@brand.example>', subject: 'Promotion', text: 'sale', labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'] });
    google.add({ from: 'Vendor <team@vendor.example>', subject: 'Bulk campaign', text: 'hi', labelIds: inbox, headers: { 'Feedback-ID': '123:campaign:esp' } });
    google.add({ from: 'Alerts <alerts@monitoring.example>', subject: 'Notification', text: 'cpu high', labelIds: inbox });
    google.add({ from: 'App <noreply+orders@app.example>', subject: 'No-reply', text: 'receipt', labelIds: inbox });
    google.add({ from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', subject: 'Bounce', text: 'failed', labelIds: inbox });
    google.add({ from: 'Relay <relay@isp.example>', subject: 'Undeliverable: Re: your order', text: 'failed', labelIds: inbox, headers: { 'X-Failed-Recipients': 'gone@example.com' } });
    google.add({ from: 'Priya <priya@example.com>', subject: 'Automatic reply: Re: your ticket', text: 'I am out of office', labelIds: inbox });
    google.add({ from: 'Bot <bot@service.example>', subject: 'Auto', text: 'x', labelIds: inbox, headers: { 'Auto-Submitted': 'auto-generated' } });
    google.add({ from: 'Ops <ops@shop.example>', subject: 'OpsDesk copy', text: 'x', labelIds: inbox, headers: { 'X-OpsDesk-Message': 'abc' } });

    expect(await sync(a.id)).toMatchObject({ created: 1 });
    const list = google.listCalls.at(-1)!;
    expect(list.get('labelIds')).toBe('INBOX');
    expect(list.get('q')).toMatch(/-in:spam -in:trash -in:drafts -in:sent .*-from:me .*-category:promotions/);
    const tickets = await gmailTickets();
    expect(tickets.map((t) => t.subject)).toEqual(['Where is NS-1004?']);
    expect(tickets[0]).toMatchObject({ customerEmail: 'alex@example.com', identity: 'VERIFIED_EMAIL' });

    const reasons = await ignoredReasons();
    for (const [subject, reason] of [
      ['Spam', /spam or trash/],
      ['Trash', /spam or trash/],
      ['Draft', /draft/],
      ['Outgoing', /sent by this mailbox/],
      ['Self-sent note', /sent by this mailbox/],
      ['Newsletter', /mailing list or newsletter/],
      ['Promotion', /newsletter or promotion/],
      ['Bulk campaign', /bulk or marketing/],
      ['Notification', /automated notification sender/],
      ['No-reply', /no-reply sender/],
      ['Bounce', /delivery notification/],
      ['Undeliverable: Re: your order', /delivery notification/],
      ['Automatic reply: Re: your ticket', /auto-reply/],
      ['Auto', /automated message/],
      ['OpsDesk copy', /OpsDesk outgoing/],
    ] as const) {
      expect(reasons.find((r) => r.startsWith(`${subject}:`)), subject).toMatch(reason);
    }
    // Historical mail was never fetched, recorded or turned into a ticket.
    expect(await db.inboundMessage.count({ where: { orgId: fx.org.id, subject: { startsWith: 'Historical' } } })).toBe(0);

    // Incremental sync reads the inbox through history, still without a label.
    google.add({ from: 'Dana <dana@example.com>', subject: 'Broken lamp', text: 'My headlamp broke', labelIds: inbox });
    google.add({ from: 'Archived <arch@example.com>', subject: 'Archived by a filter', text: 'x', labelIds: ['Label_other'] });
    expect(await sync(a.id)).toMatchObject({ created: 1 });
    expect(google.historyCalls.at(-1)!.get('labelId')).toBe('INBOX');
    expect((await gmailTickets()).map((t) => t.subject)).toEqual(['Where is NS-1004?', 'Broken lamp']);
  });

  it('never processes mail received before activation, even after a history reset or a direct ingest', async () => {
    const a = await connectMailbox(fx.org.id, { label: null });
    const old = google.add({ from: 'Old <old@example.com>', subject: 'Historical', text: 'refund me please', labelIds: ['INBOX'], internalDate: String(Date.now() - 30 * 60_000) });
    await activateAllInbox();
    const activated = await account();
    await sync(a.id);

    // Expired history id: the recovery rescan window (last sync - 1h) reaches before activation, but
    // is clamped to the activation cutoff.
    google.historyExpired = true;
    await db.gmailAccount.update({ where: { id: a.id }, data: { lastSyncAt: new Date(Date.now() - 5 * HOUR) } });
    google.add({ from: 'New <new@example.com>', subject: 'After activation', text: 'Where is my order? It has not arrived.', labelIds: ['INBOX'] });
    expect(await sync(a.id)).toMatchObject({ created: 1 });
    const after = Number(/after:(\d+)/.exec(google.listCalls.at(-1)!.get('q')!)![1]) * 1000;
    expect(after).toBeGreaterThanOrEqual(Math.floor(activated.importFrom!.getTime() / 1000) * 1000);

    // Defence in depth: even if Gmail hands over an old message, ingestion refuses it.
    expect(await ingestGmailMessage(await account(), asGmail(old))).toBe('ignored');
    expect(await db.inboundMessage.count({ where: { orgId: fx.org.id, gmailMessageId: old.id } })).toBe(0);
    expect((await gmailTickets()).map((t) => t.subject)).toEqual(['After activation']);
  });

  it('bounds an optional history import to the chosen window', async () => {
    const a = await connectMailbox(fx.org.id, { label: null });
    google.add({ from: 'Recent <recent@example.com>', subject: 'Two hours ago', text: 'I would like a refund for my order.', labelIds: ['INBOX'], internalDate: String(Date.now() - 2 * HOUR) });
    google.add({ from: 'Stale <stale@example.com>', subject: 'Three days ago', text: 'I would like a refund for my order.', labelIds: ['INBOX'], internalDate: String(Date.now() - 3 * 24 * HOUR) });
    await activateAllInbox({ backfillDays: 1 });
    expect(await sync(a.id)).toMatchObject({ created: 1 });
    expect((await gmailTickets()).map((t) => t.subject)).toEqual(['Two hours ago']);
  });
});

describe('switching ingestion modes', () => {
  it('switches both ways without duplicate tickets, and requires confirmation each time all-incoming is entered', async () => {
    const a = await connectMailbox(fx.org.id);
    google.add({ from: 'Alex <alex@example.com>', subject: 'Labelled A', text: 'help please', internalDate: String(Date.now() - 20 * 60_000) });
    google.add({ from: 'Priya <priya@example.com>', subject: 'Unlabelled B', text: 'help please', labelIds: ['INBOX'], internalDate: String(Date.now() - 10 * 60_000) });
    expect(await sync(a.id)).toMatchObject({ created: 1 });

    // Label → all incoming, with a 1-day window that overlaps the mail already imported.
    expect((await activateAllInbox({ backfillDays: 1 })).status).toBe(200);
    expect(await sync(a.id)).toMatchObject({ created: 1, duplicate: 1 });
    expect((await gmailTickets()).map((t) => t.subject)).toEqual(['Labelled A', 'Unlabelled B']);
    // A second pass over the same mail changes nothing.
    await db.gmailAccount.update({ where: { id: a.id }, data: { historyId: null } });
    expect(await sync(a.id)).toMatchObject({ created: 0, appended: 0 });
    expect(await db.supportTicket.count({ where: { orgId: fx.org.id, source: 'GMAIL' } })).toBe(2);
    expect(await db.inboundMessage.count({ where: { orgId: fx.org.id } })).toBe(2);

    // All incoming → label: no confirmation needed; the previous label is remembered; unlabelled mail stops.
    const back = await settings({ mode: 'LABEL', labelId: 'Label_support', backfillDays: 0 });
    expect(back.body.gmail).toMatchObject({ ingestionMode: 'LABEL', labelName: 'Support', ingestionConfirmedAt: null });
    google.add({ from: 'Dana <dana@example.com>', subject: 'Unlabelled C', text: 'hello', labelIds: ['INBOX'] });
    google.add({ from: 'Alex <alex@example.com>', subject: 'Labelled D', text: 'hello again' });
    expect(await sync(a.id)).toMatchObject({ created: 1 });
    expect((await gmailTickets()).map((t) => t.subject)).toEqual(['Labelled A', 'Unlabelled B', 'Labelled D']);

    // Re-entering all-incoming mode requires a fresh confirmation.
    expect((await settings({ mode: 'ALL_INBOX' })).status).toBe(400);
    expect((await account()).ingestionMode).toBe('LABEL');
    expect(await db.auditEvent.count({ where: { orgId: fx.org.id, action: 'integration.gmail_settings_updated' } })).toBe(2);
  });

  it('keeps follow-ups in the same thread on the same ticket across a mode switch', async () => {
    const a = await connectMailbox(fx.org.id);
    google.add({ from: 'Alex <alex@example.com>', subject: 'Where is NS-1002?', text: 'status?', threadId: 'thr-switch' });
    await sync(a.id);
    await activateAllInbox();
    google.add({ from: 'Alex <alex@example.com>', subject: 'Re: Where is NS-1002?', text: 'Any news?\n\nOn Mon, Support wrote:\n> old', threadId: 'thr-switch', labelIds: ['INBOX'] });
    expect(await sync(a.id)).toMatchObject({ appended: 1, created: 0 });
    const [ticket] = await gmailTickets();
    expect(await db.inboundMessage.findFirstOrThrow({ where: { orgId: fx.org.id, status: 'APPENDED' } })).toMatchObject({ ticketId: ticket!.id, bodyText: 'Any news?' });
  });
});

describe('automatic reply loops', () => {
  it('ignores auto-replies and hands a runaway thread to a human instead of replying again', async () => {
    await db.organization.update({ where: { id: fx.org.id }, data: { emailAutomationEnabled: true } });
    const a = await connectMailbox(fx.org.id, { label: null });
    await activateAllInbox();
    const finishRuns = () => db.agentRun.updateMany({ where: { orgId: fx.org.id, status: { in: ['QUEUED', 'RUNNING'] } }, data: { status: 'COMPLETED', completedAt: new Date() } });
    const runs = () => db.agentRun.count({ where: { orgId: fx.org.id } });

    google.add({ from: 'Priya <priya@example.com>', subject: 'Where is my pack?', text: 'Where is NS-1004?', threadId: 'loop', labelIds: ['INBOX'] });
    await sync(a.id);
    const [ticket] = await gmailTickets();
    expect(await runs()).toBe(1);
    await finishRuns();

    // An out-of-office answer to our reply never reaches the agent.
    google.add({ from: 'Priya <priya@example.com>', subject: 'Automatic reply: Re: Where is my pack?', text: 'I am away', threadId: 'loop', labelIds: ['INBOX'] });
    google.add({ from: 'Priya <priya@example.com>', subject: 'Re: Where is my pack?', text: 'Away until Monday', threadId: 'loop', labelIds: ['INBOX'], headers: { 'X-Autoreply': 'yes' } });
    expect(await sync(a.id)).toMatchObject({ ignored: 2, appended: 0 });
    expect(await runs()).toBe(1);

    // Rapid follow-ups (e.g. a non-compliant auto-responder): the agent answers until the thread limit…
    for (let i = 2; i <= MAX_THREAD_MESSAGES_PER_HOUR; i++) {
      google.add({ from: 'Priya <priya@example.com>', subject: 'Re: Where is my pack?', text: `Message ${i}`, threadId: 'loop', labelIds: ['INBOX'] });
      expect(await sync(a.id)).toMatchObject({ appended: 1 });
      await finishRuns();
    }
    expect(await runs()).toBe(MAX_THREAD_MESSAGES_PER_HOUR);
    // …then stops: the message is kept for a teammate, no new run starts.
    google.add({ from: 'Priya <priya@example.com>', subject: 'Re: Where is my pack?', text: 'Message again', threadId: 'loop', labelIds: ['INBOX'] });
    expect(await sync(a.id)).toMatchObject({ appended: 1 });
    expect(await runs()).toBe(MAX_THREAD_MESSAGES_PER_HOUR);
    expect(await db.supportTicket.findUniqueOrThrow({ where: { id: ticket!.id } })).toMatchObject({ status: 'NEEDS_ATTENTION' });
    expect(await db.auditEvent.count({ where: { ticketId: ticket!.id, action: 'ticket.reply_loop_suspected' } })).toBe(1);
  });
});

describe('polling, push and watch respect the selected mode', () => {
  it('polls and renews watches only for configured mailboxes', async () => {
    const configured = await connectMailbox(fx.org.id, { label: null });
    await activateAllInbox();
    await db.gmailAccount.update({ where: { id: configured.id }, data: { lastSyncAt: new Date(Date.now() - HOUR) } });
    const other = await createFixture();
    google.mailbox = `other-${randomBytes(4).toString('hex')}@shop.example`;
    // Forced into an inconsistent state (all-incoming without a confirmation): must never be polled.
    const unconfirmed = await connectMailbox(other.org.id, { label: null });
    await db.gmailAccount.update({ where: { id: unconfirmed.id }, data: { ingestionMode: 'ALL_INBOX', ingestionConfirmedAt: null } });
    jobs = [];
    await sweepDueWork();
    expect(jobs).toContainEqual({ kind: 'gmail-sync', accountId: configured.id });
    expect(jobs).not.toContainEqual({ kind: 'gmail-sync', accountId: unconfirmed.id });
    expect(await sync(unconfirmed.id)).toEqual({ skipped: true });
  });

  it('watches INBOX in all-incoming mode and only enqueues pushes for configured mailboxes', async () => {
    const saved = { ...config.google };
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    setGoogleJwks(async () => ({ keys: [{ ...(publicKey.export({ format: 'jwk' }) as JsonWebKey), kid: 'k1' }] }));
    Object.assign(config.google, { pubsubTopic: 'projects/opsdesk-test/topics/gmail', pushAudience: 'https://opsdesk.test/webhooks/gmail', pushServiceAccount: 'push@opsdesk-test.iam.gserviceaccount.com' });
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const token = () => {
      const unsigned = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64({ iss: 'https://accounts.google.com', aud: config.google.pushAudience, email: config.google.pushServiceAccount, email_verified: true, exp: Date.now() / 1000 + 300 })}`;
      return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(privateKey).toString('base64url')}`;
    };
    const push = (mailbox: string) =>
      fetch(`${srv.base}/webhooks/gmail`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token()}` },
        body: JSON.stringify({ message: { messageId: randomBytes(8).toString('hex'), data: b64({ emailAddress: mailbox, historyId: '999' }) } }),
      });
    try {
      const a = await connectMailbox(fx.org.id, { label: null });
      jobs = [];
      expect((await push(google.mailbox)).status).toBe(204);
      expect(jobs).toEqual([]); // nothing chosen yet: a push must not start a sync

      await activateAllInbox();
      expect(google.watchCalls.at(-1)).toMatchObject({ labelIds: ['INBOX'], labelFilterBehavior: 'INCLUDE' });
      jobs = [];
      expect((await push(google.mailbox)).status).toBe(204);
      expect(jobs).toEqual([{ kind: 'gmail-sync', accountId: a.id }]);

      await settings({ mode: 'LABEL', labelId: 'Label_support' });
      expect(google.watchCalls.at(-1)).toMatchObject({ labelIds: ['Label_support'] });
    } finally {
      Object.assign(config.google, saved);
      setGoogleJwks(null);
    }
  });
});

describe('reconnection (tenant safety)', () => {
  it('keeps all-incoming mode for the same mailbox, but never carries it over to a different mailbox', async () => {
    const c = browserClient(srv.base);
    await c.request('POST', '/api/auth/register', { body: { name: 'Owner', email: `o+${randomBytes(4).toString('hex')}@example.com`, password: 'correct horse battery staple' } });
    await c.request('POST', '/api/workspaces', { body: { name: 'Mode Co' } });
    const connect = async () => {
      const r = await c.request('POST', '/api/integrations/gmail/connect');
      const state = new URL(r.body.authorizeUrl).searchParams.get('state')!;
      const res = await fetch(`${srv.base}/api/integrations/gmail/callback?code=good-code&state=${state}`, { redirect: 'manual', headers: { cookie: c.cookie } });
      expect(res.headers.get('location')).toBe('/app/integrations?connected=gmail');
    };
    await connect();
    const orgId = (await c.request('GET', '/api/auth/session')).body.activeWorkspace.id;
    expect((await c.request('PUT', '/api/integrations/gmail/settings', { body: { mode: 'ALL_INBOX', confirmAllInbox: true } })).status).toBe(200);

    await connect(); // same mailbox
    expect(await db.gmailAccount.findUniqueOrThrow({ where: { orgId } })).toMatchObject({ ingestionMode: 'ALL_INBOX' });

    google.mailbox = `different-${randomBytes(4).toString('hex')}@shop.example`;
    await connect();
    const a = await db.gmailAccount.findUniqueOrThrow({ where: { orgId } });
    expect(a).toMatchObject({ emailAddress: google.mailbox, ingestionMode: 'LABEL', ingestionConfirmedAt: null, labelId: null, importFrom: null });
    expect(await sync(a.id)).toEqual({ skipped: true });
    expect((await c.request('GET', '/api/integrations/status')).body.gmail).toMatchObject({ ingestionConfigured: false, health: 'awaiting_sync' });
  });
});

describe('support triage before tickets and autonomous replies', () => {
  it('classifies sign-in links, job assessments, newsletters and personal mail as non-support', async () => {
    const { triageSupportEmail } = await import('../src/email-triage.ts');
    const t = (subject: string, body: string, fromEmail = 'someone@example.com', knownCustomer = false) => triageSupportEmail({ subject, body, fromEmail, knownCustomer }).verdict;
    expect(t('Your sign-in link for Notion', 'Click here to log in. This link will expire in 10 minutes.')).toBe('not_support');
    expect(t('Your verification code is 123456', 'Use this code to continue.')).toBe('not_support');
    expect(t('Hi', 'Your one-time code is 884422. If you did not request this, ignore this email.')).toBe('not_support');
    expect(t('Invitation: Online coding assessment for Backend Engineer', 'Please complete the HackerRank test within 7 days.')).toBe('not_support');
    expect(t('Next steps', 'Thanks for your interest. Please complete the take-home assignment.', 'no-one@hire.lever.co')).toBe('not_support');
    expect(t('Your application for Software Engineer', 'We received your job application.')).toBe('not_support');
    expect(t('The Weekly Digest #42', 'Top stories this week...')).toBe('not_support');
    expect(t('Thoughts on AI', 'Long read... https://substack.example/p/1 Unsubscribe from this list')).toBe('not_support');
    expect(t('Dinner on Friday?', 'Hey! Are you free for dinner this Friday?')).toBe('uncertain');
    expect(t('Dinner on Friday?', 'Hey! Are you free?', 'alex@example.com', true)).toBe('support'); // known customer
    expect(t('Where is my package?', 'It has not arrived yet.')).toBe('support');
    expect(t('Question', 'About order #1042, can I get a refund?')).toBe('support');
    expect(t('Damaged item', 'The mug arrived broken, I want a replacement.')).toBe('support');
  });

  it('all-incoming mode: imports only support requests and never starts the agent for anything else', async () => {
    await db.organization.update({ where: { id: fx.org.id }, data: { emailAutomationEnabled: true } });
    const a = await connectMailbox(fx.org.id, { label: null });
    await activateAllInbox();
    const inbox = ['INBOX'];
    google.add({ from: 'Notion <notify@mail.notion.so>', subject: 'Your sign-in link', text: 'Click to sign in. This link will expire in 15 minutes.', labelIds: inbox });
    google.add({ from: 'Acme Talent <talent@acme.example>', subject: 'Coding assessment', text: 'Please complete the assessment.', labelIds: inbox });
    google.add({ from: 'HR <hr@corp.example>', subject: 'Interview invitation - Backend role', text: 'We would like to schedule an interview.', labelIds: inbox });
    google.add({ from: 'Writer <writer@personal.example>', subject: 'My monthly newsletter', text: 'Hello friends https://x.example unsubscribe', labelIds: inbox });
    google.add({ from: 'Mom <mom@family.example>', subject: 'Sunday', text: 'Call me when you can, love you', labelIds: inbox });
    google.add({ from: 'Bank <statements@bank.example>', subject: 'Statement ready', text: 'Your statement is ready', labelIds: ['INBOX', 'CATEGORY_UPDATES'] });
    google.add({ from: 'Sam Buyer <sam@buyer.example>', subject: 'Refund please', text: 'My order arrived damaged, I would like a refund.', labelIds: inbox });

    expect(await sync(a.id)).toMatchObject({ created: 1 });
    const tickets = await gmailTickets();
    expect(tickets.map((t) => t.subject)).toEqual(['Refund please']);
    const runs = await db.agentRun.findMany({ where: { orgId: fx.org.id } });
    expect(runs.map((r) => r.ticketId)).toEqual([tickets[0]!.id]);

    const reasons = await ignoredReasons();
    for (const [subject, reason] of [
      ['Your sign-in link', /sign-in link/],
      ['Coding assessment', /job application|assessment|recruiting/],
      ['Interview invitation - Backend role', /job application, interview or assessment/],
      ['My monthly newsletter', /newsletter/],
      ['Sunday', /not recognised as a support request/],
      ['Statement ready', /Gmail category/],
    ] as const) {
      expect(reasons.find((r) => r.startsWith(`${subject}:`)), subject).toMatch(reason);
    }
    // Ignored mail is recorded without its body.
    expect(await db.inboundMessage.count({ where: { orgId: fx.org.id, status: 'IGNORED', bodyText: { not: '' } } })).toBe(0);
  });

  it('label mode: an unrecognised message becomes a ticket for a human, without an agent run', async () => {
    await db.organization.update({ where: { id: fx.org.id }, data: { emailAutomationEnabled: true } });
    const a = await connectMailbox(fx.org.id);
    google.add({ from: 'Pat <pat@example.net>', subject: 'Quick question', text: 'Hey, do you have a minute to chat?', labelIds: ['Label_support', 'INBOX'] });
    google.add({ from: 'Login <login@service.example>', subject: 'Your login code', text: 'Your login code is 123456', labelIds: ['Label_support', 'INBOX'] });
    await sync(a.id);
    const tickets = await gmailTickets();
    expect(tickets.map((t) => [t.subject, t.status])).toEqual([['Quick question', 'NEEDS_ATTENTION']]);
    expect(await db.agentRun.count({ where: { orgId: fx.org.id } })).toBe(0);
    expect(await db.auditEvent.count({ where: { ticketId: tickets[0]!.id, action: 'ticket.triage_required' } })).toBe(1);
  });
});
