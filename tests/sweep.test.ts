import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { db } from '../src/db.ts';
import { sweepDueWork } from '../src/integration-worker.ts';
import { setJobDispatcher, type JobData } from '../src/jobs.ts';
import { createFixture, createTicketRun } from './helpers.ts';

afterEach(() => setJobDispatcher(undefined));

describe('recovery sweep (worker/Redis restarts, missed enqueues)', () => {
  it('re-dispatches due webhook events, outbox emails, unsettled refunds and stale syncs from the database', async () => {
    const jobs: JobData[] = [];
    setJobDispatcher(async (d) => void jobs.push(d));
    const fx = await createFixture();
    const old = new Date(Date.now() - 10 * 60_000);
    const store = await db.shopifyStore.create({ data: { orgId: fx.org.id, shopDomain: `s-${randomBytes(3).toString('hex')}.myshopify.com`, status: 'CONNECTED', lastSyncAt: new Date(Date.now() - 86_400_000) } });
    const event = await db.webhookEvent.create({ data: { provider: 'shopify', externalId: randomBytes(6).toString('hex'), orgId: fx.org.id, topic: 'orders/updated', payload: {}, receivedAt: old } });
    const { ticket, run } = await createTicketRun(fx.org.id, 'alex@example.com', 'x', 'Body text here');
    const queued = await db.emailMessage.create({ data: { orgId: fx.org.id, ticketId: ticket.id, to: 'alex@example.com', subject: 's', body: 'b', provider: 'gmail', status: 'QUEUED', idempotencyKey: randomBytes(8).toString('hex'), createdAt: old } });
    const stuck = await db.emailMessage.create({ data: { orgId: fx.org.id, ticketId: ticket.id, to: 'alex@example.com', subject: 's', body: 'b', provider: 'gmail', status: 'SENDING', idempotencyKey: randomBytes(8).toString('hex'), updatedAt: old } });
    const approval = await db.approvalRequest.create({ data: { orgId: fx.org.id, runId: run.id, action: 'REFUND', parameters: {}, parametersDigest: randomBytes(32).toString('hex'), status: 'APPROVED' } });
    const refund = await db.refund.create({ data: { orgId: fx.org.id, orderId: fx.orders.delivered.id, approvalId: approval.id, amountCents: 1, currency: 'usd', provider: 'mock', idempotencyKey: randomBytes(8).toString('hex'), status: 'UNKNOWN' } });
    await sweepDueWork();
    expect(jobs).toEqual(
      expect.arrayContaining([
        { kind: 'shopify-sync', storeId: store.id },
        { kind: 'webhook', eventId: event.id },
        { kind: 'email-send', emailId: queued.id },
        { kind: 'email-send', emailId: stuck.id },
        { kind: 'refund-reconcile', refundId: refund.id },
      ]),
    );
  });
});
