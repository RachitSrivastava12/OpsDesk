// Launch readiness: real workspaces start empty, unavailable features are refused by the API
// (not just hidden), demo workspaces stay fully simulated, and the production build is served
// by Express with an SPA fallback.

import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { assertRuntimeConfig, config } from '../src/config.ts';
import { db } from '../src/db.ts';
import { queueReply } from '../src/outbox.ts';
import { refundExecutionMode } from '../src/workspace.ts';
import { browserClient, startServer } from './helpers.ts';

let srv: Awaited<ReturnType<typeof startServer>>;
const flags = { ...config.features };

beforeAll(async () => {
  srv = await startServer();
});
afterAll(async () => {
  await srv.close();
});
afterEach(() => {
  Object.assign(config.features, flags);
});

async function regularWorkspace() {
  const c = browserClient(srv.base);
  expect((await c.request('POST', '/api/auth/register', { body: { name: 'Owner', email: `o+${randomBytes(5).toString('hex')}@example.com`, password: 'correct horse battery staple' } })).status).toBe(201);
  const ws = await c.request('POST', '/api/workspaces', { body: { name: 'Real Store' } });
  expect(ws.status).toBe(201);
  const orgId = (await c.request('GET', '/api/auth/session')).body.activeWorkspace.id as string;
  return { c, orgId };
}

const counts = async (orgId: string) => ({
  customers: await db.customer.count({ where: { orgId } }),
  orders: await db.order.count({ where: { orgId } }),
  tickets: await db.supportTicket.count({ where: { orgId } }),
  refunds: await db.refund.count({ where: { orgId } }),
});

describe('real vs demo workspaces', () => {
  it('a regular workspace starts with zero customers, orders, tickets and refunds, and cannot add fictional data', async () => {
    const { c, orgId } = await regularWorkspace();
    expect(await counts(orgId)).toEqual({ customers: 0, orders: 0, tickets: 0, refunds: 0 });
    const metrics = await c.request('GET', '/api/metrics/overview');
    expect(metrics.status).toBe(200);
    expect(metrics.body.tickets.total).toBe(0);
    expect(metrics.body.refunds).toEqual({ totalCents: 0, count: 0 });
    expect((await c.request('GET', '/api/customers')).body.items).toEqual([]);
    expect((await c.request('GET', '/api/orders')).body.items).toEqual([]);

    const sample = await c.request('POST', '/api/workspace/sample-data');
    expect(sample.status).toBe(403);
    expect(sample.body.error).toMatch(/only available in demo workspaces/);
    // Completing onboarding requires no store.
    expect((await c.request('POST', '/api/workspace/onboarding/complete')).status).toBe(200);
    expect(await counts(orgId)).toEqual({ customers: 0, orders: 0, tickets: 0, refunds: 0 });
  });

  it('demo workspaces keep sample data, simulated AI, simulated refunds and never send real email', async () => {
    const demo = browserClient(srv.base);
    expect((await demo.request('POST', '/api/auth/demo')).status).toBe(201);
    const session = (await demo.request('GET', '/api/auth/session')).body;
    const orgId = session.activeWorkspace.id as string;
    const org = await db.organization.findUniqueOrThrow({ where: { id: orgId } });
    expect(org).toMatchObject({ isDemo: true, aiProvider: 'MOCK', paymentProvider: 'MOCK' });
    expect((await counts(orgId)).orders).toBeGreaterThan(0);
    expect((await demo.request('POST', '/api/workspace/sample-data')).status).toBe(200);

    // Even with a (forged) connected mailbox row, demo replies are only recorded, never sent.
    await db.gmailAccount.create({ data: { orgId, emailAddress: `demo-${randomBytes(4).toString('hex')}@example.com`, status: 'CONNECTED', connectedAt: new Date(), labelId: 'L' } });
    const ticket = await db.supportTicket.findFirstOrThrow({ where: { orgId } });
    const { email } = await queueReply({ ticketId: ticket.id, orgId, body: 'Hello', kind: 'OPERATOR', idempotencyKey: `demo-${randomBytes(4).toString('hex')}` });
    expect(email.status).toBe('SIMULATED');

    // No real integrations or money from a public demo session.
    expect((await demo.request('POST', '/api/integrations/gmail/connect')).status).toBe(403);
    expect((await demo.request('PATCH', '/api/workspace', { body: { aiProvider: 'OPENROUTER' } })).status).toBe(403);
    expect((await demo.request('PATCH', '/api/workspace', { body: { livePaymentsEnabled: true } })).status).toBe(403);
    const sampleOrder = await db.order.findFirstOrThrow({ where: { orgId } });
    expect(refundExecutionMode(org, sampleOrder)).toEqual({ mode: 'simulated', allowed: true });
  });
});

describe('server flags: Shopify off switch, payments off, development-store test refunds', () => {
  it('refuses Shopify connections and payment configuration at the API when both flags are off', async () => {
    config.features.shopify = false;
    config.features.payments = false;
    const { c, orgId } = await regularWorkspace();

    const connect = await c.request('POST', '/api/integrations/shopify/connect', { body: { shop: 'my-store.myshopify.com' } });
    expect(connect.status).toBe(403);
    expect(connect.body.error).toMatch(/not enabled/i);
    const callback = await fetch(`${srv.base}/api/integrations/shopify/callback?shop=my-store.myshopify.com&code=abcdefgh123&state=x&hmac=y&timestamp=${Math.floor(Date.now() / 1000)}`, { redirect: 'manual', headers: { cookie: c.cookie } });
    expect(new URLSearchParams((callback.headers.get('location') ?? '').split('?')[1]).get('error')).toMatch(/not enabled/i);

    expect((await c.request('PUT', '/api/integrations/stripe', { body: { secret: 'sk_test_abcdefghijklmnop' } })).status).toBe(403);
    expect((await c.request('PATCH', '/api/workspace', { body: { paymentProvider: 'STRIPE' } })).status).toBe(403);
    expect((await c.request('PATCH', '/api/workspace', { body: { livePaymentsEnabled: true } })).status).toBe(403);

    const status = (await c.request('GET', '/api/integrations/status')).body;
    expect(status.shopify.comingSoon).toBe(true);
    expect(status.payments).toMatchObject({ comingSoon: true, shopifyTestRefunds: false });
    expect((await c.request('GET', '/api/workspace')).body.server.features).toEqual({ shopify: false, payments: false });
    // Gmail stays available.
    expect((await c.request('POST', '/api/integrations/gmail/connect')).status).toBe(200);

    const org = await db.organization.findUniqueOrThrow({ where: { id: orgId } });
    expect(refundExecutionMode(org, { source: 'SHOPIFY', test: true } as never)).toMatchObject({ allowed: false, reason: expect.stringMatching(/Shopify integration is disabled/) });
    expect(refundExecutionMode({ ...org, paymentProvider: 'STRIPE' }, { source: 'SAMPLE', test: false } as never)).toMatchObject({ allowed: false });
  });

  it('with Shopify on and payments off: connects, refunds only Shopify test orders, never real money', async () => {
    config.features.shopify = true;
    config.features.payments = false;
    const { c, orgId } = await regularWorkspace();
    const status = (await c.request('GET', '/api/integrations/status')).body;
    expect(status.shopify.comingSoon).toBe(false);
    expect(status.payments).toMatchObject({ comingSoon: true, shopifyTestRefunds: true, livePaymentsServerAllowed: false });
    expect((await c.request('POST', '/api/integrations/shopify/connect', { body: { shop: 'dev-store.myshopify.com' } })).status).toBe(200);
    // Real-money refunds and Stripe stay refused.
    expect((await c.request('PATCH', '/api/workspace', { body: { livePaymentsEnabled: true } })).status).toBe(403);
    expect((await c.request('PUT', '/api/integrations/stripe', { body: { secret: 'sk_test_abcdefghijklmnop' } })).status).toBe(403);

    const org = await db.organization.findUniqueOrThrow({ where: { id: orgId } });
    expect(refundExecutionMode(org, { source: 'SHOPIFY', test: true } as never)).toEqual({ mode: 'shopify_test', allowed: true });
    expect(refundExecutionMode({ ...org, livePaymentsEnabled: true }, { source: 'SHOPIFY', test: false } as never)).toMatchObject({ mode: 'shopify_live', allowed: false, reason: expect.stringMatching(/Real-money refunds are disabled/) });
    expect(refundExecutionMode({ ...org, paymentProvider: 'STRIPE' }, { source: 'SAMPLE', test: false } as never)).toMatchObject({ allowed: false });
    // Demo workspaces never execute Shopify refunds.
    expect(refundExecutionMode({ ...org, isDemo: true }, { source: 'SHOPIFY', test: true } as never)).toMatchObject({ allowed: false });
  });

  it('enables Shopify by default exactly when the app credentials are configured', () => {
    const probe = (env: Record<string, string>) =>
      execFileSync(process.execPath, ['--input-type=module', '-e', "const { config } = await import('./src/config.ts'); process.stdout.write(String(config.features.shopify));"], {
        env: { ...process.env, FEATURE_SHOPIFY: '', SHOPIFY_API_KEY: '', SHOPIFY_API_SECRET: '', ...env },
        encoding: 'utf8',
      });
    expect(probe({})).toBe('false');
    expect(probe({ SHOPIFY_API_KEY: 'key', SHOPIFY_API_SECRET: 'secret' })).toBe('true');
    expect(probe({ SHOPIFY_API_KEY: 'key', SHOPIFY_API_SECRET: 'secret', FEATURE_SHOPIFY: 'false' })).toBe('false');
  });

  it('refuses to start with live payments allowed while payments are coming soon', () => {
    const prev = config.payments.allowLivePayments;
    try {
      config.features.payments = false;
      config.payments.allowLivePayments = true;
      expect(() => assertRuntimeConfig()).toThrow(/ALLOW_LIVE_PAYMENTS requires FEATURE_PAYMENTS/);
    } finally {
      config.payments.allowLivePayments = prev;
    }
  });
});

describe.skipIf(!existsSync('frontend/dist/index.html'))('production frontend serving', () => {
  it('serves the built app, falls back to index.html for client routes, and keeps API 404s as JSON', async () => {
    const root = await fetch(`${srv.base}/`);
    expect(root.status).toBe(200);
    expect(root.headers.get('content-type')).toMatch(/text\/html/);
    const html = await root.text();
    expect(html).toContain('<div id="root"');

    const deep = await fetch(`${srv.base}/app/inbox/some-ticket`);
    expect(deep.status).toBe(200);
    expect(deep.headers.get('cache-control')).toBe('no-cache');
    expect(await deep.text()).toBe(html);

    const asset = /\/assets\/[^"]+\.js/.exec(html)![0];
    const js = await fetch(srv.base + asset);
    expect(js.status).toBe(200);
    expect(js.headers.get('cache-control')).toMatch(/immutable/);
    expect((await fetch(`${srv.base}/assets/missing.js`)).status).toBe(404);

    // /api/* never falls back to the HTML app.
    const api = await fetch(`${srv.base}/api/does-not-exist`);
    expect([401, 404]).toContain(api.status);
    expect(api.headers.get('content-type')).toMatch(/application\/json/);
    // Protected API routes still require authentication.
    expect((await fetch(`${srv.base}/api/tickets`)).status).toBe(401);
    expect((await fetch(`${srv.base}/health`)).status).toBe(200);
  });
});
