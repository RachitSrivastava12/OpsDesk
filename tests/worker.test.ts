import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AiRateLimitError, mockProvider, setAiProvider, type AiProvider } from '../src/ai.ts';
import { db } from '../src/db.ts';
import type { RunStatus } from '../src/generated/prisma/enums.ts';
import { closeQueue, getQueue, reconcile } from '../src/queue.ts';
import { startWorker } from '../src/worker.ts';
import { createFixture, createTicketRun, startServer, waitFor, type Fixture } from './helpers.ts';

let srv: Awaited<ReturnType<typeof startServer>>;
let worker: ReturnType<typeof startWorker>;
let fx: Fixture;

beforeAll(async () => {
  await getQueue().obliterate({ force: true });
  srv = await startServer();
  worker = startWorker();
});
afterAll(async () => {
  await worker.close();
  await srv.close();
  await getQueue().obliterate({ force: true });
  await closeQueue();
});
beforeEach(async () => {
  fx = await createFixture();
});
afterEach(() => setAiProvider(undefined));

const runReaches = (runId: string, status: RunStatus) =>
  waitFor(async () => {
    const run = await db.agentRun.findUniqueOrThrow({ where: { id: runId } });
    return run.status === status ? run : null;
  });

describe('end-to-end: support ticket to approved refund', () => {
  it('runs the complete workflow through the API, queue, worker, MCP tools, approval and refund', async () => {
    // 1. A support operator logs the customer's request (operator-verified identity; a public form
    //    submission alone is not enough for financial actions - see identity tests).
    const created = await srv.request('POST', '/api/tickets', {
      token: fx.adminToken,
      body: { email: 'alex@example.com', subject: 'Refund for my jacket', body: "Order NS-1002 doesn't fit. Can I get a refund?" },
    });
    expect(created.status).toBe(202);
    const { runId, ticketId } = created.body as { runId: string; ticketId: string };

    // 2-7. Worker processes the run and stops at the approval gate.
    await runReaches(runId, 'WAITING_APPROVAL');
    const pending = await srv.request('GET', '/api/approvals?status=PENDING', { token: fx.adminToken });
    expect(pending.body.total).toBe(1);
    const approval = pending.body.items[0];
    expect(approval.order).toMatchObject({ number: 'NS-1002', totalCents: 14950 });
    expect(approval.policyNow).toMatchObject({ eligible: true });
    expect(approval.policyAtRequest).toMatchObject({ eligible: true, code: 'ELIGIBLE' });
    expect(approval.parameters).toMatchObject({ action: 'REFUND', orderNumber: 'NS-1002', amountCents: 14950 });
    expect(await db.refund.count({ where: { orgId: fx.org.id } })).toBe(0);

    // 8. Administrator approves the exact parameters.
    const decided = await srv.request('POST', `/api/approvals/${approval.id}/decision`, {
      token: fx.adminToken,
      body: { decision: 'APPROVE', parametersDigest: approval.parametersDigest },
    });
    expect(decided.body).toEqual({ status: 'APPROVED', resumed: true });

    // 9. Worker resumes and executes the approved refund, then replies to the customer.
    await runReaches(runId, 'COMPLETED');
    const runView = await srv.request('GET', `/api/runs/${runId}`, { token: fx.viewerToken });
    expect(runView.status).toBe(200);
    expect(runView.body.tools.map((t: { name: string }) => t.name)).toEqual([
      'record_intent',
      'get_customer',
      'get_order',
      'check_refund_eligibility',
      'request_refund',
      'send_customer_reply',
    ]);
    expect(runView.body.approvals[0]).toMatchObject({ status: 'EXECUTED', decidedBy: { name: 'Admin' } });
    expect(runView.body.leaseToken).toBeUndefined();
    const refund = await db.refund.findUniqueOrThrow({ where: { orderId: fx.orders.delivered.id } });
    expect(refund).toMatchObject({ status: 'SUCCEEDED', amountCents: 14950, provider: 'mock' });
    const ticket = await srv.request('GET', `/api/tickets/${ticketId}`, { token: fx.viewerToken });
    expect(ticket.body).toMatchObject({ status: 'RESOLVED', intent: 'REFUND' });
    expect(ticket.body.emails).toHaveLength(1);
    expect(ticket.body.emails[0].body).toContain('has been processed');

    // 10. Every step is in the audit log, in order.
    const actions = (runView.body.events as { action: string }[]).map((e) => e.action);
    const expectInOrder = ['run.queued', 'run.started', 'approval.requested', 'run.waiting_approval', 'approval.approved', 'run.resumed', 'run.started', 'refund.executed', 'run.completed'];
    let cursor = -1;
    for (const a of expectInOrder) {
      const next = actions.indexOf(a, cursor + 1);
      expect(next, `audit event ${a} after index ${cursor}`).toBeGreaterThan(cursor);
      cursor = next;
    }
    expect(actions.filter((a) => a === 'tool.succeeded')).toHaveLength(6);
  });
});

describe('worker retries and recovery', () => {
  it('retries transient AI failures with bounded attempts and then succeeds', async () => {
    let failures = 0;
    const real = mockProvider();
    const flaky: AiProvider = {
      name: 'mock',
      model: 'flaky',
      async next(m, t, s) {
        if (failures < 2) {
          failures++;
          throw new Error('OpenAI 503 (simulated)');
        }
        return real.next(m, t, s);
      },
    };
    setAiProvider(flaky);
    const { run } = await createTicketRun(fx.org.id, 'priya@example.com', 'Status', 'Where is NS-1004?');
    await getQueue().add('process-run', { runId: run.id }, { jobId: run.id, attempts: 3, backoff: { type: 'fixed', delay: 20 }, removeOnComplete: true, removeOnFail: true });
    const done = await runReaches(run.id, 'COMPLETED');
    expect(done.attempts).toBe(3);
    expect(await db.auditEvent.count({ where: { runId: run.id, action: 'run.retry_scheduled' } })).toBe(2);
  });

  it('marks the run FAILED and the ticket NEEDS_ATTENTION once attempts are exhausted', async () => {
    setAiProvider({ name: 'mock', model: 'down', next: async () => Promise.reject(new Error('provider down')) });
    const { run, ticket } = await createTicketRun(fx.org.id, 'priya@example.com', 'Status', 'Where is NS-1004?');
    await getQueue().add('process-run', { runId: run.id }, { jobId: run.id, attempts: 3, backoff: { type: 'fixed', delay: 20 }, removeOnComplete: true, removeOnFail: true });
    const failed = await runReaches(run.id, 'FAILED');
    expect(failed).toMatchObject({ attempts: 3, lastError: 'provider down' });
    expect((await db.supportTicket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe('NEEDS_ATTENTION');

    // An administrator can retry a failed run once the provider recovers.
    setAiProvider(undefined);
    expect((await srv.request('POST', `/api/runs/${run.id}/retry`, { token: fx.adminToken })).status).toBe(200);
    await runReaches(run.id, 'COMPLETED');
  });

  it('recovers runs whose dispatch to the queue was lost', async () => {
    // Committed to the database but never enqueued (e.g. Redis was down or the API crashed).
    const { run } = await createTicketRun(fx.org.id, 'priya@example.com', 'Status', 'Where is NS-1004?');
    expect(await getQueue().getJob(run.id)).toBeUndefined();
    const result = await reconcile();
    expect(result.redispatched).toBeGreaterThanOrEqual(1);
    await runReaches(run.id, 'COMPLETED');
    expect(await db.auditEvent.count({ where: { runId: run.id, action: 'run.redispatched' } })).toBe(1);
  });

  it('recovers runs abandoned by a crashed worker after the lease expires', async () => {
    const { run } = await createTicketRun(fx.org.id, 'priya@example.com', 'Status', 'Where is NS-1004?');
    await db.agentRun.update({ where: { id: run.id }, data: { status: 'RUNNING', attempts: 1, leaseToken: 'crashed-worker', leaseExpiresAt: new Date(Date.now() - 1_000) } });
    const result = await reconcile();
    expect(result.recovered).toBeGreaterThanOrEqual(1);
    const done = await runReaches(run.id, 'COMPLETED');
    expect(done.attempts).toBe(2);
    expect(await db.auditEvent.count({ where: { runId: run.id, action: 'run.recovered' } })).toBe(1);
  });

  it('does not process runs of a paused organization', async () => {
    await db.organization.update({ where: { id: fx.org.id }, data: { agentPaused: true } });
    const { run } = await createTicketRun(fx.org.id, 'priya@example.com', 'Status', 'Where is NS-1004?');
    await getQueue().add('process-run', { runId: run.id }, { jobId: run.id, removeOnComplete: true });
    await waitFor(async () => !(await getQueue().getJob(run.id)));
    expect(await db.agentRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ status: 'QUEUED', steps: 0 });
    await reconcile();
    expect(await db.auditEvent.count({ where: { runId: run.id, action: 'run.redispatched' } })).toBe(0);
    expect(await getQueue().getJob(run.id)).toBeUndefined();
  });

  it('delays a rate-limited run in BullMQ by Retry-After without consuming an attempt or repeating tool calls', async () => {
    const real = mockProvider();
    let calls = 0;
    const limited: AiProvider = {
      name: 'mock',
      model: 'rate-limited',
      async next(m, t, s) {
        calls++;
        // Fail the 3rd model call (after record_intent and get_customer have run) twice, like a 429 burst.
        if (calls === 3 || calls === 4) throw new AiRateLimitError('OpenRouter rate limit (429)', 1_200);
        return real.next(m, t, s);
      },
    };
    setAiProvider(limited);
    const { run } = await createTicketRun(fx.org.id, 'priya@example.com', 'Status', 'Where is NS-1004?');
    const started = Date.now();
    // attempts: 1 - any consumed attempt would make the run fail instead of completing.
    await getQueue().add('process-run', { runId: run.id }, { jobId: run.id, attempts: 1, removeOnComplete: true, removeOnFail: true });
    const done = await runReaches(run.id, 'COMPLETED');
    expect(Date.now() - started).toBeGreaterThanOrEqual(2 * 1_200);
    expect(done.rateLimitRetries).toBe(2);
    expect(await db.auditEvent.count({ where: { runId: run.id, action: 'run.rate_limited' } })).toBe(2);
    const tools = await db.toolExecution.findMany({ where: { runId: run.id }, orderBy: { createdAt: 'asc' } });
    expect(tools.map((t) => t.name)).toEqual(['record_intent', 'get_customer', 'get_order', 'send_customer_reply']); // nothing repeated
    expect(await db.emailMessage.count({ where: { runId: run.id } })).toBe(1);
  });
});
