// Single-instance launcher for free hosting (e.g. one free Render web service):
//   1. applies pending database migrations (non-destructive `prisma migrate deploy`), retrying
//      while the database is still starting;
//   2. starts the API and the BullMQ worker as two child processes (plain Node: the sources run
//      with Node's built-in TypeScript type stripping, no loader in memory);
//   3. forwards SIGTERM/SIGINT to both and waits for a clean shutdown;
//   4. if either process exits unexpectedly, stops the other and exits non-zero so the platform
//      restarts the whole service (never a half-running API without its worker, or vice versa).
//
//   node src/start-render.ts
//
// Env: RUN_MIGRATIONS_ON_START (default true), CHILD_MAX_OLD_SPACE_MB (default 160, per process).

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const SHUTDOWN_GRACE_MS = 25_000; // Render sends SIGKILL 30 s after SIGTERM
const MIGRATION_ATTEMPTS = 6;
const heapMb = Number(process.env.CHILD_MAX_OLD_SPACE_MB || 160);

const log = (level: 'info' | 'warn' | 'error', msg: string, data: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), level, msg, component: 'launcher', ...data }));

let stopping = false;
let current: ChildProcess | undefined; // the migration process, while it runs
const children = new Map<string, ChildProcess>();

function run(cmd: string, args: string[], extraEnv: Record<string, string> = {}) {
  return spawn(cmd, args, { stdio: 'inherit', env: { ...process.env, ...extraEnv } });
}

const exited = (child: ChildProcess) =>
  new Promise<number>((done) => {
    if (child.exitCode !== null || child.signalCode !== null) return done(child.exitCode ?? 1);
    child.once('exit', (code) => done(code ?? 1));
  });

async function migrate() {
  if (process.env.RUN_MIGRATIONS_ON_START === 'false') {
    log('info', 'Startup migrations disabled (RUN_MIGRATIONS_ON_START=false)');
    return;
  }
  const prisma = resolve('node_modules/.bin/prisma');
  if (!existsSync(prisma)) throw new Error('Prisma CLI not found; cannot apply migrations');
  for (let attempt = 1; attempt <= MIGRATION_ATTEMPTS; attempt++) {
    if (stopping) return;
    log('info', 'Applying pending database migrations', { attempt });
    // Only applies migrations that have not run yet; never resets or drops data. Prisma takes an
    // advisory lock, so an overlapping deploy cannot apply the same migration twice.
    current = run(prisma, ['migrate', 'deploy']);
    const code = await exited(current);
    current = undefined;
    if (code === 0) return;
    if (attempt === MIGRATION_ATTEMPTS) throw new Error(`Migrations failed after ${attempt} attempts (exit ${code})`);
    const wait = Math.min(2 ** attempt * 1000, 20_000);
    log('warn', 'Migration attempt failed; retrying (the database may still be starting)', { attempt, exitCode: code, waitMs: wait });
    await new Promise((r) => setTimeout(r, wait));
  }
}

function startChild(name: string, entry: string) {
  const child = run(process.execPath, [`--max-old-space-size=${heapMb}`, entry]);
  children.set(name, child);
  log('info', `Started ${name}`, { pid: child.pid });
  child.once('exit', (code, signal) => {
    children.delete(name);
    if (stopping) return;
    log('error', `${name} exited unexpectedly; stopping the service so it restarts`, { code, signal });
    void shutdown('child-exit', 1);
  });
}

async function shutdown(reason: string, exitCode: number) {
  if (stopping) return;
  stopping = true;
  log('info', 'Shutting down', { reason });
  current?.kill('SIGTERM');
  for (const child of children.values()) child.kill('SIGTERM');
  const all = Promise.all([...children.values()].map(exited));
  const timedOut = await Promise.race([all.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), SHUTDOWN_GRACE_MS).unref())]);
  if (timedOut) {
    log('warn', 'Processes did not stop in time; forcing exit', { remaining: [...children.keys()] });
    for (const child of children.values()) child.kill('SIGKILL');
  }
  process.exit(exitCode);
}

process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
process.on('SIGINT', () => void shutdown('SIGINT', 0));

try {
  await migrate();
  if (!stopping) {
    startChild('api', 'src/server.ts');
    startChild('worker', 'src/worker.ts');
  }
} catch (error) {
  log('error', 'Startup failed', { error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
}
