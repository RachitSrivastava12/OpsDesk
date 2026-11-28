import { describe, expect, it } from 'vitest';
import { openRouterProvider, mockDecide, type ChatMessage } from '../src/ai.ts';
import { processRun } from '../src/agent.ts';
import { db } from '../src/db.ts';
import { createFixture, createTicketRun } from './helpers.ts';

const model = 'test/free-tool-model';
const tools = [{ type: 'function' as const, function: { name: 'get_customer', description: 'Lookup', parameters: { type: 'object', properties: {} } } }];
const reply = (message: unknown) => new Response(JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion', created: 0, model, choices: [{ index: 0, finish_reason: 'tool_calls', message }] }), { status: 200, headers: { 'content-type': 'application/json' } });

describe('OpenRouter via the OpenAI SDK', () => {
  it('uses the OpenRouter endpoint and configured model for MCP tool calls', async () => {
    let called = false;
    const provider = openRouterProvider({ apiKey: 'sk-or-v1-test-key', model, maxRetries: 0, timeoutMs: 5000, fetch: (async (url, init) => {
      called = true;
      expect(String(url)).toBe('https://openrouter.ai/api/v1/chat/completions');
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ model, tool_choice: 'auto', tools });
      return reply({ role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_customer', arguments: '{}' } }] });
    }) as typeof fetch });
    expect((await provider.next([{ role: 'user', content: 'hi' }], tools, new AbortController().signal)).tool_calls?.[0]?.function.name).toBe('get_customer');
    expect(called).toBe(true);
  });

  it('reports rate limits and malformed responses without falling back', async () => {
    const rateLimited = openRouterProvider({ apiKey: 'sk-or-v1-test-key', model, maxRetries: 0, timeoutMs: 5000, fetch: (async () => new Response(JSON.stringify({ error: { message: 'Rate limit' } }), { status: 429, headers: { 'content-type': 'application/json' } })) as typeof fetch });
    await expect(rateLimited.next([], tools, new AbortController().signal)).rejects.toThrow(/429|rate limit/i);
    const malformed = openRouterProvider({ apiKey: 'sk-or-v1-test-key', model, maxRetries: 0, timeoutMs: 5000, fetch: (async () => reply({ role: 'assistant', content: null, tool_calls: [{ id: 'x', type: 'function', function: { name: 'get_order' } }] })) as typeof fetch });
    await expect(malformed.next([], tools, new AbortController().signal)).rejects.toThrow(/malformed tool calls/);
    const empty = openRouterProvider({ apiKey: 'sk-or-v1-test-key', model, maxRetries: 0, timeoutMs: 5000, fetch: (async () => reply({ role: 'assistant', content: null })) as typeof fetch });
    await expect(empty.next([], tools, new AbortController().signal)).rejects.toThrow(/no text or tool calls/);
  });

  it('runs a refund through MCP, waits for approval and resumes through the same real-provider path', async () => {
    const fx = await createFixture();
    const { run } = await createTicketRun(fx.org.id, 'alex@example.com', 'Refund', 'Please refund order NS-1002');
    let requests = 0;
    const provider = openRouterProvider({ apiKey: 'sk-or-v1-test-key', model, maxRetries: 0, timeoutMs: 5000, fetch: (async (_url, init) => {
      requests++;
      const body = JSON.parse(String(init?.body)) as { messages: ChatMessage[] };
      return reply(mockDecide(body.messages));
    }) as typeof fetch });
    expect(await processRun(run.id, { provider })).toBe('waiting_approval');
    const approval = await db.approvalRequest.findFirstOrThrow({ where: { runId: run.id } });
    expect(approval.status).toBe('PENDING');
    expect(await db.refund.count({ where: { orderId: fx.orders.delivered.id } })).toBe(0);
    await db.approvalRequest.update({ where: { id: approval.id }, data: { status: 'APPROVED', decidedById: fx.admin.id, decidedAt: new Date() } });
    await db.agentRun.update({ where: { id: run.id }, data: { status: 'QUEUED' } });
    expect(await processRun(run.id, { provider })).toBe('completed');
    expect((await db.agentRun.findUniqueOrThrow({ where: { id: run.id } })).aiProvider).toBe('openrouter');
    expect(await db.refund.count({ where: { orderId: fx.orders.delivered.id } })).toBe(1);
    expect(await db.emailMessage.count({ where: { runId: run.id } })).toBe(1);
    expect(requests).toBeGreaterThan(5);
  });
});

describe('OpenRouter configuration safety', () => {
  it('verifies OpenRouter keys against the authenticated /key endpoint, not the public model list', async () => {
    const { setCredentialVerifier, verifyCredential } = await import('../src/integrations/verify.ts');
    setCredentialVerifier(undefined);
    const realFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(String(url));
      const auth = new Headers(init?.headers).get('authorization');
      return new Response('{}', { status: auth === 'Bearer sk-or-v1-good' ? 200 : 401 });
    }) as typeof fetch;
    try {
      expect(await verifyCredential('OPENROUTER', 'sk-or-v1-good')).toEqual({ ok: true });
      expect(await verifyCredential('OPENROUTER', 'sk-or-v1-bad')).toEqual({ ok: false, error: 'OpenRouter rejected the key (401)' });
      expect(urls.every((u) => u === 'https://openrouter.ai/api/v1/key')).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('refuses to execute real AI for demo workspaces and refuses router models, without falling back to mock', async () => {
    const fx = await createFixture();
    await db.organization.update({ where: { id: fx.org.id }, data: { isDemo: true, aiProvider: 'OPENROUTER', aiModel: 'test/free-tool-model' } });
    const demo = await createTicketRun(fx.org.id, 'alex@example.com', 'x', 'hello there');
    expect(await processRun(demo.run.id)).toBe('failed');
    expect((await db.agentRun.findUniqueOrThrow({ where: { id: demo.run.id } })).lastError).toBe('Demo workspaces can only use simulated AI');
    expect(await db.toolExecution.count({ where: { runId: demo.run.id } })).toBe(0);

    const other = await createFixture();
    await db.organization.update({ where: { id: other.org.id }, data: { aiProvider: 'OPENROUTER', aiModel: 'openrouter/auto' } });
    const routed = await createTicketRun(other.org.id, 'alex@example.com', 'x', 'hello there');
    expect(await processRun(routed.run.id)).toBe('failed');
    expect((await db.agentRun.findUniqueOrThrow({ where: { id: routed.run.id } })).lastError).toMatch(/routers may select paid models/);
  });
});
