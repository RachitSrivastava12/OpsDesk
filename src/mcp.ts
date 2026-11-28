// MCP integration using the official TypeScript SDK.
// The server exposes OpsDesk business tools; the agent talks to it through an MCP client.
// Each server instance is bound to one (organization, run) context chosen by trusted code,
// so a tool call can never select its own tenant or run.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { executeTool, toolDefinitions } from './tools.ts';

export interface McpRunContext {
  orgId: string;
  runId: string;
}

export function createMcpServer(ctx: McpRunContext) {
  const server = new Server({ name: 'opsdesk-business-tools', version: '0.1.0' }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolDefinitions.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown> & { type: 'object' } })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const meta = request.params._meta as { toolCallId?: unknown } | undefined;
    const toolCallId = typeof meta?.toolCallId === 'string' ? meta.toolCallId.slice(0, 100) : undefined;
    const outcome = await executeTool({ ...ctx, toolCallId }, request.params.name, request.params.arguments ?? {});
    if (outcome.ok) return { content: [{ type: 'text' as const, text: JSON.stringify(outcome.result) }], structuredContent: outcome.result };
    return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ error: outcome.error, status: outcome.status }) }] };
  });

  return server;
}

export interface McpToolResult {
  isError: boolean;
  data: Record<string, unknown>;
}

/** Connect an MCP client to an in-process MCP server over the SDK's linked transport pair. */
export async function connectMcp(ctx: McpRunContext) {
  const server = createMcpServer(ctx);
  const client = new Client({ name: 'opsdesk-agent', version: '0.1.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    async listTools() {
      return (await client.listTools()).tools;
    },
    async callTool(name: string, args: Record<string, unknown>, toolCallId?: string): Promise<McpToolResult> {
      const res = await client.callTool({ name, arguments: args, _meta: toolCallId ? { toolCallId } : undefined });
      const first = (res.content as { type: string; text?: string }[] | undefined)?.[0];
      let data: Record<string, unknown> = {};
      try {
        data = first?.text ? (JSON.parse(first.text) as Record<string, unknown>) : {};
      } catch {
        data = { text: first?.text };
      }
      return { isError: Boolean(res.isError), data };
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}

export type McpConnection = Awaited<ReturnType<typeof connectMcp>>;
