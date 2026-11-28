import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { processRun } from '../src/agent.ts';
import { db } from '../src/db.ts';
import { closeQueue, getQueue } from '../src/queue.ts';
import { createFixture, createTicketRun, startServer, type Fixture } from './helpers.ts';

let srv: Awaited<ReturnType<typeof startServer>>;
let fx: Fixture;
beforeAll(async () => {
  srv = await startServer();
});
afterAll(async () => {
  await srv.close();
  await getQueue().obliterate({ force: true });
  await closeQueue();
});
beforeEach(async () => {
  fx = await createFixture();
});

async function pendingApproval() {
  const { run, ticket } = await createTicketRun(fx.org.id, 'alex@example.com', 'Refund', 'Please refund NS-1002');
  expect(await processRun(run.id)).toBe('waiting_approval');
  const approval = await db.approvalRequest.findFirstOrThrow({ where: { runId: run.id } });
  return { run, ticket, approval };
}

describe('health', () => {
  it('reports liveness and readiness of PostgreSQL and Redis', async () => {
    expect(await srv.request('GET', '/health')).toEqual({ status: 200, body: { status: 'ok', apiVersion: expect.any(Number) } });
    expect(await srv.request('GET', '/ready')).toEqual({ status: 200, body: { status: 'ready', checks: { database: true, redis: true } } });
  });
});

describe('ticket intake validation', () => {
  const path = () => `/api/public/orgs/${fx.org.slug}/tickets`;
  it('creates a ticket and a persistent queued run, and dispatches it', async () => {
    const res = await srv.request('POST', path(), { body: { email: 'Alex@Example.com', subject: 'Where is my order', body: 'Where is NS-1001?' } });
    expect(res.status).toBe(202);
    expect(res.body.dispatched).toBe(true);
    const run = await db.agentRun.findUniqueOrThrow({ where: { id: res.body.runId }, include: { ticket: true } });
    expect(run).toMatchObject({ status: 'QUEUED', orgId: fx.org.id, aiProvider: 'mock' });
    expect(run.ticket).toMatchObject({ customerEmail: 'alex@example.com', customerId: fx.customers.alex.id, status: 'OPEN' });
    expect(await getQueue().getJob(run.id)).toBeTruthy();
    expect(await db.auditEvent.count({ where: { ticketId: run.ticketId, action: { in: ['ticket.created', 'run.queued'] } } })).toBe(2);
  });

  it.each([
    [{}, ['"email" is required', '"subject" is required', '"body" is required']],
    [{ email: 'not-an-email', subject: 'Hello', body: 'Hello there' }, ['"email" has an invalid format']],
    [{ email: 'a@b.co', subject: 'Hi', body: 'Hello there' }, ['"subject" must be at least 3 characters']],
    [{ email: 'a@b.co', subject: 'Hello', body: 'x'.repeat(5001) }, ['"body" must be at most 5000 characters']],
    [{ email: 'a@b.co', subject: 'Hello', body: 'Hello there', orgId: 'other' }, ['unexpected field "orgId"']],
    [{ email: 'a@b.co', subject: 42, body: 'Hello there' }, ['"subject" must be a string']],
  ])('rejects invalid input %#', async (body, details) => {
    const res = await srv.request('POST', path(), { body });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Validation failed', details });
  });

  it('rejects malformed JSON, oversized bodies and unknown organizations', async () => {
    expect((await srv.request('POST', path(), { raw: '{"email":' })).status).toBe(400);
    expect((await srv.request('POST', path(), { raw: JSON.stringify({ body: 'x'.repeat(40_000) }) })).status).toBe(413);
    expect((await srv.request('POST', '/api/public/orgs/does-not-exist/tickets', { body: { email: 'a@b.co', subject: 'Hello', body: 'Hello there' } })).status).toBe(404);
  });
});

describe('authentication and authorization', () => {
  it('requires a valid token for the dashboard API', async () => {
    expect((await srv.request('GET', '/api/tickets')).status).toBe(401);
    expect((await srv.request('GET', '/api/tickets', { token: 'x'.repeat(32) })).status).toBe(401);
    const me = await srv.request('GET', '/api/me', { token: fx.viewerToken });
    expect(me.status).toBe(200);
    expect(me.body.user.role).toBe('VIEWER');
    expect(me.body.system.aiProvider).toMatch(/^mock/);
    expect(JSON.stringify(me.body)).not.toMatch(/apiTokenHash|sk_|OPENAI_API_KEY/);
  });

  it('only lets administrators decide approvals, control the kill switch and retry runs', async () => {
    const { approval, run } = await pendingApproval();
    const decide = await srv.request('POST', `/api/approvals/${approval.id}/decision`, { token: fx.viewerToken, body: { decision: 'APPROVE', parametersDigest: approval.parametersDigest } });
    expect(decide).toEqual({ status: 403, body: { error: 'Administrator role required' } });
    expect((await srv.request('POST', '/api/agent/kill-switch', { token: fx.viewerToken, body: { paused: true } })).status).toBe(403);
    expect((await srv.request('POST', `/api/runs/${run.id}/retry`, { token: fx.viewerToken })).status).toBe(403);
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('PENDING');
  });
});

describe('tenant isolation', () => {
  it("never exposes or acts on another organization's data", async () => {
    const { approval, run, ticket } = await pendingApproval();
    const other = await createFixture();
    const t = other.adminToken;
    expect((await srv.request('GET', `/api/tickets/${ticket.id}`, { token: t })).status).toBe(404);
    expect((await srv.request('GET', `/api/runs/${run.id}`, { token: t })).status).toBe(404);
    expect((await srv.request('POST', `/api/approvals/${approval.id}/decision`, { token: t, body: { decision: 'APPROVE', parametersDigest: approval.parametersDigest } })).status).toBe(404);
    expect((await srv.request('GET', `/api/audit-events?runId=${run.id}`, { token: t })).body).toMatchObject({ items: [], total: 0 });
    for (const path of ['/api/tickets', '/api/approvals', '/api/orders', '/api/customers', '/api/audit-events']) {
      const res = await srv.request('GET', path, { token: t });
      expect(res.status).toBe(200);
      expect(res.body.items.every((row: { orgId: string }) => row.orgId === other.org.id)).toBe(true);
    }
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('PENDING');
  });

  it('does not expose payment identifiers', async () => {
    await db.order.update({ where: { id: fx.orders.paid.id }, data: { paymentIntentId: 'pi_secret_123' } });
    const res = await srv.request('GET', '/api/orders', { token: fx.adminToken });
    expect(JSON.stringify(res.body)).not.toContain('pi_secret_123');
    expect(res.body.items.find((o: { number: string }) => o.number === 'NS-1001').hasPaymentIntent).toBe(true);
    const detail = await srv.request('GET', `/api/orders/${fx.orders.paid.id}`, { token: fx.adminToken });
    expect(JSON.stringify(detail.body)).not.toContain('pi_secret_123');
  });
});

describe('approval decisions', () => {
  it('binds the decision to the exact reviewed parameters', async () => {
    const { approval, run } = await pendingApproval();
    const url = `/api/approvals/${approval.id}/decision`;
    const wrong = await srv.request('POST', url, { token: fx.adminToken, body: { decision: 'APPROVE', parametersDigest: 'a'.repeat(64) } });
    expect(wrong).toEqual({ status: 409, body: { error: 'Approval parameters do not match what was reviewed' } });
    expect((await srv.request('POST', url, { token: fx.adminToken, body: { decision: 'MAYBE', parametersDigest: approval.parametersDigest } })).status).toBe(400);

    const ok = await srv.request('POST', url, { token: fx.adminToken, body: { decision: 'APPROVE', parametersDigest: approval.parametersDigest, note: 'Fine' } });
    expect(ok).toEqual({ status: 200, body: { status: 'APPROVED', resumed: true } });
    expect(await db.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).toMatchObject({ status: 'APPROVED', decidedById: fx.admin.id, decisionNote: 'Fine' });
    expect((await db.agentRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe('QUEUED');
    expect(await getQueue().getJob(run.id)).toBeTruthy();
    const event = await db.auditEvent.findFirstOrThrow({ where: { runId: run.id, action: 'approval.approved' } });
    expect(event).toMatchObject({ actorType: 'USER', actorId: fx.admin.id });
    expect(event.data).toMatchObject({ parametersDigest: approval.parametersDigest, parameters: { amountCents: 14950 } });

    // Decisions are final: a second (or concurrent) decision is refused.
    expect((await srv.request('POST', url, { token: fx.adminToken, body: { decision: 'REJECT', parametersDigest: approval.parametersDigest } })).status).toBe(409);
  });

  it('refuses to approve parameters that were modified in storage', async () => {
    const { approval } = await pendingApproval();
    await db.approvalRequest.update({ where: { id: approval.id }, data: { parameters: { ...(approval.parameters as object), amountCents: 1 } } });
    const res = await srv.request('POST', `/api/approvals/${approval.id}/decision`, { token: fx.adminToken, body: { decision: 'APPROVE', parametersDigest: approval.parametersDigest } });
    expect(res.status).toBe(409);
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('PENDING');
    expect(await db.auditEvent.count({ where: { runId: approval.runId, action: 'approval.tamper_detected' } })).toBe(1);
  });
});

describe('kill switch endpoint', () => {
  it('pauses and resumes the organization agent with an audit trail', async () => {
    expect(await srv.request('POST', '/api/agent/kill-switch', { token: fx.adminToken, body: { paused: 'yes' } })).toMatchObject({ status: 400 });
    expect(await srv.request('POST', '/api/agent/kill-switch', { token: fx.adminToken, body: { paused: true } })).toEqual({ status: 200, body: { agentPaused: true } });
    expect((await db.organization.findUniqueOrThrow({ where: { id: fx.org.id } })).agentPaused).toBe(true);
    const { run } = await createTicketRun(fx.org.id, 'alex@example.com', 'x', 'hello');
    expect(await processRun(run.id)).toBe('paused');
    expect(await srv.request('POST', '/api/agent/kill-switch', { token: fx.adminToken, body: { paused: false } })).toEqual({ status: 200, body: { agentPaused: false } });
    expect(await getQueue().getJob(run.id)).toBeTruthy(); // queued runs are re-dispatched on resume
    const actions = (await db.auditEvent.findMany({ where: { orgId: fx.org.id, action: { startsWith: 'agent.' } } })).map((e) => e.action).sort();
    expect(actions).toEqual(['agent.paused', 'agent.resumed']);
  });
});
