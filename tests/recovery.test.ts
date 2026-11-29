// Regression tests for production issues: Shopify refund schema error, safe recovery of failed refund
// approvals, ticket state after a failed refund, and webhook registration recovery.

import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { executeApproval, MAX_REFUND_RECOVERIES, reconcileRefund } from '../src/actions.ts';
import { processRun } from '../src/agent.ts';
import { setAiProvider } from '../src/ai.ts';
import { db } from '../src/db.ts';
import { setProviderFetch } from '../src/integrations/http.ts';
import { registerWebhooks, syncShopifyStore, tokenData, upsertShopifyOrder } from '../src/integrations/shopify.ts';
import { runJob, sweepDueWork } from '../src/integration-worker.ts';
import { setJobDispatcher, type JobData } from '../src/jobs.ts';
import { claimsRefundCompleted, executeTool } from '../src/tools.ts';
import { config } from '../src/config.ts';
import { composeFetch, FakeShopify, shopifyOrder } from './fakes.ts';
import { createFixture, createTicketRun, scriptedProvider, startServer, type Fixture } from './helpers.ts';

let srv: Awaited<ReturnType<typeof startServer>>;
let fake: FakeShopify;
let fx: Fixture;
let jobs: JobData[];

beforeAll(async () => {
  srv = await startServer();
});
afterAll(async () => {
  await srv.close();
});
beforeEach(async () => {
  fake = new FakeShopify(`store-${randomBytes(4).toString('hex')}.myshopify.com`);
  setProviderFetch(composeFetch(fake.handler));
  jobs = [];
  setJobDispatcher(async (d) => void jobs.push(d));
  fx = await createFixture();
});
afterEach(() => {
  setProviderFetch(undefined);
  setJobDispatcher(undefined);
  setAiProvider(undefined);
});

async function connectStore(orgId: string) {
  const store = await db.shopifyStore.create({ data: { orgId, shopDomain: fake.shop, status: 'CONNECTED' } });
  return db.shopifyStore.update({
    where: { id: store.id },
    data: { ...tokenData(store, { access_token: fake.issue(), scope: fake.grantedScopes, expires_in: 3600, refresh_token: 'shprt_fakeinitialyyyyyyyy' }), activeShopDomain: fake.shop, connectedAt: new Date() },
  });
}

/** A Shopify test order of alex@example.com with an APPROVED refund request. */
async function approvedShopifyRefund() {
  await connectStore(fx.org.id);
  const node = shopifyOrder(42, { email: 'alex@example.com' });
  fake.orders = [node];
  await upsertShopifyOrder(fx.org.id, node);
  const order = await db.order.findFirstOrThrow({ where: { orgId: fx.org.id, externalId: node.id } });
  const { run, ticket } = await createTicketRun(fx.org.id, 'alex@example.com', 'Refund', 'Refund order #1042 please');
  await db.agentRun.update({ where: { id: run.id }, data: { status: 'RUNNING' } });
  const proposed = await executeTool({ orgId: fx.org.id, runId: run.id }, 'request_refund', { orderNumber: '#1042', reason: 'Damaged' });
  expect(proposed).toMatchObject({ ok: true });
  const approval = await db.approvalRequest.findFirstOrThrow({ where: { runId: run.id } });
  await db.approvalRequest.update({ where: { id: approval.id }, data: { status: 'APPROVED', decidedById: fx.admin.id, decidedAt: new Date() } });
  return { order, run, ticket, approval };
}

const retry = (approvalId: string, body: Record<string, unknown>, token = fx.adminToken) => srv.request('POST', `/api/approvals/${approvalId}/retry`, { token, body });
const runReconcileJobs = async () => {
  const pending = jobs.filter((j) => j.kind === 'refund-reconcile');
  jobs = [];
  const out = [];
  for (const j of pending) out.push(await runJob(j));
  return out;
};

describe('Shopify refundCreate against the real schema', () => {
  it('selects only fields that exist on UserError (field, message)', async () => {
    const { order, approval } = await approvedShopifyRefund();
    const result = await executeApproval(fx.org.id, approval.id);
    expect(result.status).toBe('executed'); // the fake rejects `userErrors { ... code }` like Shopify does
    expect(fake.refunds).toHaveLength(1);
    expect((await db.refund.findUniqueOrThrow({ where: { orderId: order.id } })).status).toBe('SUCCEEDED');
  });
});

describe('safe recovery of failed refund approvals', () => {
  it('retries a definitively failed refund once, after reconciling Shopify, with a fresh idempotency key', async () => {
    const { order, approval, ticket } = await approvedShopifyRefund();
    fake.refundFailure = 'rejected'; // the production failure: Shopify rejected the mutation
    const failed = await executeApproval(fx.org.id, approval.id);
    expect(failed.status).toBe('failed');
    const before = await db.refund.findUniqueOrThrow({ where: { orderId: order.id } });
    expect(before.status).toBe('FAILED');
    expect(fake.refunds).toHaveLength(0);

    // Viewers cannot retry, and the exact approved parameters must be re-confirmed.
    expect((await retry(approval.id, { parametersDigest: approval.parametersDigest }, fx.viewerToken)).status).toBe(403);
    expect((await retry(approval.id, { parametersDigest: 'a'.repeat(64) })).status).toBe(409);

    const r = await retry(approval.id, { parametersDigest: approval.parametersDigest, note: 'schema fixed' });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('retry_queued');
    const armed = await db.refund.findUniqueOrThrow({ where: { orderId: order.id } });
    expect(armed).toMatchObject({ id: before.id, status: 'PENDING', recoveries: 1, attempts: 0 });
    expect(armed.idempotencyKey).not.toBe(before.idempotencyKey);
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('APPROVED');
    // A second retry while the first is in flight is refused.
    expect((await retry(approval.id, { parametersDigest: approval.parametersDigest })).status).toBe(409);

    expect(await runReconcileJobs()).toEqual(['succeeded']);
    expect(fake.refunds).toHaveLength(1);
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('EXECUTED');
    expect((await db.supportTicket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe('RESOLVED');
    const confirmations = await db.emailMessage.findMany({ where: { ticketId: ticket.id, kind: 'SYSTEM' } });
    expect(confirmations).toHaveLength(1);

    const audit = await db.auditEvent.findFirstOrThrow({ where: { orgId: fx.org.id, action: 'refund.retry_requested' } });
    expect(audit).toMatchObject({ actorType: 'USER', actorId: fx.admin.id });
    expect(audit.data).toMatchObject({ previousIdempotencyKey: before.idempotencyKey, providerRecord: 'none', note: 'schema fixed' });
    expect(String((audit.data as { previousError: string }).previousError)).toMatch(/UserError/);
  });

  it('records a refund Shopify already holds instead of sending another one', async () => {
    const { order, approval, ticket } = await approvedShopifyRefund();
    expect((await executeApproval(fx.org.id, approval.id)).status).toBe('executed');
    expect(fake.refundCreateCalls).toBe(1);
    // Simulate the production state: OpsDesk recorded a failure although Shopify created the refund.
    await db.refund.update({ where: { orderId: order.id }, data: { status: 'FAILED', error: 'simulated local failure' } });
    await db.approvalRequest.update({ where: { id: approval.id }, data: { status: 'FAILED', error: 'simulated local failure' } });
    await db.order.update({ where: { id: order.id }, data: { status: 'DELIVERED', refundedCents: 0 } });

    const r = await retry(approval.id, { parametersDigest: approval.parametersDigest });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('already_refunded');
    expect(fake.refundCreateCalls).toBe(1); // nothing re-sent
    expect(fake.refunds).toHaveLength(1);
    expect(await db.refund.findUniqueOrThrow({ where: { orderId: order.id } })).toMatchObject({ status: 'SUCCEEDED', recoveries: 0 });
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('EXECUTED');
    expect((await db.supportTicket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe('RESOLVED');
    expect(await db.auditEvent.count({ where: { orgId: fx.org.id, action: 'refund.recovery_reconciled' } })).toBe(1);
  });

  it('refuses a retry when the order was refunded in Shopify by someone else, or Shopify cannot be checked', async () => {
    const { order, approval } = await approvedShopifyRefund();
    fake.refundFailure = 'rejected';
    expect((await executeApproval(fx.org.id, approval.id)).status).toBe('failed');

    fake.orders[0]!.totalRefundedSet = { shopMoney: { amount: '49.95', currencyCode: 'USD' } }; // refunded manually in Shopify
    const refused = await retry(approval.id, { parametersDigest: approval.parametersDigest });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/already has refunds/);

    fake.orders[0]!.totalRefundedSet = { shopMoney: { amount: '0.0', currencyCode: 'USD' } };
    setProviderFetch(async () => {
      throw new TypeError('fetch failed');
    });
    const unreachable = await retry(approval.id, { parametersDigest: approval.parametersDigest });
    expect(unreachable.status).toBe(503);
    setProviderFetch(composeFetch(fake.handler));

    // Nothing changed by the refused attempts.
    expect(await db.refund.findUniqueOrThrow({ where: { orderId: order.id } })).toMatchObject({ status: 'FAILED', recoveries: 0 });
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('FAILED');
    expect(fake.refundCreateCalls).toBe(1);
  });

  it('allows only one of two concurrent retries, and bounds the number of retries', async () => {
    const { order, approval } = await approvedShopifyRefund();
    fake.refundFailure = 'rejected';
    expect((await executeApproval(fx.org.id, approval.id)).status).toBe('failed');
    const results = await Promise.all([retry(approval.id, { parametersDigest: approval.parametersDigest }), retry(approval.id, { parametersDigest: approval.parametersDigest })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await db.refund.findUniqueOrThrow({ where: { orderId: order.id } })).recoveries).toBe(1);

    await db.refund.update({ where: { orderId: order.id }, data: { status: 'FAILED', recoveries: MAX_REFUND_RECOVERIES } });
    await db.approvalRequest.update({ where: { id: approval.id }, data: { status: 'FAILED' } });
    const capped = await retry(approval.id, { parametersDigest: approval.parametersDigest });
    expect(capped.status).toBe(409);
    expect(capped.body.error).toMatch(/already retried/);
  });

  it('fails the retried refund for a human again if Shopify still refuses it, without telling the customer anything false', async () => {
    const { order, approval, ticket } = await approvedShopifyRefund();
    fake.refundFailure = 'rejected';
    expect((await executeApproval(fx.org.id, approval.id)).status).toBe('failed');
    expect((await retry(approval.id, { parametersDigest: approval.parametersDigest })).status).toBe(200);
    fake.refundFailure = 'rejected';
    expect(await runReconcileJobs()).toEqual(['failed']);
    expect((await db.refund.findUniqueOrThrow({ where: { orderId: order.id } })).status).toBe('FAILED');
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('FAILED');
    expect((await db.supportTicket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe('NEEDS_ATTENTION');
    expect(await db.emailMessage.count({ where: { ticketId: ticket.id } })).toBe(0);
  });
});

describe('ticket and agent state after a failed refund', () => {
  it('never resolves a ticket whose approved refund failed, even if the agent claims success', async () => {
    const { approval, run, ticket } = await approvedShopifyRefund();
    fake.refundFailure = 'rejected';
    // A model that ignores the failure and claims the refund went through, then tries to resolve.
    const provider = scriptedProvider([
      [{ name: 'send_customer_reply', args: { message: 'Good news, your refund has been processed and is on its way!' } }],
      [{ name: 'send_customer_reply', args: { message: 'There was a problem with your refund; a teammate will follow up.' } }],
    ]);
    await db.agentRun.update({ where: { id: run.id }, data: { status: 'QUEUED' } });
    expect(await processRun(run.id, { provider })).toBe('completed');

    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('FAILED');
    const emails = await db.emailMessage.findMany({ where: { ticketId: ticket.id } });
    expect(emails.map((e) => e.body)).toEqual(['There was a problem with your refund; a teammate will follow up.']);
    expect(await db.toolExecution.count({ where: { runId: run.id, name: 'send_customer_reply', status: 'DENIED' } })).toBe(1);
    expect(await db.auditEvent.count({ where: { runId: run.id, action: 'agent.false_refund_claim_blocked' } })).toBe(1);
    expect((await db.supportTicket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe('NEEDS_ATTENTION');
    const update = ((await db.agentRun.findUniqueOrThrow({ where: { id: run.id } })).messages as { role: string; content: string }[]).find((m) => m.content?.startsWith?.('APPROVAL_UPDATE'));
    expect(update?.content).toMatch(/FAILED[\s\S]*Do NOT tell the customer it succeeded/);
  });

  it('recognises refund-completion claims but not progress or negative statements', () => {
    for (const m of ['Your refund has been processed.', 'We have refunded your order.', 'You have been refunded in full.', 'The refund is complete.', "Your refund's been issued", 'We issued you a refund today'])
      expect(claimsRefundCompleted(m), m).toBe(true);
    for (const m of [
      'The refund for order 1042 has been approved and is being processed by our payment provider.',
      'Your refund has not been processed yet.',
      'We could not refund this order.',
      'A teammate will review your refund request.',
    ])
      expect(claimsRefundCompleted(m), m).toBe(false);
  });
});

describe('Shopify webhook registration recovery', () => {
  const withHttpsAppUrl = async (fn: () => Promise<void>) => {
    const previous = config.appUrl;
    (config as { appUrl: string }).appUrl = 'https://opsdesk.example';
    try {
      await fn();
    } finally {
      (config as { appUrl: string }).appUrl = previous;
    }
  };

  it('replaces a stale protected-customer-data error once access is granted, without duplicate subscriptions', async () => {
    await withHttpsAppUrl(async () => {
      const store = await connectStore(fx.org.id);
      fake.webhookProtectedDenied = true;
      const first = await registerWebhooks(store.id);
      expect(first.ok).toBe(false);
      expect(first.registered).toEqual(['APP_UNINSTALLED']);
      let row = await db.shopifyStore.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookError).toMatch(/ORDERS_CREATE.*protected customer data/);
      expect(row.webhooksRegisteredAt).toBeNull();
      expect(row.webhookCheckedAt).not.toBeNull();

      // Access approved in Shopify. Not retried before the interval...
      fake.webhookProtectedDenied = false;
      await sweepDueWork();
      expect(jobs.filter((j) => j.kind === 'shopify-webhooks' && j.storeId === store.id)).toHaveLength(0);
      // ...but a successful order sync re-registers immediately.
      await db.shopifyStore.update({ where: { id: store.id }, data: { webhookCheckedAt: new Date(Date.now() - 10 * 60_000) } });
      fake.orders = [shopifyOrder(7)];
      await syncShopifyStore(store.id, { full: true });
      row = await db.shopifyStore.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookError).toBeNull();
      expect(row.webhooksRegisteredAt).not.toBeNull();
      expect(new Set(fake.webhookSubscriptions).size).toBe(fake.webhookSubscriptions.length); // no duplicates
      expect(fake.webhookSubscriptions).toHaveLength(7);

      // Running it again is a no-op.
      const again = await registerWebhooks(store.id);
      expect(again.ok).toBe(true);
      expect(fake.webhookSubscriptions).toHaveLength(7);
    });
  });

  it('retries failed registration from the background sweep and from the admin endpoint', async () => {
    await withHttpsAppUrl(async () => {
      const store = await connectStore(fx.org.id);
      fake.webhookProtectedDenied = true;
      await registerWebhooks(store.id);
      await db.shopifyStore.update({ where: { id: store.id }, data: { webhookCheckedAt: new Date(Date.now() - 2 * 3_600_000), lastSyncAt: new Date(), syncStatus: 'SUCCEEDED' } });
      fake.webhookProtectedDenied = false;
      await sweepDueWork();
      const job = jobs.find((j) => j.kind === 'shopify-webhooks' && j.storeId === store.id);
      expect(job).toMatchObject({ storeId: store.id });
      await runJob(job!);
      expect((await db.shopifyStore.findUniqueOrThrow({ where: { id: store.id } })).webhookError).toBeNull();

      const r = await srv.request('POST', '/api/integrations/shopify/webhooks', { token: fx.adminToken });
      expect(r.status).toBe(200);
      expect(r.body.ok).toBe(true);
      expect((await srv.request('POST', '/api/integrations/shopify/webhooks', { token: fx.viewerToken })).status).toBe(403);
    });
  });
});
