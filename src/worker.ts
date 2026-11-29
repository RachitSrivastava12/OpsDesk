import { DelayedError, Worker } from 'bullmq';
import { runJob, sweepDueWork } from './integration-worker.ts';
import { closeJobsQueue, JOBS_QUEUE, type JobData } from './jobs.ts';
import { pathToFileURL } from 'node:url';
import { processRun, type ProcessOptions } from './agent.ts';
import { assertRuntimeConfig, config, describeConfig } from './config.ts';
import { db } from './db.ts';
import { errorMessage, log } from './log.ts';
import { closeQueue, createRedis, QUEUE_NAME, reconcile } from './queue.ts';

export function startWorker(opts: { processOptions?: Omit<ProcessOptions, 'finalAttempt'>; reconcileIntervalMs?: number } = {}) {
  const connection = createRedis();
  connection.on('error', (error) => log.warn('Worker Redis error', { error: errorMessage(error) }));
  const worker = new Worker(
    QUEUE_NAME,
    async (job, token) => {
      const attempts = job.opts.attempts ?? 1;
      const finalAttempt = job.attemptsMade + 1 >= attempts;
      const outcome = await processRun(String(job.data.runId), { ...opts.processOptions, finalAttempt });
      if (outcome === 'deferred') {
        // Workspace is at its concurrent-run limit: retry shortly without consuming an attempt.
        await job.moveToDelayed(Date.now() + 2_000 + Math.floor(Math.random() * 3_000), token);
        throw new DelayedError();
      }
      if (outcome === 'rate_limited') {
        // The AI provider asked us to slow down: wait until the run's queuedAt (Retry-After or backoff,
        // persisted by the agent) without consuming an attempt. The retry count is bounded on the run.
        const run = await db.agentRun.findUnique({ where: { id: String(job.data.runId) }, select: { queuedAt: true, status: true } });
        if (run?.status === 'QUEUED') {
          await job.moveToDelayed(Math.max(run.queuedAt.getTime(), Date.now() + 1_000), token);
          throw new DelayedError();
        }
      }
      return outcome;
    },
    { connection, prefix: config.queuePrefix, concurrency: config.worker.concurrency },
  );
  const jobsWorker = new Worker<JobData>(
    JOBS_QUEUE,
    async (job) => {
      const started = Date.now();
      const result = await runJob(job.data);
      log.info('Integration job done', { jobId: job.id, kind: job.data.kind, ms: Date.now() - started });
      return result;
    },
    { connection, prefix: config.queuePrefix, concurrency: config.worker.integrationConcurrency },
  );
  jobsWorker.on('failed', (job, error) => log.warn('Integration job failed', { jobId: job?.id, kind: job?.data?.kind, attemptsMade: job?.attemptsMade, error: errorMessage(error) }));
  jobsWorker.on('error', (error) => log.error('Integration worker error', { error: errorMessage(error) }));
  worker.on('failed', (job, error) => log.warn('Job attempt failed', { runId: job?.data?.runId, attemptsMade: job?.attemptsMade, error: errorMessage(error) }));
  worker.on('error', (error) => log.error('Worker error', { error: errorMessage(error) }));

  let reconciling = false;
  const tick = async () => {
    if (reconciling) return;
    reconciling = true;
    try {
      await reconcile();
    } catch (error) {
      log.warn('Reconcile failed', { error: errorMessage(error) });
    }
    try {
      await sweepDueWork();
    } catch (error) {
      log.warn('Integration sweep failed', { error: errorMessage(error) });
    } finally {
      reconciling = false;
    }
  };
  const timer = setInterval(tick, opts.reconcileIntervalMs ?? config.worker.reconcileIntervalMs);
  void tick();

  return {
    worker,
    jobsWorker,
    /** Graceful: stop taking new jobs, let active jobs finish, then close connections. */
    async close() {
      clearInterval(timer);
      await Promise.all([worker.close(), jobsWorker.close()]);
      await closeJobsQueue();
      await connection.quit().catch(() => undefined);
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  assertRuntimeConfig();
  log.info('OpsDesk worker starting', describeConfig());
  const handle = startWorker();
  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info('Worker shutting down', { signal });
    const force = setTimeout(() => process.exit(1), 30_000);
    await handle.close();
    await closeQueue();
    await db.$disconnect();
    clearTimeout(force);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}
