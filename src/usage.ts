// Persistent AI usage tracking and quota enforcement for the server-managed AI key.
// Usage is counted per UTC day, per workspace and server-wide, in PostgreSQL (survives restarts and
// is shared by every API and worker process).

import { config } from './config.ts';
import { db } from './db.ts';

export const SERVER_SCOPE = 'server';
export const dayKey = (d = new Date()) => d.toISOString().slice(0, 10);

export class QuotaExceededError extends Error {}

async function bump(scope: string, data: { aiRequests?: number; inputTokens?: number; outputTokens?: number; runs?: number }) {
  const day = dayKey();
  const inc = Object.fromEntries(Object.entries(data).filter(([, v]) => v).map(([k, v]) => [k, { increment: v }]));
  await db.usageDaily.upsert({ where: { scope_day: { scope, day } }, create: { scope, day, ...data }, update: inc });
}

/** Records one model request and its token usage for the workspace and for the server total. */
export async function recordAiUsage(orgId: string, usage: { input: number; output: number }) {
  const data = { aiRequests: 1, inputTokens: Math.max(0, Math.round(usage.input)), outputTokens: Math.max(0, Math.round(usage.output)) };
  await Promise.all([bump(orgId, data), bump(SERVER_SCOPE, data)]);
}

export async function recordRunStarted(orgId: string) {
  await Promise.all([bump(orgId, { runs: 1 }), bump(SERVER_SCOPE, { runs: 1 })]);
}

async function today(scope: string) {
  return db.usageDaily.findUnique({ where: { scope_day: { scope, day: dayKey() } } });
}

/** Throws QuotaExceededError before a model request that would exceed a workspace or server limit. */
export async function assertAiQuota(orgId: string) {
  const q = config.quotas;
  const [org, server] = await Promise.all([today(orgId), today(SERVER_SCOPE)]);
  const orgTokens = (org?.inputTokens ?? 0) + (org?.outputTokens ?? 0);
  const serverTokens = (server?.inputTokens ?? 0) + (server?.outputTokens ?? 0);
  if ((org?.aiRequests ?? 0) >= q.orgDailyRequests) throw new QuotaExceededError(`AI quota exceeded: this workspace used its ${q.orgDailyRequests} model requests for today (resets at 00:00 UTC)`);
  if (orgTokens >= q.orgDailyTokens) throw new QuotaExceededError(`AI quota exceeded: this workspace used its daily budget of ${q.orgDailyTokens.toLocaleString('en-US')} AI tokens (resets at 00:00 UTC)`);
  if ((server?.aiRequests ?? 0) >= q.serverDailyRequests || serverTokens >= q.serverDailyTokens) {
    throw new QuotaExceededError('AI temporarily unavailable: the server-wide daily AI budget is used up (resets at 00:00 UTC)');
  }
}

export async function usageSummary(orgId: string) {
  const q = config.quotas;
  const [org, server, running, queued] = await Promise.all([
    today(orgId),
    today(SERVER_SCOPE),
    db.agentRun.count({ where: { orgId, status: 'RUNNING' } }),
    db.agentRun.count({ where: { orgId, status: 'QUEUED' } }),
  ]);
  const serverTokens = (server?.inputTokens ?? 0) + (server?.outputTokens ?? 0);
  return {
    day: dayKey(),
    resetsAt: `${dayKey(new Date(Date.now() + 86_400_000))}T00:00:00.000Z`,
    workspace: {
      aiRequests: org?.aiRequests ?? 0,
      aiRequestsLimit: q.orgDailyRequests,
      tokens: (org?.inputTokens ?? 0) + (org?.outputTokens ?? 0),
      tokensLimit: q.orgDailyTokens,
      runs: org?.runs ?? 0,
      runsLimit: config.ai.sharedDailyRunLimit,
      runningNow: running,
      concurrencyLimit: q.maxConcurrentRunsPerOrg,
      queuedNow: queued,
      queueLimit: q.maxQueuedRunsPerOrg,
    },
    // Only a coarse server-wide percentage is shown to workspaces.
    serverBudgetUsedPercent: Math.min(100, Math.round(Math.max((server?.aiRequests ?? 0) / q.serverDailyRequests, serverTokens / q.serverDailyTokens) * 100)),
  };
}
