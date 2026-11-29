import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { processRun, rateLimitDelayMs } from '../src/agent.ts';
import { AiRateLimitError, setAiProvider } from '../src/ai.ts';
import { config } from '../src/config.ts';
import { db } from '../src/db.ts';
import { reconcile } from '../src/queue.ts';
import { createFixture, createTicketRun, type Fixture } from './helpers.ts';

let fx: Fixture;
beforeEach(async () => {
  fx = await createFixture();
});
afterEach(() => setAiProvider(undefined));

const limited = (retryAfterMs: number | null) => ({ name: 'openrouter', model: 'test/free', next: async () => Promise.reject(new AiRateLimitError('OpenRouter rate limit (429)', retryAfterMs)) });

describe('AI provider 429: bounded delayed retries', () => {
  it('re-queues the run for when the provider allows it, instead of failing or retrying immediately', async () => {
    setAiProvider(limited(90_000));
    const { run, ticket } = await createTicketRun(fx.org.id, 'alex@example.com', 'Where is my order', 'Where is NS-1001?');
    const before = Date.now();
    expect(await processRun(run.id, { finalAttempt: true })).toBe('rate_limited');
    const row = await db.agentRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(row).toMatchObject({ status: 'QUEUED', rateLimitRetries: 1, leaseToken: null });
    expect(row.queuedAt.getTime()).toBeGreaterThanOrEqual(before + 90_000);
    expect(row.queuedAt.getTime()).toBeLessThanOrEqual(Date.now() + 90_000 * 1.1 + 1_000);
    expect((await db.supportTicket.findUniqueOrThrow({ where: { id: ticket.id } })).status).not.toBe('NEEDS_ATTENTION');
    // The reconciler does not re-dispatch it before Retry-After has passed.
    await reconcile();
    expect(await db.auditEvent.count({ where: { runId: run.id, action: 'run.redispatched' } })).toBe(0);
  });

  it('gives up after AI_RATE_LIMIT_MAX_RETRIES and hands the ticket to a human', async () => {
    setAiProvider(limited(null));
    const { run, ticket } = await createTicketRun(fx.org.id, 'alex@example.com', 'Hi', 'Where is NS-1001?');
    await db.agentRun.update({ where: { id: run.id }, data: { rateLimitRetries: config.ai.rateLimitMaxRetries } });
    expect(await processRun(run.id, { finalAttempt: false })).toBe('failed');
    expect((await db.agentRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe('FAILED');
    expect((await db.supportTicket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe('NEEDS_ATTENTION');
  });

  it('uses Retry-After when given and bounded exponential backoff otherwise', () => {
    expect(rateLimitDelayMs(30_000, 0, () => 0)).toBe(30_000);
    expect(rateLimitDelayMs(30_000, 0, () => 1)).toBe(33_000);
    expect(rateLimitDelayMs(0, 3, () => 0)).toBe(1_000);
    expect(rateLimitDelayMs(null, 0, () => 1)).toBe(config.ai.rateLimitBaseDelayMs);
    for (let n = 0; n < 20; n++) expect(rateLimitDelayMs(null, n, () => 1)).toBeLessThanOrEqual(10 * 60_000);
  });
});
