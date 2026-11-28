// BullMQ queue + reconciliation.
//
// PostgreSQL is the source of truth: a run that should be processed has status QUEUED.
// Redis/BullMQ is only the delivery mechanism. Dispatch happens after the DB commit; if it
// fails (Redis down, process crash between commit and enqueue), the reconciler finds QUEUED
// runs that are not in the queue and dispatches them again. It also reclaims RUNNING runs
// whose lease expired because their worker crashed. Job ids equal run ids, so duplicate
// dispatches collapse into one job.

import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { audit } from './audit.ts';
import { config } from './config.ts';
import { db } from './db.ts';
import { errorMessage, log } from './log.ts';

export const QUEUE_NAME = 'agent-runs';

export function createRedis() {
  return new Redis(config.redisUrl, { maxRetriesPerRequest: null, lazyConnect: false });
}

let queue: Queue | undefined;
let queueRedis: Redis | undefined;

export function getQueue() {
  if (!queue) {
    queueRedis = createRedis();
    queueRedis.on('error', (error) => log.warn('Redis connection error', { error: errorMessage(error) }));
    queue = new Queue(QUEUE_NAME, { connection: queueRedis, prefix: config.queuePrefix });
  }
  return queue;
}

export async function pingRedis() {
  getQueue();
  return (await withTimeout(queueRedis!.ping(), 2_000)) === 'PONG';
}

export async function closeQueue() {
  await queue?.close();
  await queueRedis?.quit().catch(() => undefined);
  queue = undefined;
  queueRedis = undefined;
}

export async function enqueueRun(runId: string) {
  await getQueue().add(
    'process-run',
    { runId },
    {
      jobId: runId,
      attempts: config.worker.attempts,
      backoff: { type: 'exponential', delay: config.worker.backoffMs },
      removeOnComplete: true,
      removeOnFail: true,
    },
  );
}

/** Best-effort dispatch after a DB commit. Never throws: the reconciler covers failures. */
export async function dispatchRun(orgId: string, runId: string): Promise<boolean> {
  try {
    await withTimeout(enqueueRun(runId), 3_000);
    return true;
  } catch (error) {
    log.warn('Dispatch failed; reconciler will retry', { runId, error: errorMessage(error) });
    await audit({ orgId, runId, actorType: 'SYSTEM', action: 'dispatch.failed', data: { error: errorMessage(error) } }).catch(() => undefined);
    return false;
  }
}

export async function reconcile(now = new Date()) {
  if (!config.agentEnabled) return { recovered: 0, redispatched: 0 };
  let recovered = 0;
  let redispatched = 0;

  // 1. Worker crash recovery: RUNNING runs whose lease expired go back to QUEUED.
  const stale = await db.agentRun.findMany({ where: { status: 'RUNNING', leaseExpiresAt: { lt: now } }, take: 100 });
  for (const run of stale) {
    const res = await db.agentRun.updateMany({
      where: { id: run.id, status: 'RUNNING', leaseToken: run.leaseToken },
      data: { status: 'QUEUED', queuedAt: now, leaseToken: null, leaseExpiresAt: null, lastError: 'Recovered after worker lease expired' },
    });
    if (res.count) {
      recovered++;
      await audit({ orgId: run.orgId, runId: run.id, ticketId: run.ticketId, actorType: 'SYSTEM', action: 'run.recovered', data: { previousAttempts: run.attempts } });
    }
  }

  // 2. Lost dispatch recovery: QUEUED runs (of non-paused orgs) that have no live job.
  const cutoff = new Date(now.getTime() - config.worker.dispatchGraceMs);
  const queued = await db.agentRun.findMany({
    where: { status: 'QUEUED', queuedAt: { lte: cutoff }, org: { agentPaused: false } },
    orderBy: { queuedAt: 'asc' },
    take: 100,
  });
  for (const run of queued) {
    const job = await getQueue().getJob(run.id);
    if (job) {
      const state = await job.getState();
      if (state === 'waiting' || state === 'delayed' || state === 'active' || state === 'prioritized' || state === 'waiting-children') continue;
      await job.remove().catch(() => undefined);
    }
    await enqueueRun(run.id);
    redispatched++;
    await audit({ orgId: run.orgId, runId: run.id, ticketId: run.ticketId, actorType: 'SYSTEM', action: 'run.redispatched' });
  }
  if (recovered || redispatched) log.info('Reconciled runs', { recovered, redispatched });
  return { recovered, redispatched };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Timed out after ${ms} ms`)), ms);
    promise.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}
