import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it } from 'vitest';
import { openAiProvider } from '../src/ai.ts';
import { db } from '../src/db.ts';
import { stripePayments } from '../src/integrations/payments.ts';
import { connectMcp } from '../src/mcp.ts';
import { createFixture, createTicketRun } from './helpers.ts';
import { testEnv } from './test-env.ts';

const TOOL_NAMES = ['record_intent', 'get_customer', 'get_order', 'check_refund_eligibility', 'request_refund', 'cancel_order', 'get_store_policy', 'send_customer_reply', 'escalate_to_human'];

describe('MCP server (official SDK)', () => {
  it('lists business tools with JSON schemas and executes calls through the boundary', async () => {
    const fx = await createFixture();
    const { run } = await createTicketRun(fx.org.id, 'alex@example.com', 'x', 'hello');
    await db.agentRun.update({ where: { id: run.id }, data: { status: 'RUNNING' } });
    const mcp = await connectMcp({ orgId: fx.org.id, runId: run.id });
    try {
      const tools = await mcp.listTools();
      expect(tools.map((t) => t.name)).toEqual(TOOL_NAMES);
      expect(tools.find((t) => t.name === 'request_refund')!.inputSchema).toMatchObject({ required: ['orderNumber', 'reason'], additionalProperties: false });
      expect(await mcp.callTool('get_customer', {}, 'tc_1')).toEqual({ isError: false, data: { found: true, name: 'Alex Morgan', email: 'alex@example.com', orderCount: 2 } });
      const denied = await mcp.callTool('get_customer', { email: 'priya@example.com' });
      expect(denied.isError).toBe(true);
      expect(denied.data.error).toMatch(/unexpected field "email"/);
      const exec = await db.toolExecution.findFirstOrThrow({ where: { runId: run.id, toolCallId: 'tc_1' } });
      expect(exec).toMatchObject({ name: 'get_customer', status: 'SUCCEEDED' });
    } finally {
      await mcp.close();
    }
  });

  it('runs as a standalone stdio MCP server bound to a run', async () => {
    const fx = await createFixture();
    const { run } = await createTicketRun(fx.org.id, 'alex@example.com', 'x', 'hello');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/mcp-stdio.ts'],
      env: { ...(process.env as Record<string, string>), ...testEnv, MCP_ORG_ID: fx.org.id, MCP_RUN_ID: run.id },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(transport);
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(TOOL_NAMES);
      // The run is QUEUED, not RUNNING: the boundary refuses, even over stdio.
      const res = await client.callTool({ name: 'request_refund', arguments: { orderNumber: 'NS-1002', reason: 'x' } });
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res.content)).toMatch(/only be used by an active run/);
      expect(await db.approvalRequest.count({ where: { runId: run.id } })).toBe(0);
    } finally {
      await client.close();
    }
  }, 30_000);
});

describe('OpenAI provider (real SDK, mocked HTTP - no paid calls)', () => {
  it('sends the configured model, tools and messages, and parses tool calls', async () => {
    let captured: { url: string; body: Record<string, unknown> } | undefined;
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      captured = { url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> };
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 0,
          model: 'gpt-test',
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_customer', arguments: '{}' } }] },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    const provider = openAiProvider({ apiKey: 'sk-test-not-real', model: 'gpt-test', maxRetries: 0, timeoutMs: 5000, fetch: fakeFetch });
    const tools = [{ type: 'function' as const, function: { name: 'get_customer', description: 'd', parameters: { type: 'object', properties: {} } } }];
    const reply = await provider.next([{ role: 'user', content: 'hi' }], tools, new AbortController().signal);
    expect(reply).toEqual({ role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_customer', arguments: '{}' } }], usage: expect.objectContaining({ input: expect.any(Number) }) });
    expect(captured!.url).toMatch(/\/chat\/completions$/);
    expect(captured!.body).toMatchObject({ model: 'gpt-test', tool_choice: 'auto', parallel_tool_calls: false, tools, messages: [{ role: 'user', content: 'hi' }] });
  });
});

describe('Stripe provider (test mode only, mocked API)', () => {
  it('refuses live keys before making any request', () => {
    expect(() => stripePayments('sk_live_abc')).toThrow(/test-mode/);
    expect(() => stripePayments('rk_test_abc')).toThrow(/test-mode/);
  });

  it('passes the idempotency key and requires a PaymentIntent', async () => {
    const calls: unknown[] = [];
    const fake = { create: async (params: unknown, options: unknown) => (calls.push([params, options]), { id: 're_123', status: 'succeeded' }) };
    const stripe = stripePayments('sk_test_abc', fake as never);
    await expect(stripe.refund({ amountCents: 100, currency: 'usd', paymentIntentId: null, idempotencyKey: 'k' })).rejects.toThrow(/PaymentIntent/);
    expect(await stripe.refund({ refundId: 'r1', amountCents: 1495, currency: 'usd', paymentIntentId: 'pi_1', idempotencyKey: 'opsdesk_refund_a1' })).toMatchObject({ providerRefundId: 're_123', status: 'succeeded', providerStatus: 'succeeded' });
    expect(calls).toEqual([[{ payment_intent: 'pi_1', amount: 1495, metadata: { source: 'opsdesk', opsdesk_refund_id: 'r1' } }, { idempotencyKey: 'opsdesk_refund_a1' }]]);
  });
});
