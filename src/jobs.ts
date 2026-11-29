// Background jobs for integrations (separate BullMQ queue from agent runs).
//
// As with agent runs, PostgreSQL is the source of truth and the queue is only delivery: every job
// refers to a durable row (store, mailbox, webhook event, outbox email, refund) and the worker's
// periodic tick re-enqueues anything that is due but not in the queue. Deterministic job ids collapse
// duplicate enqueues.

import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { config } from './config.ts';
import { errorMessage, log } from './log.ts';
import { createRedis } from './queue.ts';

export const JOBS_QUEUE = 'integration-jobs';

export type JobData =
  | { kind: 'shopify-sync'; storeId: string; full?: boolean }
  | { kind: 'shopify-webhooks'; storeId: string }
  | { kind: 'webhook'; eventId: string }
  | { kind: 'gmail-sync'; accountId: string }
  | { kind: 'email-send'; emailId: string }
  | { kind: 'refund-reconcile'; refundId: string };

let queue: Queue | undefined;
let redis: Redis | undefined;

export function getJobsQueue() {
  if (!queue) {
    redis = createRedis();
    redis.on('error', (error) => log.warn('Jobs Redis error', { error: errorMessage(error) }));
    queue = new Queue(JOBS_QUEUE, { connection: redis, prefix: config.queuePrefix });
  }
  return queue;
}

export async function closeJobsQueue() {
  await queue?.close();
  await redis?.quit().catch(() => undefined);
  queue = undefined;
  redis = undefined;
}

const jobId = (d: JobData) => {
  switch (d.kind) {
    case 'shopify-sync':
      return `shopify-sync:${d.storeId}`;
    case 'shopify-webhooks':
      return `shopify-webhooks:${d.storeId}`;
    case 'webhook':
      return `webhook:${d.eventId}`;
    case 'gmail-sync':
      return `gmail-sync:${d.accountId}`;
    case 'email-send':
      return `email-send:${d.emailId}`;
    case 'refund-reconcile':
      return `refund-reconcile:${d.refundId}`;
  }
};

let override: ((d: JobData) => Promise<void>) | undefined;
/** Test hook: capture or run jobs inline instead of using Redis. */
export function setJobDispatcher(fn: ((d: JobData) => Promise<void>) | undefined) {
  override = fn;
}

/** Best-effort enqueue. Never throws: the worker's periodic tick re-dispatches due work. */
export async function enqueueJob(data: JobData, opts: { delayMs?: number } = {}): Promise<boolean> {
  if (override) {
    await override(data);
    return true;
  }
  try {
    const q = getJobsQueue();
    const id = jobId(data).replace(/:/g, '_'); // BullMQ custom ids must not contain ':'
    const existing = await q.getJob(id);
    if (existing) {
      const state = await existing.getState();
      if (state === 'waiting' || state === 'delayed' || state === 'prioritized' || state === 'active') return true;
      await existing.remove().catch(() => undefined);
    }
    await q.add(data.kind, data, {
      jobId: id,
      delay: opts.delayMs,
      attempts: 4,
      backoff: { type: 'exponential', delay: 2_000, jitter: 0.5 },
      removeOnComplete: true,
      removeOnFail: { count: 500 },
    });
    return true;
  } catch (error) {
    log.warn('Job enqueue failed; periodic tick will retry', { kind: data.kind, error: errorMessage(error) });
    return false;
  }
}
