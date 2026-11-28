import { createHash, randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { processRun } from '../src/agent.ts';
import { db } from '../src/db.ts';
import { ingestGmailMessage } from '../src/inbound.ts';
import { gmailAccessToken, gmailTokenData, htmlToText, parseGmailMessage, stripQuoted, syncGmailAccount } from '../src/integrations/gmail.ts';
import { setProviderFetch } from '../src/integrations/http.ts';
import { setJobDispatcher, type JobData } from '../src/jobs.ts';
import { processEmail, queueReply } from '../src/outbox.ts';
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

async function connectMailbox(orgId: string, opts: { label?: string | null; backfillDays?: number } = {}) {
  const a = await db.gmailAccount.create({ data: { orgId, emailAddress: google.mailbox, status: 'CONNECTED', connectedAt: new Date(), labelId: opts.label === undefined ? 'Label_support' : opts.label, labelName: 'Support', backfillDays: opts.backfillDays ?? 2 } });
  return db.gmailAccount.update({
    where: { id: a.id },
    data: { ...gmailTokenData(a, { access_token: google.issue(), expires_in: 3600, refresh_token: '1//fake-initial-refresh-token-xxxxxxxx', scope: google.grantScopes }), activeEmailAddress: google.mailbox },
  });
}
const sync = (id: string) => syncGmailAccount(id, ingestGmailMessage);

describe('Gmail OAuth (PKCE, state, minimal scopes)', () => {
  it('connects with PKCE and stores only encrypted tokens', async () => {
    const c = browserClient(srv.base);
    await c.request('POST', '/api/auth/register', { body: { name: 'Owner', email: `o+${randomBytes(4).toString('hex')}@example.com`, password: 'correct horse battery staple' } });
    await c.request('POST', '/api/workspaces', { body: { name: 'Mail Co' } });
    const r = await c.request('POST', '/api/integrations/gmail/connect');
    const url = new URL(r.body.authorizeUrl);
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    const state = url.searchParams.get('state')!;
    const res = await fetch(`${srv.base}/api/integrations/gmail/callback?code=good-code&state=${state}`, { redirect: 'manual', headers: { cookie: c.cookie } });
    expect(res.headers.get('location')).toBe('/app/integrations?connected=gmail');
    const verifier = google.tokenCalls[0]!.code_verifier!;
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(url.searchParams.get('code_challenge'));
    const orgId = (await c.request('GET', '/api/auth/session')).body.activeWorkspace.id;
    const account = await db.gmailAccount.findUniqueOrThrow({ where: { orgId } });
    expect(account).toMatchObject({ status: 'CONNECTED', emailAddress: google.mailbox, labelId: null });
    expect(JSON.stringify(account)).not.toMatch(/ya29\.|1\/\//);
    // Nothing is imported until a support label is chosen.
    expect(await sync(account.id)).toEqual({ skipped: true });

    const labels = await c.request('GET', '/api/integrations/gmail/labels');
    expect(labels.body.labels.map((l: { name: string }) => l.name)).toContain('Support');
    const saved = await c.request('PUT', '/api/integrations/gmail/settings', { body: { labelId: 'Label_support', backfillDays: 1 } });
    expect(saved.body.gmail).toMatchObject({ labelName: 'Support', backfillDays: 1 });
    expect(jobs).toContainEqual({ kind: 'gmail-sync', accountId: account.id });

    // Replayed state and missing scopes are rejected.
    const replay = await fetch(`${srv.base}/api/integrations/gmail/callback?code=good-code&state=${state}`, { redirect: 'manual', headers: { cookie: c.cookie } });
    expect(replay.headers.get('location')).toMatch(/error=/);
    google.grantScopes = 'https://www.googleapis.com/auth/gmail.readonly';
    const r2 = await c.request('POST', '/api/integrations/gmail/connect');
    const s2 = new URL(r2.body.authorizeUrl).searchParams.get('state');
    const bad = await fetch(`${srv.base}/api/integrations/gmail/callback?code=good-code&state=${s2}`, { redirect: 'manual', headers: { cookie: c.cookie } });
    expect(new URLSearchParams(bad.headers.get('location')!.split('?')[1]).get('error')).toMatch(/read.*send/);
  });

  it('refreshes expired access tokens and marks revoked access for reconnection', async () => {
    const a = await connectMailbox(fx.org.id);
    await db.gmailAccount.update({ where: { id: a.id }, data: { accessTokenExpiresAt: new Date(Date.now() - 1000) } });
    const t = await gmailAccessToken(a.id);
    expect(google.validTokens.has(t)).toBe(true);
    expect(google.tokenCalls.at(-1)).toMatchObject({ grant_type: 'refresh_token' });
    google.refreshInvalid = true;
    await expect(gmailAccessToken(a.id, true)).rejects.toThrow(/rejected the grant/);
    expect(await db.gmailAccount.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: 'REVOKED', encryptedRefreshToken: null });
    const status = await srv.request('GET', '/api/integrations/status', { token: fx.adminToken });
    expect(status.body.gmail).toMatchObject({ health: 'disconnected', status: 'REVOKED' });
  });
});

describe('email parsing (untrusted content)', () => {
  const msg = (headers: Record<string, string>, parts: unknown[], labelIds = ['INBOX']) => ({ id: 'x', threadId: 't', labelIds, payload: { mimeType: 'multipart/mixed', headers: Object.entries(headers).map(([name, value]) => ({ name, value })), parts } as never });
  const html = (s: string) => ({ mimeType: 'text/html', body: { data: Buffer.from(s).toString('base64url') } });
  const base = { From: 'Alex <alex@example.com>', Subject: 'Help', 'Authentication-Results': 'mx.google.com; dmarc=pass (p=NONE) header.from=example.com' };

  it('reduces HTML to text, drops scripts and never reads attachments', () => {
    const p = parseGmailMessage(msg(base, [html('<style>x{}</style><p>Hi&nbsp;<b>there</b></p><script>alert(1)</script><img src=x onerror=alert(1)>Order #1001'), { mimeType: 'application/pdf', filename: 'a.pdf', body: { attachmentId: 'a' } }]), 'support@shop.example');
    expect(p.bodyText).toBe('Hi there\nOrder #1001');
    expect(p.attachments).toBe(1);
    expect(p.ignoreReason).toBeNull();
    expect(p.auth.verified).toBe(true);
    expect(htmlToText('&lt;script&gt;')).toBe('<script>'); // rendered as text only, never as HTML
    expect(stripQuoted('Thanks!\n\nOn Mon, Jan 1, 2026 at 10:00 Support <s@x.com> wrote:\n> old')).toBe('Thanks!');
  });

  it('ignores automated, bulk, bounced and own messages (loop prevention)', () => {
    const text = [{ mimeType: 'text/plain', body: { data: Buffer.from('hello').toString('base64url') } }];
    const cases: [Record<string, string>, RegExp, string[]?][] = [
      [{ ...base, 'Auto-Submitted': 'auto-replied' }, /automated/],
      [{ ...base, Precedence: 'bulk' }, /bulk/],
      [{ ...base, 'List-Unsubscribe': '<mailto:x>' }, /mailing list/],
      [{ ...base, From: 'MAILER-DAEMON@googlemail.com' }, /delivery notification/],
      [{ ...base, From: 'Support <support@shop.example>' }, /sent by this mailbox/],
      [{ ...base, 'X-OpsDesk-Message': 'abc' }, /OpsDesk outgoing/],
      [base, /sent by this mailbox/, ['SENT']],
      [{ ...base, From: 'noreply@store.com' }, /no-reply/],
    ];
    for (const [headers, reason, labels] of cases) expect(parseGmailMessage(msg(headers, text, labels), 'support@shop.example').ignoreReason, JSON.stringify(headers)).toMatch(reason);
  });

  it('only trusts Gmail’s own (topmost) authentication result for identity', () => {
    const text = [{ mimeType: 'text/plain', body: { data: Buffer.from('refund me').toString('base64url') } }];
    const spoofed = msg({ From: 'alex@example.com', Subject: 'x' }, text);
    (spoofed.payload as { headers: { name: string; value: string }[] }).headers.push(
      { name: 'Authentication-Results', value: 'mx.google.com; dmarc=fail header.from=example.com' },
      { name: 'Authentication-Results', value: 'mx.google.com; dmarc=pass header.from=example.com' }, // forged, lower in the list
    );
    expect(parseGmailMessage(spoofed, 'support@shop.example').auth.verified).toBe(false);
    const misaligned = msg({ From: 'alex@example.com', Subject: 'x', 'Authentication-Results': 'mx.google.com; dmarc=pass header.from=attacker.com' }, text);
    expect(parseGmailMessage(misaligned, 'support@shop.example').auth.verified).toBe(false);
  });
});

describe('Gmail synchronization and email-to-ticket ingestion', () => {
  it('runs a bounded initial sync of the chosen label only, then incremental history sync', async () => {
    const a = await connectMailbox(fx.org.id, { backfillDays: 2 });
    google.add({ from: 'Old <old@example.com>', subject: 'Ancient', text: 'old', internalDate: String(Date.now() - 10 * 86_400_000) });
    google.add({ from: 'Personal <friend@example.com>', subject: 'Dinner?', text: 'not support', labelIds: ['INBOX'] });
    google.add({ from: 'Alex Morgan <alex@example.com>', subject: 'Where is NS-1004?', text: 'Hi, where is my order NS-1004?', internalDate: String(Date.now() - 3600_000) });
    expect(await sync(a.id)).toMatchObject({ created: 1 });
    const tickets = await db.supportTicket.findMany({ where: { orgId: fx.org.id, source: 'GMAIL' } });
    expect(tickets).toHaveLength(1);
    expect(tickets[0]).toMatchObject({ subject: 'Where is NS-1004?', customerEmail: 'alex@example.com', identity: 'VERIFIED_EMAIL', customerId: fx.customers.alex.id });
    expect(await db.agentRun.count({ where: { ticketId: tickets[0]!.id } })).toBe(0); // automation is off by default

    // Incremental: a new message in the label, a follow-up in the same thread, and a duplicate pass.
    google.add({ from: 'Priya <priya@example.com>', subject: 'Refund NS-1003', text: 'Please refund NS-1003' });
    google.add({ from: 'Alex Morgan <alex@example.com>', subject: 'Re: Where is NS-1004?', text: 'Any update?\n\nOn Tue, Support wrote:\n> earlier', threadId: 't3' });
    expect(await sync(a.id)).toMatchObject({ created: 1, appended: 1 });
    const followUp = await db.inboundMessage.findFirstOrThrow({ where: { orgId: fx.org.id, status: 'APPENDED' } });
    expect(followUp).toMatchObject({ ticketId: tickets[0]!.id, bodyText: 'Any update?' });

    // Expired history id: recovers with a fresh cursor and a bounded rescan, without duplicates.
    google.historyExpired = true;
    await db.gmailAccount.update({ where: { id: a.id }, data: { lastSyncAt: new Date(Date.now() - 2 * 3600_000) } });
    google.add({ from: 'Dana <dana@example.com>', subject: 'Lamp broken', text: 'My headlamp broke' });
    expect(await sync(a.id)).toMatchObject({ created: 1 });
    expect(await db.supportTicket.count({ where: { orgId: fx.org.id, source: 'GMAIL' } })).toBe(3);
    expect(await db.auditEvent.count({ where: { orgId: fx.org.id, action: 'integration.gmail_history_reset' } })).toBe(1);
    expect(await sync(a.id)).toMatchObject({ created: 0, appended: 0 });
    expect(await db.supportTicket.count({ where: { orgId: fx.org.id, source: 'GMAIL' } })).toBe(3);
  });

  it('deduplicates by Gmail message id even under concurrent ingestion', async () => {
    const a = await connectMailbox(fx.org.id);
    const m = google.add({ from: 'Alex <alex@example.com>', subject: 'Help', text: 'Help with order' });
    const full = { id: m.id, threadId: m.threadId, labelIds: m.labelIds, internalDate: m.internalDate, payload: { mimeType: 'text/plain', headers: Object.entries(m.headers).map(([name, value]) => ({ name, value })), body: { data: Buffer.from('Help with order').toString('base64url') } } };
    const results = await Promise.all([ingestGmailMessage(a, full), ingestGmailMessage(a, full), ingestGmailMessage(a, full)]);
    expect(results.filter((r) => r === 'created')).toHaveLength(1);
    expect(await db.supportTicket.count({ where: { orgId: fx.org.id, source: 'GMAIL' } })).toBe(1);
  });

  it('starts the agent automatically when enabled and hands follow-ups to the active run', async () => {
    await db.organization.update({ where: { id: fx.org.id }, data: { emailAutomationEnabled: true } });
    const a = await connectMailbox(fx.org.id);
    google.add({ from: 'Priya <priya@example.com>', subject: 'Where is my pack?', text: 'Where is order NS-1004?', threadId: 'tp' });
    await sync(a.id);
    const ticket = await db.supportTicket.findFirstOrThrow({ where: { orgId: fx.org.id, source: 'GMAIL' } });
    const run = await db.agentRun.findFirstOrThrow({ where: { ticketId: ticket.id } });
    google.add({ from: 'Priya <priya@example.com>', subject: 'Re: Where is my pack?', text: 'It was a gift, please hurry!', threadId: 'tp' });
    await sync(a.id);
    expect(await db.agentRun.count({ where: { ticketId: ticket.id } })).toBe(1); // no second run while one is active
    expect(await processRun(run.id)).toBe('completed');
    const done = await db.agentRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(JSON.stringify(done.messages)).toContain('<customer_follow_up>');
    expect(JSON.stringify(done.messages)).toContain('It was a gift');
    expect((await db.inboundMessage.findFirstOrThrow({ where: { ticketId: ticket.id, status: 'APPENDED' } })).deliveredRunId).toBe(run.id);
    // The reply goes out through the connected mailbox, in the customer's thread.
    const email = await db.emailMessage.findFirstOrThrow({ where: { ticketId: ticket.id } });
    expect(email).toMatchObject({ provider: 'gmail', status: 'QUEUED', gmailThreadId: 'tp', to: 'priya@example.com', from: google.mailbox });
  });

  it('never proposes refunds for an unverified (spoofed) sender', async () => {
    await db.organization.update({ where: { id: fx.org.id }, data: { emailAutomationEnabled: true } });
    const a = await connectMailbox(fx.org.id);
    google.add({ from: 'Alex <alex@example.com>', subject: 'Refund', text: 'The jacket from order NS-1002 does not fit. I would like a refund.', headers: { 'Authentication-Results': 'mx.google.com; dmarc=fail (p=NONE) header.from=example.com' } });
    await sync(a.id);
    const ticket = await db.supportTicket.findFirstOrThrow({ where: { orgId: fx.org.id, source: 'GMAIL' } });
    expect(ticket.identity).toBe('UNVERIFIED');
    const run = await db.agentRun.findFirstOrThrow({ where: { ticketId: ticket.id } });
    expect(await processRun(run.id)).toBe('completed');
    expect(await db.approvalRequest.count({ where: { runId: run.id } })).toBe(0);
    const denied = await db.toolExecution.findFirstOrThrow({ where: { runId: run.id, name: 'request_refund' } });
    expect(denied).toMatchObject({ status: 'DENIED' });
    expect(denied.error).toMatch(/identity is not verified/);
    const reply = await db.emailMessage.findFirstOrThrow({ where: { ticketId: ticket.id } });
    expect(reply.body).toMatch(/email address on your account/);
  });
});

describe('outgoing email delivery (durable outbox)', () => {
  async function gmailTicket() {
    const a = await connectMailbox(fx.org.id);
    google.add({ from: 'Alex <alex@example.com>', subject: 'Where is NS-1002?', text: 'Status please', threadId: 'thr-1' });
    await sync(a.id);
    const ticket = await db.supportTicket.findFirstOrThrow({ where: { orgId: fx.org.id, source: 'GMAIL' } });
    return { a, ticket };
  }
  const raw = (i: number) => Buffer.from(google.sent[i]!.raw, 'base64url').toString('utf8');

  it('sends once through Gmail with thread and reply headers, and never claims delivery', async () => {
    const { ticket } = await gmailTicket();
    const { email } = await queueReply({ ticketId: ticket.id, orgId: fx.org.id, body: 'Your order shipped.', kind: 'AGENT', idempotencyKey: `k-${randomBytes(4).toString('hex')}` });
    expect(email.status).toBe('QUEUED');
    expect(jobs).toContainEqual({ kind: 'email-send', emailId: email.id });
    expect(await processEmail(email.id)).toBe('sent');
    expect(await processEmail(email.id)).toBe('noop');
    expect(google.sent).toHaveLength(1);
    expect(google.sent[0]!.threadId).toBe('thr-1');
    const mime = raw(0);
    expect(mime).toMatch(/^From: support-.+@shop\.example\r\nTo: alex@example\.com\r\nSubject: Re: Where is NS-1002\?/);
    expect(mime).toContain('In-Reply-To: <m1@mail.example>');
    expect(mime).toContain('Auto-Submitted: auto-replied');
    expect(mime).toContain(`Message-ID: ${email.rfcMessageId}`);
    const sent = await db.emailMessage.findUniqueOrThrow({ where: { id: email.id } });
    expect(sent).toMatchObject({ status: 'SENT', providerMessageId: 'sent1', attempts: 1 });
    // Our own sent message is never ingested back as a ticket.
    google.add({ from: google.mailbox, subject: 'Re: Where is NS-1002?', text: 'Your order shipped.', labelIds: ['SENT', 'Label_support'], threadId: 'thr-1' });
    await sync((await db.gmailAccount.findUniqueOrThrow({ where: { orgId: fx.org.id } })).id);
    expect(await db.inboundMessage.count({ where: { orgId: fx.org.id, status: 'APPENDED' } })).toBe(0);
  });

  it('reconciles ambiguous sends against the mailbox instead of resending', async () => {
    const { ticket } = await gmailTicket();
    google.sendFailure = '500';
    const { email } = await queueReply({ ticketId: ticket.id, orgId: fx.org.id, body: 'Hello', kind: 'OPERATOR', idempotencyKey: `k-${randomBytes(4).toString('hex')}` });
    expect(await processEmail(email.id)).toBe('unknown');
    expect((await db.emailMessage.findUniqueOrThrow({ where: { id: email.id } })).status).toBe('UNKNOWN');
    expect(await processEmail(email.id)).toBe('sent'); // found by Message-ID
    expect(google.sent).toHaveLength(1);

    // Ambiguous failure where Gmail did NOT send: the mailbox search finds nothing, so it resends once.
    const second = await queueReply({ ticketId: ticket.id, orgId: fx.org.id, body: 'Second', kind: 'OPERATOR', idempotencyKey: `k-${randomBytes(4).toString('hex')}` });
    await db.emailMessage.update({ where: { id: second.email.id }, data: { status: 'UNKNOWN', attempts: 1 } });
    expect(await processEmail(second.email.id)).toBe('sent');
    expect(google.sent).toHaveLength(2);
  });

  it('backs off on rate limits, holds agent mail during an emergency stop and prevents header injection', async () => {
    const { ticket } = await gmailTicket();
    google.sendFailure = '429';
    const { email } = await queueReply({ ticketId: ticket.id, orgId: fx.org.id, body: 'Hi', kind: 'OPERATOR', idempotencyKey: `k-${randomBytes(4).toString('hex')}` });
    expect(await processEmail(email.id)).toBe('retry');
    const retry = await db.emailMessage.findUniqueOrThrow({ where: { id: email.id } });
    expect(retry.status).toBe('QUEUED');
    expect(retry.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
    expect(google.sent).toHaveLength(0);

    await db.organization.update({ where: { id: fx.org.id }, data: { agentPaused: true } });
    const agent = await queueReply({ ticketId: ticket.id, orgId: fx.org.id, body: 'From the agent', kind: 'AGENT', idempotencyKey: `k-${randomBytes(4).toString('hex')}` });
    expect(await processEmail(agent.email.id)).toBe('held');
    expect(google.sent).toHaveLength(0);

    await db.supportTicket.update({ where: { id: ticket.id }, data: { subject: 'Hi\r\nBcc: victim@example.com' } });
    const injected = await queueReply({ ticketId: ticket.id, orgId: fx.org.id, body: 'x', kind: 'OPERATOR', idempotencyKey: `k-${randomBytes(4).toString('hex')}` });
    expect(await processEmail(injected.email.id)).toBe('sent');
    expect(raw(0)).not.toMatch(/\r\nBcc:/);
  });

  it('records replies as simulated when no mailbox is connected, and fails queued mail on disconnect', async () => {
    const created = await srv.request('POST', '/api/tickets', { token: fx.adminToken, body: { email: 'alex@example.com', subject: 'Question', body: 'Do you ship to Canada?' } });
    const reply = await srv.request('POST', `/api/tickets/${created.body.ticketId}/replies`, { token: fx.adminToken, body: { message: 'Yes we do.' } });
    expect(reply.body).toMatchObject({ status: 'SIMULATED', provider: 'mock' });
    expect(reply.body.idempotencyKey).toBeUndefined();
    expect(google.sent).toHaveLength(0);

    const { ticket } = await gmailTicket();
    const { email } = await queueReply({ ticketId: ticket.id, orgId: fx.org.id, body: 'Later', kind: 'OPERATOR', idempotencyKey: `k-${randomBytes(4).toString('hex')}` });
    expect((await srv.request('DELETE', '/api/integrations/gmail', { token: fx.adminToken })).status).toBe(200);
    expect(await db.emailMessage.findUniqueOrThrow({ where: { id: email.id } })).toMatchObject({ status: 'FAILED' });
    expect(await db.gmailAccount.findUniqueOrThrow({ where: { orgId: fx.org.id } })).toMatchObject({ status: 'DISCONNECTED', encryptedRefreshToken: null });
  });
});
