// Integration job processing and the periodic "due work" sweep.
//
// The sweep is what makes the system recover from Redis loss, missed enqueues, crashed workers and
// missed webhooks: it scans PostgreSQL for work that is due (stores to reconcile, mailboxes to poll,
// webhook events not yet processed, outbox emails, unsettled refunds) and enqueues it. Enqueues use
// deterministic job ids, so running the sweep on several workers is harmless.

import { reconcileRefund } from './actions.ts';
import { config } from './config.ts';
import { db } from './db.ts';
import { enqueueJob, type JobData } from './jobs.ts';
import { ingestGmailMessage } from './inbound.ts';
import { ingestionConfiguredWhere, startWatch, syncGmailAccount } from './integrations/gmail.ts';
import { processShopifyWebhook, registerWebhooks, shopifyWebhookUrl, syncShopifyStore, WEBHOOK_RETRY_INTERVAL_MS } from './integrations/shopify.ts';
import { log } from './log.ts';
import { processEmail } from './outbox.ts';

export async function runJob(data: JobData): Promise<unknown> {
  switch (data.kind) {
    case 'shopify-sync':
      return syncShopifyStore(data.storeId, { full: data.full });
    case 'shopify-webhooks': {
      const store = await db.shopifyStore.findUnique({ where: { id: data.storeId } });
      if (!store || (store.status !== 'CONNECTED' && store.status !== 'ERROR')) return 'noop';
      return registerWebhooks(store.id);
    }
    case 'webhook': {
      const event = await db.webhookEvent.findUnique({ where: { id: data.eventId } });
      if (!event || event.provider !== 'shopify') return 'noop';
      return processShopifyWebhook(event.id);
    }
    case 'gmail-sync':
      return syncGmailAccount(data.accountId, ingestGmailMessage);
    case 'email-send':
      return processEmail(data.emailId);
    case 'refund-reconcile':
      return reconcileRefund(data.refundId);
  }
}

const lastWatchAttempt = new Map<string, number>();

export async function sweepDueWork(now = new Date()) {
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const counts = { shopify: 0, shopifyWebhooks: 0, webhooks: 0, gmail: 0, emails: 0, refunds: 0 };

  const stores = !config.features.shopify ? [] : await db.shopifyStore.findMany({
    where: {
      status: { in: ['CONNECTED', 'ERROR'] },
      OR: [{ lastSyncAt: null, syncStatus: { not: 'RUNNING' } }, { lastSyncAt: { lt: ago(config.shopify.reconcileIntervalMs) }, syncStatus: { not: 'RUNNING' } }, { syncStatus: 'RUNNING', syncStartedAt: { lt: ago(30 * 60_000) } }],
    },
    select: { id: true },
    take: 200,
  });
  for (const s of stores) counts.shopify += Number(await enqueueJob({ kind: 'shopify-sync', storeId: s.id }));

  // Webhook registration that failed (e.g. protected customer data not yet approved when the store
  // was connected) is retried hourly until it succeeds, so a fixed grant clears the error by itself.
  const unregistered = !config.features.shopify || !shopifyWebhookUrl().startsWith('https://') ? [] : await db.shopifyStore.findMany({
    where: { status: { in: ['CONNECTED', 'ERROR'] }, webhooksRegisteredAt: null, OR: [{ webhookCheckedAt: null }, { webhookCheckedAt: { lt: ago(WEBHOOK_RETRY_INTERVAL_MS) } }] },
    select: { id: true },
    take: 50,
  });
  for (const s of unregistered) counts.shopifyWebhooks += Number(await enqueueJob({ kind: 'shopify-webhooks', storeId: s.id }));

  const events = await db.webhookEvent.findMany({
    where: { provider: 'shopify', OR: [{ status: 'RECEIVED', receivedAt: { lt: ago(30_000) } }, { status: 'FAILED', attempts: { lt: 6 }, receivedAt: { gt: ago(3 * 86_400_000) } }] },
    orderBy: { receivedAt: 'asc' },
    take: 200,
    select: { id: true },
  });
  for (const e of events) counts.webhooks += Number(await enqueueJob({ kind: 'webhook', eventId: e.id }));

  // Mailboxes poll only once their ingestion scope is configured (label chosen, or all-incoming confirmed).
  const mailboxes = await db.gmailAccount.findMany({
    where: { status: { in: ['CONNECTED', 'ERROR'] }, AND: [ingestionConfiguredWhere, { OR: [{ lastSyncAt: null }, { lastSyncAt: { lt: ago(config.google.pollIntervalMs) } }] }] },
    select: { id: true, watchExpiresAt: true },
    take: 500,
  });
  for (const m of mailboxes) counts.gmail += Number(await enqueueJob({ kind: 'gmail-sync', accountId: m.id }));
  if (config.google.pubsubTopic) {
    // Watches expire after 7 days; renew daily.
    const expiring = await db.gmailAccount.findMany({
      where: { status: 'CONNECTED', AND: [ingestionConfiguredWhere, { OR: [{ watchExpiresAt: null }, { watchExpiresAt: { lt: new Date(now.getTime() + 6 * 86_400_000) } }] }] },
      select: { id: true },
      take: 100,
    });
    for (const m of expiring) {
      if (Date.now() - (lastWatchAttempt.get(m.id) ?? 0) < 3_600_000) continue;
      lastWatchAttempt.set(m.id, Date.now());
      await startWatch(m.id).catch(() => undefined);
    }
  }

  const emails = await db.emailMessage.findMany({
    where: {
      OR: [
        { status: 'QUEUED', createdAt: { lt: ago(10_000) }, OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
        { status: 'UNKNOWN', OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
        { status: 'SENDING', updatedAt: { lt: ago(2 * 60_000) } },
      ],
    },
    select: { id: true },
    take: 200,
  });
  for (const e of emails) counts.emails += Number(await enqueueJob({ kind: 'email-send', emailId: e.id }));

  const refunds = await db.refund.findMany({
    where: {
      OR: [
        { status: { in: ['PROCESSING', 'UNKNOWN'] }, OR: [{ reconciledAt: null }, { reconciledAt: { lt: ago(60_000) } }] },
        { status: 'SUBMITTING', lastAttemptAt: { lt: ago(2 * 60_000) } },
        // Re-armed by a human-requested retry whose enqueue was lost (dispatch still claims first).
        { status: 'PENDING', recoveries: { gt: 0 }, approval: { status: 'APPROVED' }, updatedAt: { lt: ago(2 * 60_000) } },
      ],
    },
    select: { id: true },
    take: 100,
  });
  for (const r of refunds) counts.refunds += Number(await enqueueJob({ kind: 'refund-reconcile', refundId: r.id }));

  await db.oAuthState.deleteMany({ where: { expiresAt: { lt: ago(86_400_000) } } });
  if (Object.values(counts).some(Boolean)) log.info('Dispatched due integration work', counts);
  return counts;
}
