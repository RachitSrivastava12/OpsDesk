// Standalone MCP server over stdio, for use with MCP Inspector or other MCP clients.
// It is bound to one existing run (MCP_ORG_ID + MCP_RUN_ID). The same execution boundary
// applies: tools only work while that run is RUNNING, and sensitive tools only create
// approval requests.
//
//   MCP_ORG_ID=... MCP_RUN_ID=... npm run mcp

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { db } from './db.ts';
import { createMcpServer } from './mcp.ts';

const orgId = process.env.MCP_ORG_ID;
const runId = process.env.MCP_RUN_ID;
if (!orgId || !runId) {
  process.stderr.write('MCP_ORG_ID and MCP_RUN_ID are required\n');
  process.exit(1);
}
const run = await db.agentRun.findFirst({ where: { id: runId, orgId }, select: { id: true } });
if (!run) {
  process.stderr.write('Run not found for organization\n');
  process.exit(1);
}

const server = createMcpServer({ orgId, runId });
await server.connect(new StdioServerTransport());

const shutdown = async () => {
  await server.close();
  await db.$disconnect();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.stdin.on('close', shutdown);
