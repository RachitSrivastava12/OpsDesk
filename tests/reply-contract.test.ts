// Regression: a run must never complete (or resolve its ticket) without answering the customer.
// Reproduces the incident where a model looked up the customer and order, then returned a
// customer-facing message as plain text instead of calling send_customer_reply: the run was marked
// COMPLETED, the ticket RESOLVED, and no email was ever queued.

import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { processRun } from '../src/agent.ts';
import { AiRateLimitError, backoffDelayMs, MAX_RETRY_WAIT_MS, openRouterProvider, retryAfterMs, setAiProvider, type AiProvider, type AssistantMessage } from '../src/ai.ts';
import { db } from '../src/db.ts';
import { ingestGmailMessage } from '../src/inbound.ts';
import { gmailTokenData, syncGmailAccount } from '../src/integrations/gmail.ts';
import { setProviderFetch } from '../src/integrations/http.ts';
import { setJobDispatcher, type JobData } from '../src/jobs.ts';
import { processEmail } from '../src/outbox.ts';
import { executeTool } from '../src/tools.ts';
import { composeFetch, FakeGoogle } from './fakes.ts';
import { createFixture, createTicketRun, scriptedProvider, type Fixture } from './helpers.ts';

let google: FakeGoogle;
let fx: Fixture;
let jobs: JobData[];

afterAll(() => setAiProvider(undefined));
beforeEach(async () => {
  google = new FakeGoogle();
  google.mailbox = `support-${randomBytes(4).toString('hex')}@shop.example`;
  setProviderFetch(composeFetch(google.handler));
  jobs = [];
  setJobDispatcher(async (d) => void jobs.push(d));
  fx = await createFixture();
});
afterEach(() => {
  setAiProvider(undefined);
  setProviderFetch(undefined);
  setJobDispatcher(undefined);
});

const INCIDENT_TEXT =
  "Hello! I'm sorry to hear the jacket doesn't fit.\n\nOur return policy allows returns within **30 days** of delivery for unworn, unwashed items with original tags attached. To start a return, I'll need your order number.";

/** Mirrors the real model: three lookups, then customer-facing text with no tool call - every time. */
function incidentProvider(): AiProvider & { calls: number } {
  return scriptedProvider(
    [
      [{ name: 'record_intent', args: { intent: 'GENERAL', summary: 'Jacket does not fit; asks about returns' } }],
      [{ name: 'get_customer', args: {} }],
      [{ name: 'get_order', args: {} }],
    ],
    INCIDENT_TEXT,
  );
}

async function connectMailbox(orgId: string) {
  const a = await db.gmailAccount.create({ data: { orgId, emailAddress: google.mailbox, status: 'CONNECTED', connectedAt: new Date(), labelId: 'Label_support', labelName: 'Support', backfillDays: 2 } });
  return db.gmailAccount.update({
    where: { id: a.id },
    data: { ...gmailTokenData(a, { access_token: google.issue(), expires_in: 3600, refresh_token: '1//fake-initial-refresh-token-xxxxxxxx', scope: google.grantScopes }), activeEmailAddress: google.mailbox },
  });
}

/** A real Gmail-imported ticket with automation on, like the incident. */
async function gmailTicket(from = 'Sam <sam.unknown@example.net>', text = "The jacket I got last week doesn't fit. What's your return window?") {
  await db.organization.update({ where: { id: fx.org.id }, data: { emailAutomationEnabled: true } });
  const a = await connectMailbox(fx.org.id);
  google.add({ from, subject: 'Return window', text, threadId: 'thr-ret' });
  await syncGmailAccount(a.id, ingestGmailMessage);
  const ticket = await db.supportTicket.findFirstOrThrow({ where: { orgId: fx.org.id, source: 'GMAIL' } });
  const run = await db.agentRun.findFirstOrThrow({ where: { ticketId: ticket.id } });
  return { a, ticket, run };
}

const ticketStatus = async (id: string) => (await db.supportTicket.findUniqueOrThrow({ where: { id } })).status;

describe('completion gate: final text is never a customer reply', () => {
  it('reproduces the incident: lookups then final text without send_customer_reply -> not resolved, nothing sent, handed to a human', async () => {
    const { ticket, run } = await gmailTicket();
    const provider = incidentProvider();
    setAiProvider(provider);

    expect(await processRun(run.id)).toBe('failed');

    const done = await db.agentRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(done.status).toBe('FAILED');
    expect(done.lastError).toMatch(/without sending the customer a reply/);
    expect(await ticketStatus(ticket.id)).toBe('NEEDS_ATTENTION'); // never RESOLVED
    // The model's text (with its invented policy) was never turned into an email.
    expect(await db.emailMessage.count({ where: { ticketId: ticket.id } })).toBe(0);
    expect(google.sent).toHaveLength(0);
    // The backend told the model twice that nothing had been sent, then stopped (bounded).
    expect(provider.calls).toBe(3 + 1 + 2);
    expect(await db.auditEvent.count({ where: { runId: run.id, action: 'agent.reply_missing' } })).toBe(2);
    expect(JSON.stringify(done.messages)).toContain('REPLY_REQUIRED');
  });

  it('recovers when the model calls send_customer_reply after the backend reminder, and the customer actually gets it via Gmail', async () => {
    const { ticket, run } = await gmailTicket();
    let calls = 0;
    const answer = 'Hi! Sorry the jacket does not fit. Could you reply with your order number so we can look into it?';
    setAiProvider({
      name: 'scripted',
      model: 'scripted-test',
      async next(messages): Promise<AssistantMessage> {
        calls++;
        const reminded = messages.some((m) => m.role === 'system' && String(m.content).startsWith('REPLY_REQUIRED'));
        if (!reminded) return { role: 'assistant', content: INCIDENT_TEXT };
        if (!messages.some((m) => m.role === 'tool')) {
          return { role: 'assistant', content: null, tool_calls: [{ id: 'r1', type: 'function', function: { name: 'send_customer_reply', arguments: JSON.stringify({ message: answer, next_step: 'waiting_for_customer' }) } }] };
        }
        return { role: 'assistant', content: 'Asked the customer for the order number.' };
      },
    });

    expect(await processRun(run.id)).toBe('completed');
    expect(calls).toBe(3);
    // Asking for information is not "resolved".
    expect(await ticketStatus(ticket.id)).toBe('WAITING_CUSTOMER');
    const done = await db.agentRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(done.summary).toBe('Asked the customer for the order number.');

    const email = await db.emailMessage.findFirstOrThrow({ where: { ticketId: ticket.id } });
    expect(email).toMatchObject({ status: 'QUEUED', provider: 'gmail', body: answer, gmailThreadId: 'thr-ret', to: 'sam.unknown@example.net' });
    expect(jobs).toContainEqual({ kind: 'email-send', emailId: email.id });
    expect(await processEmail(email.id)).toBe('sent');
    expect(google.sent).toHaveLength(1);
    const mime = Buffer.from(google.sent[0]!.raw, 'base64url').toString('utf8');
    expect(Buffer.from(mime.split('\r\n\r\n')[1]!.replace(/\s+/g, ''), 'base64').toString('utf8')).toBe(answer);
    expect(google.sent[0]!.threadId).toBe('thr-ret');
    expect((await db.emailMessage.findUniqueOrThrow({ where: { id: email.id } })).status).toBe('SENT');

    // The customer's answer reopens the ticket and starts a new run.
    google.add({ from: 'Sam <sam.unknown@example.net>', subject: 'Re: Return window', text: 'It is order NS-1002.', threadId: 'thr-ret' });
    await syncGmailAccount((await db.gmailAccount.findUniqueOrThrow({ where: { orgId: fx.org.id } })).id, ingestGmailMessage);
    expect(await ticketStatus(ticket.id)).toBe('OPEN');
    expect(await db.agentRun.count({ where: { ticketId: ticket.id } })).toBe(2);
  });

  it('resolves only after a reply was queued, and escalation hands the ticket to a human', async () => {
    setAiProvider(scriptedProvider([[{ name: 'get_store_policy', args: {} }], [{ name: 'send_customer_reply', args: { message: 'Refunds are available within 30 days of delivery.' } }]]));
    const a = await createTicketRun(fx.org.id, 'alex@example.com', 'Policy', 'What is your refund window?');
    expect(await processRun(a.run.id)).toBe('completed');
    expect(await ticketStatus(a.ticket.id)).toBe('RESOLVED');
    const policy = await db.toolExecution.findFirstOrThrow({ where: { runId: a.run.id, name: 'get_store_policy' } });
    expect(policy.output).toMatchObject({ refunds: expect.stringContaining('30 days') });
    expect(JSON.stringify(policy.output)).toContain('item condition requirements'); // explicitly not configured

    setAiProvider(scriptedProvider([[{ name: 'escalate_to_human', args: { reason: 'Asks about warranty, which is not configured.' } }]]));
    const b = await createTicketRun(fx.org.id, 'alex@example.com', 'Warranty', 'Is the jacket under warranty?');
    expect(await processRun(b.run.id)).toBe('completed');
    expect(await ticketStatus(b.ticket.id)).toBe('NEEDS_ATTENTION');
    expect(await db.auditEvent.count({ where: { runId: b.run.id, action: 'agent.escalated' } })).toBe(1);
  });

  it('keeps simulated delivery in demo workspaces and still requires the reply tool', async () => {
    await db.organization.update({ where: { id: fx.org.id }, data: { isDemo: true } });
    setAiProvider(incidentProvider());
    const a = await createTicketRun(fx.org.id, 'alex@example.com', 'Fit', 'The jacket does not fit.');
    expect(await processRun(a.run.id)).toBe('failed');
    expect(await ticketStatus(a.ticket.id)).toBe('NEEDS_ATTENTION');

    setAiProvider(undefined); // deterministic mock agent
    const b = await createTicketRun(fx.org.id, 'priya@example.com', 'Where', 'Where is order NS-1004?');
    expect(await processRun(b.run.id)).toBe('completed');
    expect(await ticketStatus(b.ticket.id)).toBe('RESOLVED');
    expect(await db.emailMessage.findFirstOrThrow({ where: { ticketId: b.ticket.id } })).toMatchObject({ status: 'SIMULATED' });
    expect(google.sent).toHaveLength(0);
  });

  it('keeps financial actions behind human approval: waiting for approval is not completion', async () => {
    setAiProvider(scriptedProvider([[{ name: 'check_refund_eligibility', args: { orderNumber: 'NS-1002' } }], [{ name: 'request_refund', args: { orderNumber: 'NS-1002', reason: 'Eligible' } }]], 'should not get here'));
    const { run, ticket } = await createTicketRun(fx.org.id, 'alex@example.com', 'Refund', 'Refund NS-1002 please');
    expect(await processRun(run.id)).toBe('waiting_approval');
    expect(await ticketStatus(ticket.id)).toBe('WAITING_APPROVAL');
    expect(await db.emailMessage.count({ where: { ticketId: ticket.id } })).toBe(0);
  });
});

describe('no duplicate customer emails', () => {
  it('one email per phase across retries, crash replays and concurrent calls, whatever the wording', async () => {
    const { run, ticket } = await createTicketRun(fx.org.id, 'alex@example.com', 'Status', 'Where is NS-1002?');
    await db.agentRun.update({ where: { id: run.id }, data: { status: 'RUNNING' } });
    const ctx = { orgId: fx.org.id, runId: run.id };
    const results = await Promise.all([
      executeTool({ ...ctx, toolCallId: 'a' }, 'send_customer_reply', { message: 'Your order was delivered.' }),
      executeTool({ ...ctx, toolCallId: 'b' }, 'send_customer_reply', { message: 'Good news: it was delivered!' }),
      executeTool({ ...ctx, toolCallId: 'c' }, 'send_customer_reply', { message: 'Your order was delivered.' }),
    ]);
    expect(await db.emailMessage.count({ where: { ticketId: ticket.id } })).toBe(1);
    expect(results.filter((r) => r.ok && !(r.result as { duplicate?: boolean }).duplicate)).toHaveLength(1);
    // A replay of the same call after a crash returns the stored email instead of sending again.
    const replay = await executeTool({ ...ctx, toolCallId: 'a' }, 'send_customer_reply', { message: (await db.emailMessage.findFirstOrThrow({ where: { ticketId: ticket.id } })).body });
    expect(replay).toMatchObject({ ok: true, result: { duplicate: true } });
    expect(await db.emailMessage.count({ where: { ticketId: ticket.id } })).toBe(1);
  });

  it('re-processing a finished run never sends a second email', async () => {
    setAiProvider(scriptedProvider([[{ name: 'send_customer_reply', args: { message: 'Your order shipped.' } }]]));
    const { run, ticket } = await createTicketRun(fx.org.id, 'priya@example.com', 'Where', 'Where is order NS-1004?');
    expect(await processRun(run.id)).toBe('completed');
    expect(await processRun(run.id)).toBe('skipped'); // e.g. a duplicate job after a worker restart
    expect(await db.emailMessage.count({ where: { ticketId: ticket.id } })).toBe(1);
  });
});

describe('AI provider rate limits (429)', () => {
  const ok = () =>
    new Response(JSON.stringify({ id: 'c1', object: 'chat.completion', created: 0, model: 'm', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hi' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  const limited = (headers: Record<string, string> = {}) => new Response(JSON.stringify({ error: { message: 'Rate limit exceeded', code: 429 } }), { status: 429, headers: { 'content-type': 'application/json', ...headers } });

  function provider(responses: (() => Response)[], maxRetries = 3) {
    const waits: number[] = [];
    let i = 0;
    const p = openRouterProvider({
      apiKey: 'sk-or-v1-test',
      model: 'test/free',
      maxRetries,
      timeoutMs: 5_000,
      fetch: (async () => responses[Math.min(i++, responses.length - 1)]!()) as typeof fetch,
      sleep: async (ms) => void waits.push(ms),
    });
    return { p, waits, requests: () => i };
  }
  const signal = () => new AbortController().signal;

  it('honours Retry-After and succeeds after transient 429s', async () => {
    const { p, waits, requests } = provider([() => limited({ 'retry-after': '2' }), () => limited(), ok]);
    const msg = await p.next([{ role: 'user', content: 'x' }], [], signal());
    expect(msg.content).toBe('hi');
    expect(requests()).toBe(3);
    expect(waits[0]).toBe(2_000); // provider-specified
    expect(waits[1]).toBeGreaterThanOrEqual(1_000); // exponential backoff, attempt 1: 1-2s
    expect(waits[1]).toBeLessThanOrEqual(2_000);
  });

  it('gives up after a bounded number of retries, and fails fast on long limits (daily caps)', async () => {
    const a = provider([() => limited()], 2);
    await expect(a.p.next([{ role: 'user', content: 'x' }], [], signal())).rejects.toBeInstanceOf(AiRateLimitError);
    expect(a.requests()).toBe(3);

    const b = provider([() => limited({ 'retry-after': '3600' })]);
    const err = await b.p.next([{ role: 'user', content: 'x' }], [], signal()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiRateLimitError);
    expect((err as AiRateLimitError).retryAfterMs).toBe(3_600_000);
    expect(b.requests()).toBe(1); // no pointless waiting
    expect(b.waits).toEqual([]);
  });

  it('parses Retry-After forms and bounds backoff', () => {
    const now = Date.parse('2026-11-28T12:00:00Z');
    expect(retryAfterMs(new Headers({ 'retry-after': '5' }), now)).toBe(5_000);
    expect(retryAfterMs(new Headers({ 'retry-after': 'Sat, 28 Nov 2026 12:00:30 GMT' }), now)).toBe(30_000);
    expect(retryAfterMs(new Headers({ 'retry-after-ms': '250' }), now)).toBe(250);
    expect(retryAfterMs(new Headers({ 'x-ratelimit-reset': String(now + 10_000) }), now)).toBe(10_000);
    expect(retryAfterMs(new Headers({}), now)).toBeNull();
    for (let n = 0; n < 10; n++) expect(backoffDelayMs(n, () => 1)).toBeLessThanOrEqual(16_000);
    expect(backoffDelayMs(0, () => 0)).toBe(500);
    expect(MAX_RETRY_WAIT_MS).toBeLessThan(60_000);
  });

  it('a long provider limit fails the run for a human instead of retrying all day', async () => {
    setAiProvider({ name: 'openrouter', model: 'test/free', next: async () => Promise.reject(new AiRateLimitError('OpenRouter rate limit (429)', 6 * 3_600_000)) });
    const { run, ticket } = await createTicketRun(fx.org.id, 'alex@example.com', 'Hi', 'Hello there friends.');
    expect(await processRun(run.id, { finalAttempt: false })).toBe('failed');
    expect(await ticketStatus(ticket.id)).toBe('NEEDS_ATTENTION');
  });
});
