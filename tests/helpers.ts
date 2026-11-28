import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { AiProvider, AssistantMessage, ChatMessage } from '../src/ai.ts';
import { sha256 } from '../src/audit.ts';
import { config } from '../src/config.ts';
import { db } from '../src/db.ts';
import type { IdentityStatus, OrderStatus } from '../src/generated/prisma/enums.ts';

const day = 86_400_000;
const ago = (d: number) => new Date(Date.now() - d * day);

/** An isolated tenant with customers, orders and API users. Unique per call. */
export async function createFixture() {
  const suffix = randomBytes(4).toString('hex');
  const org = await db.organization.create({ data: { slug: `test-${suffix}`, name: `Test Org ${suffix}` } });
  const alex = await db.customer.create({ data: { orgId: org.id, email: 'alex@example.com', name: 'Alex Morgan' } });
  const priya = await db.customer.create({ data: { orgId: org.id, email: 'priya@example.com', name: 'Priya Shah' } });
  const order = (number: string, customerId: string, status: OrderStatus, totalCents: number, placedDaysAgo: number, deliveredDaysAgo?: number) =>
    db.order.create({
      data: {
        orgId: org.id,
        customerId,
        number,
        status,
        totalCents,
        items: [{ sku: 'SKU', name: 'Item', qty: 1 }],
        placedAt: ago(placedDaysAgo),
        deliveredAt: deliveredDaysAgo === undefined ? null : ago(deliveredDaysAgo),
      },
    });
  const orders = {
    paid: await order('NS-1001', alex.id, 'PAID', 8900, 2),
    delivered: await order('NS-1002', alex.id, 'DELIVERED', 14950, 14, 9),
    old: await order('NS-1003', priya.id, 'DELIVERED', 6400, 60, 55),
    shipped: await order('NS-1004', priya.id, 'SHIPPED', 12000, 4),
    priyaRecent: await order('NS-1008', priya.id, 'DELIVERED', 5000, 5, 3),
  };
  const adminToken = `admin_${randomBytes(16).toString('hex')}`;
  const viewerToken = `viewer_${randomBytes(16).toString('hex')}`;
  const admin = await db.user.create({ data: { orgId: org.id, email: 'admin@test.example', name: 'Admin', role: 'ADMIN', apiTokenHash: sha256(adminToken) } });
  const viewer = await db.user.create({ data: { orgId: org.id, email: 'viewer@test.example', name: 'Viewer', role: 'VIEWER', apiTokenHash: sha256(viewerToken) } });
  return { org, customers: { alex, priya }, orders, admin, viewer, adminToken, viewerToken };
}

export type Fixture = Awaited<ReturnType<typeof createFixture>>;

/** Create a ticket and a QUEUED run directly (without the API or queue). */
export async function createTicketRun(orgId: string, email: string, subject: string, body: string, maxSteps = config.ai.maxSteps, identity: IdentityStatus = 'OPERATOR_VERIFIED') {
  const customer = await db.customer.findUnique({ where: { orgId_email: { orgId, email } } });
  const ticket = await db.supportTicket.create({ data: { orgId, customerId: customer?.id ?? null, customerEmail: email, subject, body, identity } });
  const run = await db.agentRun.create({ data: { orgId, ticketId: ticket.id, aiProvider: 'mock', model: 'mock-deterministic-v1', maxSteps } });
  return { ticket, run };
}

/** A provider that replays a fixed script of tool calls (simulating an arbitrary / malicious LLM). */
export function scriptedProvider(script: { name: string; args: Record<string, unknown> }[][], final = 'done'): AiProvider & { calls: number } {
  const p = {
    name: 'scripted',
    model: 'scripted-test',
    calls: 0,
    async next(): Promise<AssistantMessage> {
      const turn = script[p.calls++];
      if (!turn) return { role: 'assistant', content: final };
      return {
        role: 'assistant',
        content: null,
        tool_calls: turn.map((c, i) => ({ id: `s_${p.calls}_${i}`, type: 'function' as const, function: { name: c.name, arguments: JSON.stringify(c.args) } })),
      };
    },
  };
  return p;
}

export function lastToolResults(messages: ChatMessage[]) {
  return messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(String(m.content)) as Record<string, unknown>);
}

export async function startServer() {
  const { createApp } = await import('../src/server.ts');
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = async (method: string, path: string, opts: { token?: string; body?: unknown; raw?: string } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
      body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
    });
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as any) : null };
  };
  return { base, request, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** A browser-like client: keeps the session cookie and sends the CSRF token on writes. */
export function browserClient(base: string, origin = base) {
  let cookie = '';
  let csrf = '';
  const client = {
    get cookie() {
      return cookie;
    },
    setCookie(value: string) {
      cookie = value;
    },
    async request(method: string, path: string, opts: { body?: unknown; csrf?: boolean; origin?: string } = {}) {
      const headers: Record<string, string> = { 'content-type': 'application/json', origin: opts.origin ?? origin };
      if (cookie) headers.cookie = cookie;
      if (csrf && opts.csrf !== false && method !== 'GET') headers['x-csrf-token'] = csrf;
      const res = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) {
        const value = setCookie.split(';')[0]!;
        cookie = value.endsWith('=') ? '' : value;
      }
      const text = await res.text();
      const body = text ? (JSON.parse(text) as any) : null;
      if (body?.csrfToken) csrf = body.csrfToken;
      return { status: res.status, body, headers: res.headers };
    },
  };
  return client;
}

export async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 15_000, intervalMs = 50): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > until) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
