import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { executeApproval, reconcileRefund } from '../src/actions.ts';
import { digestOf } from '../src/audit.ts';
import { db } from '../src/db.ts';
import { setProviderFetch } from '../src/integrations/http.ts';
import {
  accessToken,
  normalizeShopDomain,
  processShopifyWebhook,
  syncShopifyStore,
  tokenData,
  upsertShopifyOrder,
  verifyQueryHmac,
  verifyWebhookHmac,
} from '../src/integrations/shopify.ts';
import { setJobDispatcher, type JobData } from '../src/jobs.ts';
import { executeTool } from '../src/tools.ts';
import { composeFetch, FakeShopify, shopifyOrder, signShopifyQuery, signWebhook } from './fakes.ts';
import { browserClient, createFixture, createTicketRun, startServer, type Fixture } from './helpers.ts';

const SECRET = 'test-shopify-client-secret';
let srv: Awaited<ReturnType<typeof startServer>>;
let fake: FakeShopify;
let fx: Fixture;
let jobs: JobData[];

beforeAll(async () => {
  srv = await startServer();
});
afterAll(async () => {
  await srv.close();
});
beforeEach(async () => {
  fake = new FakeShopify(`store-${randomBytes(4).toString('hex')}.myshopify.com`);
  setProviderFetch(composeFetch(fake.handler));
  jobs = [];
  setJobDispatcher(async (d) => void jobs.push(d));
  fx = await createFixture();
});
afterEach(() => {
  setProviderFetch(undefined);
  setJobDispatcher(undefined);
});

async function connectStore(orgId: string, f = fake) {
  const store = await db.shopifyStore.create({ data: { orgId, shopDomain: f.shop, status: 'CONNECTED' } });
  return db.shopifyStore.update({
    where: { id: store.id },
    data: { ...tokenData(store, { access_token: f.issue(), scope: f.grantedScopes, expires_in: 3600, refresh_token: 'shprt_fakeinitialyyyyyyyy' }), activeShopDomain: f.shop, connectedAt: new Date() },
  });
}

async function adminSession() {
  const c = browserClient(srv.base);
  await c.request('POST', '/api/auth/register', { body: { name: 'Owner', email: `owner+${randomBytes(4).toString('hex')}@example.com`, password: 'correct horse battery staple' } });
  await c.request('POST', '/api/workspaces', { body: { name: 'Real Store Co' } });
  return c;
}

const errorOf = (location: string | null) => new URLSearchParams((location ?? '').split('?')[1] ?? '').get('error') ?? '';
const rawGet = (path: string, cookie: string) => fetch(srv.base + path, { redirect: 'manual', headers: { cookie } });

describe('shop domain validation (SSRF prevention) and HMAC', () => {
  it('accepts only *.myshopify.com hostnames', () => {
    expect(normalizeShopDomain('My-Store')).toBe('my-store.myshopify.com');
    expect(normalizeShopDomain('https://my-store.myshopify.com/')).toBe('my-store.myshopify.com');
    for (const bad of ['evil.com', 'my-store.myshopify.com.evil.com', '127.0.0.1', 'local host', 'a@evil.com', 'my-store.myshopify.com:8080', 'my-store.myshopify.com/admin', '-x.myshopify.com', '169.254.169.254', '', 'x'.repeat(300)]) {
      expect(normalizeShopDomain(bad), bad).toBeNull();
    }
  });

  it('verifies OAuth query and webhook signatures', () => {
    const q = signShopifyQuery({ code: 'c', shop: 'a.myshopify.com', state: 's', timestamp: '1' }, SECRET);
    expect(verifyQueryHmac(q, SECRET)).toBe(true);
    expect(verifyQueryHmac({ ...q, shop: 'b.myshopify.com' }, SECRET)).toBe(false);
    expect(verifyQueryHmac({ ...q, hmac: 'zz' }, SECRET)).toBe(false);
    const body = Buffer.from('{"id":1}');
    expect(verifyWebhookHmac(body, signWebhook('{"id":1}', SECRET), SECRET)).toBe(true);
    expect(verifyWebhookHmac(Buffer.from('{"id":2}'), signWebhook('{"id":1}', SECRET), SECRET)).toBe(false);
    expect(verifyWebhookHmac(body, undefined, SECRET)).toBe(false);
  });
});

describe('Shopify OAuth connection', () => {
  async function start(c: ReturnType<typeof browserClient>) {
    const r = await c.request('POST', '/api/integrations/shopify/connect', { body: { shop: fake.shop } });
    expect(r.status).toBe(200);
    const url = new URL(r.body.authorizeUrl);
    expect(url.host).toBe(fake.shop);
    expect(url.searchParams.get('scope')).toBe('read_orders,write_orders,read_customers');
    expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:4999/api/integrations/shopify/callback');
    return url.searchParams.get('state')!;
  }
  const callback = (state: string, overrides: Record<string, string> = {}) =>
    '/api/integrations/shopify/callback?' + new URLSearchParams(signShopifyQuery({ code: 'good-code', shop: fake.shop, state, timestamp: String(Math.floor(Date.now() / 1000)), ...overrides }, SECRET));

  it('connects with a valid, signed, session-bound callback and stores only encrypted tokens', async () => {
    const c = await adminSession();
    const state = await start(c);
    const res = await rawGet(callback(state), c.cookie);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/app/integrations?connected=shopify');
    const session = await c.request('GET', '/api/auth/session');
    const store = await db.shopifyStore.findUniqueOrThrow({ where: { orgId: session.body.activeWorkspace.id } });
    expect(store).toMatchObject({ status: 'CONNECTED', activeShopDomain: fake.shop, scopes: 'read_orders,write_orders,read_customers', shopName: 'Test Store' });
    expect(store.encryptedAccessToken).toMatch(/^v2:/);
    expect(JSON.stringify(store)).not.toMatch(/shpat_|shprt_/);
    expect(fake.tokenCalls[0]).toMatchObject({ client_id: 'test-shopify-client-id', code: 'good-code', expiring: '1' });
    expect(jobs).toContainEqual({ kind: 'shopify-sync', storeId: store.id, full: true });
    // APP_URL is not public HTTPS in tests: webhooks are not registered and polling is used instead.
    expect(store.webhookError).toMatch(/HTTPS/);
    const status = await c.request('GET', '/api/integrations/status');
    expect(status.body.shopify).toMatchObject({ health: 'awaiting_sync', shop: fake.shop, canRefund: true });
    expect(JSON.stringify(status.body)).not.toMatch(/shpat_|encrypted/i);

    // The state is single-use.
    const replay = await rawGet(callback(state), c.cookie);
    expect(errorOf(replay.headers.get('location') ?? '')).toMatch(/already used/);
  });

  it('rejects forged signatures, other sessions, other shops and missing scopes', async () => {
    const c = await adminSession();
    const state = await start(c);
    const forged = callback(state).replace(/hmac=[a-f0-9]+/, 'hmac=' + 'a'.repeat(64));
    expect(errorOf((await rawGet(forged, c.cookie)).headers.get('location')!)).toMatch(/signature/);
    const other = await adminSession();
    expect(errorOf((await rawGet(callback(state), other.cookie)).headers.get('location')!)).toMatch(/not started from this browser session/);
    expect(errorOf((await rawGet(callback(state), '')).headers.get('location')!)).toMatch(/session ended/);

    const state2 = await start(c);
    const otherShop = '/api/integrations/shopify/callback?' + new URLSearchParams(signShopifyQuery({ code: 'good-code', shop: 'other-shop.myshopify.com', state: state2, timestamp: String(Math.floor(Date.now() / 1000)) }, SECRET));
    expect(errorOf((await rawGet(otherShop, c.cookie)).headers.get('location')!)).toMatch(/does not match/);

    fake.grantedScopes = 'read_orders';
    const state3 = await start(c);
    expect(errorOf((await rawGet(callback(state3), c.cookie)).headers.get('location')!)).toMatch(/write_orders, read_customers/);
    expect(await db.shopifyStore.count({ where: { shopDomain: fake.shop, status: 'CONNECTED' } })).toBe(0);
  });

  it('refuses a store that is already connected to another workspace, and demo workspaces', async () => {
    await connectStore(fx.org.id);
    const c = await adminSession();
    const state = await start(c);
    expect(errorOf((await rawGet(callback(state), c.cookie)).headers.get('location')!)).toMatch(/already connected to another/);
    const demo = browserClient(srv.base);
    await demo.request('POST', '/api/auth/demo');
    expect((await demo.request('POST', '/api/integrations/shopify/connect', { body: { shop: fake.shop } })).status).toBe(403);
  });

  it('disconnects (credentials deleted, orders kept) and refreshes / revokes tokens', async () => {
    const store = await connectStore(fx.org.id);
    await db.shopifyStore.update({ where: { id: store.id }, data: { accessTokenExpiresAt: new Date(Date.now() + 1000) } });
    const before = fake.tokenCalls.length;
    const { token } = await accessToken(store.id);
    expect(fake.tokenCalls.length).toBe(before + 1);
    expect(fake.tokenCalls.at(-1)).toMatchObject({ grant_type: 'refresh_token' });
    expect(fake.validTokens.has(token)).toBe(true);

    await db.shopifyStore.update({ where: { id: store.id }, data: { accessTokenExpiresAt: new Date(Date.now() + 1000) } });
    fake.refreshRejects = true;
    await expect(accessToken(store.id)).rejects.toThrow(/rejected/);
    expect(await db.shopifyStore.findUniqueOrThrow({ where: { id: store.id } })).toMatchObject({ status: 'REVOKED', encryptedAccessToken: null });

    const r = await srv.request('DELETE', '/api/integrations/shopify', { token: fx.adminToken });
    expect(r.status).toBe(200);
    expect(await db.shopifyStore.findUniqueOrThrow({ where: { id: store.id } })).toMatchObject({ status: 'DISCONNECTED', activeShopDomain: null });
  });
});

describe('Shopify synchronization', () => {
  it('imports orders and customers with cursor pagination, throttling and idempotent upserts', async () => {
    const store = await connectStore(fx.org.id);
    fake.pageSize = 20;
    fake.orders = Array.from({ length: 45 }, (_, i) => shopifyOrder(i + 1));
    fake.throttleNext = 1;
    const result = await syncShopifyStore(store.id, { full: true });
    expect(result).toMatchObject({ skipped: false, created: 45, pages: 3 });
    expect(fake.graphqlCalls.filter((c) => c === 'Orders')).toHaveLength(4); // 3 pages + 1 throttled retry
    const orders = await db.order.findMany({ where: { orgId: fx.org.id, source: 'SHOPIFY' } });
    expect(orders).toHaveLength(45);
    const one = orders.find((o) => o.externalId === 'gid://shopify/Order/1001')!;
    expect(one).toMatchObject({ number: '1001', externalName: '#1001', totalCents: 4995, currency: 'usd', status: 'DELIVERED', financialStatus: 'PAID', test: true, refundedCents: 0 });
    expect(one.items).toEqual([{ sku: 'MUG-1', name: 'Trail Mug', qty: 2 }]);
    const customer = await db.customer.findUniqueOrThrow({ where: { orgId_email: { orgId: fx.org.id, email: 'buyer1@example.com' } } });
    expect(customer).toMatchObject({ name: 'Buyer 1', source: 'SHOPIFY', shopifyCustomerId: 'gid://shopify/Customer/501' });
    expect(Object.keys(customer)).not.toContain('phone');

    // Re-running is idempotent: nothing duplicated, unchanged orders are skipped as stale.
    const again = await syncShopifyStore(store.id, { full: true });
    expect(again).toMatchObject({ created: 0 });
    expect(await db.order.count({ where: { orgId: fx.org.id, source: 'SHOPIFY' } })).toBe(45);
    expect(await db.shopifyStore.findUniqueOrThrow({ where: { id: store.id } })).toMatchObject({ syncStatus: 'SUCCEEDED', syncCursor: null });
  });

  it('resumes an interrupted sync from the persisted cursor', async () => {
    const store = await connectStore(fx.org.id);
    fake.pageSize = 10;
    fake.orders = Array.from({ length: 25 }, (_, i) => shopifyOrder(i + 1));
    fake.failOrdersPage = 1; // second page fails 5 times? only once, but the query retries; make it persistent
    const failing = fake.handler;
    let failures = 0;
    setProviderFetch(
      composeFetch(async (url, init) => {
        const body = init.body ? String(init.body) : '';
        if (body.includes('cursor-10') && failures < 10) {
          failures++;
          throw new TypeError('network down');
        }
        return failing(url, init);
      }),
    );
    await expect(syncShopifyStore(store.id, { full: true })).rejects.toThrow();
    const mid = await db.shopifyStore.findUniqueOrThrow({ where: { id: store.id } });
    expect(mid).toMatchObject({ syncStatus: 'FAILED', syncCursor: 'cursor-10', status: 'ERROR' });
    expect(await db.order.count({ where: { orgId: fx.org.id, source: 'SHOPIFY' } })).toBe(10);
    setProviderFetch(composeFetch(fake.handler));
    const resumed = await syncShopifyStore(store.id);
    expect(resumed).toMatchObject({ created: 25 });
    expect(await db.order.count({ where: { orgId: fx.org.id, source: 'SHOPIFY' } })).toBe(25);
    expect((await db.shopifyStore.findUniqueOrThrow({ where: { id: store.id } })).status).toBe('CONNECTED');
  });

  it('explains a missing protected customer data grant instead of failing with a raw GraphQL error', async () => {
    const store = await connectStore(fx.org.id);
    fake.protectedDataDenied = true;
    await expect(syncShopifyStore(store.id, { full: true })).rejects.toThrow(/protected customer data/);
    const after = await db.shopifyStore.findUniqueOrThrow({ where: { id: store.id } });
    expect(after).toMatchObject({ syncStatus: 'FAILED', status: 'ERROR' });
    expect(after.lastError).toMatch(/Access requests → Protected customer data/);
    expect(after.encryptedAccessToken).not.toBeNull(); // not treated as revoked credentials
  });

  it('links a ticket that arrived before its customer was imported', async () => {
    const { run, ticket } = await createTicketRun(fx.org.id, 'early.bird@example.com', 'Order', 'Where is order #1009?');
    expect(ticket.customerId).toBeNull();
    const other = await createFixture();
    const foreign = await createTicketRun(other.org.id, 'early.bird@example.com', 'Order', 'Hello there');
    await upsertShopifyOrder(fx.org.id, shopifyOrder(9, { email: 'early.bird@example.com', customer: { id: 'gid://shopify/Customer/909', firstName: 'Early', lastName: 'Bird', defaultEmailAddress: { emailAddress: 'early.bird@example.com' } } }));
    const linked = await db.supportTicket.findUniqueOrThrow({ where: { id: ticket.id } });
    expect(linked.customerId).not.toBeNull();
    await db.agentRun.update({ where: { id: run.id }, data: { status: 'RUNNING' } });
    expect(await executeTool({ orgId: fx.org.id, runId: run.id }, 'get_order', { orderNumber: '#1009' })).toMatchObject({ ok: true, result: { found: true, number: '1009' } });
    // Another workspace's ticket with the same address is never linked.
    expect((await db.supportTicket.findUniqueOrThrow({ where: { id: foreign.ticket.id } })).customerId).toBeNull();
  });

  it('never lets an older version of an order overwrite a newer one (out-of-order events)', async () => {
    const newer = shopifyOrder(7, { displayFinancialStatus: 'REFUNDED', updatedAt: new Date().toISOString() });
    const older = shopifyOrder(7, { displayFinancialStatus: 'PAID', updatedAt: new Date(Date.now() - 3600_000).toISOString() });
    expect(await upsertShopifyOrder(fx.org.id, newer)).toBe('created');
    expect(await upsertShopifyOrder(fx.org.id, older)).toBe('stale');
    expect((await db.order.findFirstOrThrow({ where: { orgId: fx.org.id, externalId: newer.id } })).status).toBe('REFUNDED');
    expect(await upsertShopifyOrder(fx.org.id, { ...newer, name: '#9999', updatedAt: new Date(Date.now() + 1000).toISOString() })).toBe('updated');
    expect(await upsertShopifyOrder(fx.org.id, shopifyOrder(8, { email: null, customer: null }))).toBe('skipped');
  });
});

describe('Shopify webhooks', () => {
  const deliver = (body: unknown, headers: Record<string, string>) => {
    const raw = JSON.stringify(body);
    return fetch(srv.base + '/webhooks/shopify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shopify-hmac-sha256': signWebhook(raw, SECRET), 'x-shopify-shop-domain': fake.shop, ...headers },
      body: raw,
    });
  };

  it('verifies the raw-body HMAC, deduplicates deliveries and processes asynchronously from authoritative data', async () => {
    const store = await connectStore(fx.org.id);
    fake.orders = [shopifyOrder(1)];
    const bad = await fetch(srv.base + '/webhooks/shopify', { method: 'POST', headers: { 'x-shopify-hmac-sha256': 'bad', 'x-shopify-topic': 'orders/create', 'x-shopify-shop-domain': fake.shop, 'x-shopify-webhook-id': 'w0' }, body: '{}' });
    expect(bad.status).toBe(401);

    const payload = { id: 1001, admin_graphql_api_id: 'gid://shopify/Order/1001', email: 'buyer1@example.com', customer: { first_name: 'Secret', phone: '+15555550100' } };
    const id = `w-${randomBytes(4).toString('hex')}`;
    expect((await deliver(payload, { 'x-shopify-topic': 'orders/create', 'x-shopify-webhook-id': id })).status).toBe(200);
    expect((await deliver(payload, { 'x-shopify-topic': 'orders/create', 'x-shopify-webhook-id': id })).status).toBe(200);
    const events = await db.webhookEvent.findMany({ where: { externalId: id } });
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0]!.payload)).not.toMatch(/Secret|5555|buyer1/); // data minimization
    expect(jobs.filter((j) => j.kind === 'webhook')).toHaveLength(1);

    expect(await processShopifyWebhook(events[0]!.id)).toBe('PROCESSED');
    expect(await processShopifyWebhook(events[0]!.id)).toBe('PROCESSED');
    expect(await db.order.count({ where: { orgId: fx.org.id, externalId: 'gid://shopify/Order/1001' } })).toBe(1);
    expect(store.orgId).toBe(fx.org.id);
  });

  it('handles uninstall and customer redaction', async () => {
    const store = await connectStore(fx.org.id);
    await upsertShopifyOrder(fx.org.id, shopifyOrder(3));
    const redact = await db.webhookEvent.create({ data: { provider: 'shopify', externalId: `r-${randomBytes(3).toString('hex')}`, orgId: fx.org.id, topic: 'customers/redact', shopDomain: fake.shop, payload: { customer: { id: 503 } } } });
    await processShopifyWebhook(redact.id);
    const c = await db.customer.findFirstOrThrow({ where: { orgId: fx.org.id, shopifyCustomerId: 'gid://shopify/Customer/503' } });
    expect(c).toMatchObject({ name: 'Redacted customer' });
    expect(c.email).toMatch(/@redacted\.invalid$/);
    expect(c.redactedAt).not.toBeNull();

    const un = await db.webhookEvent.create({ data: { provider: 'shopify', externalId: `u-${randomBytes(3).toString('hex')}`, orgId: fx.org.id, topic: 'app/uninstalled', shopDomain: fake.shop, payload: {} } });
    await processShopifyWebhook(un.id);
    expect(await db.shopifyStore.findUniqueOrThrow({ where: { id: store.id } })).toMatchObject({ status: 'UNINSTALLED', activeShopDomain: null, encryptedAccessToken: null, encryptedRefreshToken: null });
  });
});

describe('Shopify refunds (provider-aware, idempotent, reconciled)', () => {
  async function shopifyApproval(overrides: Parameters<typeof shopifyOrder>[1] = {}) {
    await connectStore(fx.org.id);
    const node = shopifyOrder(42, { email: 'alex@example.com', ...overrides });
    fake.orders = [node];
    await upsertShopifyOrder(fx.org.id, node);
    const order = await db.order.findFirstOrThrow({ where: { orgId: fx.org.id, externalId: node.id } });
    const { run } = await createTicketRun(fx.org.id, 'alex@example.com', 'Refund', `Refund order #1042 please`);
    await db.agentRun.update({ where: { id: run.id }, data: { status: 'RUNNING' } });
    const proposed = await executeTool({ orgId: fx.org.id, runId: run.id }, 'request_refund', { orderNumber: '#1042', reason: 'Damaged' });
    return { order, run, proposed };
  }
  const approveAll = async (runId: string) => {
    const a = await db.approvalRequest.findFirstOrThrow({ where: { runId } });
    await db.approvalRequest.update({ where: { id: a.id }, data: { status: 'APPROVED', decidedById: fx.admin.id, decidedAt: new Date() } });
    return a;
  };

  it('refunds a Shopify test order through refundCreate exactly once, never through Stripe', async () => {
    const { order, run, proposed } = await shopifyApproval();
    expect(proposed).toMatchObject({ ok: true, result: { status: 'pending_approval' } });
    const approval = await approveAll(run.id);
    expect(approval.parameters).toMatchObject({ orgId: fx.org.id, customerId: order.customerId, amountCents: 4995, currency: 'usd', executionMode: 'shopify_test' });
    const results = await Promise.all([executeApproval(fx.org.id, approval.id), executeApproval(fx.org.id, approval.id)]);
    expect(results.map((r) => r.status)).toEqual(['executed', 'executed']);
    expect(fake.refundCreateCalls).toBe(1);
    expect(fake.refunds).toHaveLength(1);
    const refund = await db.refund.findUniqueOrThrow({ where: { orderId: order.id } });
    expect(refund).toMatchObject({ status: 'SUCCEEDED', provider: 'shopify', executionMode: 'shopify_test', providerRefundId: 'gid://shopify/Refund/1', attempts: 1 });
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('REFUNDED');
    expect((await executeApproval(fx.org.id, approval.id)).status).toBe('executed');
    expect(fake.refundCreateCalls).toBe(1);
  });

  it('records an ambiguous network failure as UNKNOWN and reconciles it without a second refund', async () => {
    const { run } = await shopifyApproval();
    const approval = await approveAll(run.id);
    fake.refundFailure = 'network';
    const first = await executeApproval(fx.org.id, approval.id);
    expect(first.status).toBe('unknown');
    const refund = await db.refund.findFirstOrThrow({ where: { approvalId: approval.id } });
    expect(refund.status).toBe('UNKNOWN');
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('APPROVED');
    expect(await reconcileRefund(refund.id)).toBe('succeeded');
    expect(fake.refundCreateCalls).toBe(1); // found by its note, not resent
    expect(await db.refund.findUniqueOrThrow({ where: { id: refund.id } })).toMatchObject({ status: 'SUCCEEDED' });
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('EXECUTED');
    // The customer is told only after confirmation.
    const ticketId = (await db.agentRun.findUniqueOrThrow({ where: { id: run.id } })).ticketId;
    const confirmations = await db.emailMessage.findMany({ where: { ticketId, kind: 'SYSTEM' } });
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]!.body).toMatch(/confirmed/);
  });

  it('refuses live (non-test) Shopify refunds unless both server and workspace enable them', async () => {
    const { proposed } = await shopifyApproval({ test: false });
    expect(proposed).toMatchObject({ ok: false, status: 'DENIED' });
    expect((proposed as { error: string }).error).toMatch(/ALLOW_LIVE_PAYMENTS/);
    expect(fake.refundCreateCalls).toBe(0);
  });

  it('rejects partially refunded orders and balance changes before dispatching', async () => {
    const partial = await shopifyApproval({ displayFinancialStatus: 'PARTIALLY_REFUNDED', totalRefundedSet: { shopMoney: { amount: '10.00', currencyCode: 'USD' } } });
    expect(partial.proposed).toMatchObject({ ok: false, status: 'DENIED' });
    expect((partial.proposed as { error: string }).error).toMatch(/partial refund/);

    fx = await createFixture();
    fake = new FakeShopify(`store-${randomBytes(4).toString('hex')}.myshopify.com`);
    setProviderFetch(composeFetch(fake.handler));
    const { run } = await shopifyApproval();
    const approval = await approveAll(run.id);
    fake.orders[0]!.totalRefundedSet = { shopMoney: { amount: '5.00', currencyCode: 'USD' } }; // refunded in Shopify meanwhile
    const result = await executeApproval(fx.org.id, approval.id);
    expect(result.status).toBe('failed');
    expect(String(result.detail.error)).toMatch(/partial refunds are not supported/);
    expect(fake.refundCreateCalls).toBe(0);
  });

  it('treats IDEMPOTENCY_CONCURRENT_REQUEST as an unknown outcome and reconciles it, never as a failure', async () => {
    const { run } = await shopifyApproval();
    const approval = await approveAll(run.id);
    fake.refundFailure = 'concurrent';
    const first = await executeApproval(fx.org.id, approval.id);
    expect(first.status).toBe('unknown');
    const refund = await db.refund.findFirstOrThrow({ where: { approvalId: approval.id } });
    expect(refund.status).toBe('UNKNOWN');
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('APPROVED');
    expect(await reconcileRefund(refund.id)).toBe('succeeded');
    expect(fake.refunds).toHaveLength(1);
    expect(fake.refundCreateCalls).toBe(1);
  });

  it('never re-dispatches a refund from reconciliation while the emergency stop is on', async () => {
    const { run } = await shopifyApproval();
    const approval = await approveAll(run.id);
    fake.refundFailure = 'network-before'; // the first request never reached Shopify
    expect((await executeApproval(fx.org.id, approval.id)).status).toBe('unknown');
    const refund = await db.refund.findFirstOrThrow({ where: { approvalId: approval.id } });
    expect(fake.refunds).toHaveLength(0);

    await db.organization.update({ where: { id: fx.org.id }, data: { agentPaused: true } });
    expect(await reconcileRefund(refund.id)).toBe('unknown');
    expect(fake.refundCreateCalls).toBe(1); // looked up, not resent
    expect(fake.refunds).toHaveLength(0);

    await db.organization.update({ where: { id: fx.org.id }, data: { agentPaused: false } });
    expect(await reconcileRefund(refund.id)).toBe('succeeded');
    expect(fake.refunds).toHaveLength(1);
  });

  it('rejects an approval whose parameters were rebound to another customer', async () => {
    const { run } = await shopifyApproval();
    const approval = await approveAll(run.id);
    const forged = { ...(approval.parameters as object), customerId: fx.customers.priya.id };
    await db.approvalRequest.update({ where: { id: approval.id }, data: { parameters: forged, parametersDigest: digestOf(forged) } });
    const r = await executeApproval(fx.org.id, approval.id);
    expect(r.status).toBe('failed');
    expect(String(r.detail.error)).toMatch(/customer changed/);
    expect(fake.refundCreateCalls).toBe(0);
  });
});

describe('cross-workspace isolation of Shopify data', () => {
  it('keeps one workspace’s store, orders and webhooks away from another', async () => {
    await connectStore(fx.org.id);
    await upsertShopifyOrder(fx.org.id, shopifyOrder(5, { email: 'alex@example.com' }));
    const other = await createFixture();
    const list = await srv.request('GET', '/api/orders', { token: other.adminToken });
    expect(list.body.items.some((o: { source: string }) => o.source === 'SHOPIFY')).toBe(false);
    const status = await srv.request('GET', '/api/integrations/status', { token: other.adminToken });
    expect(status.body.shopify.shop).toBeNull();
    const { run } = await createTicketRun(other.org.id, 'alex@example.com', 'Order', 'Where is #1005?');
    await db.agentRun.update({ where: { id: run.id }, data: { status: 'RUNNING' } });
    const r = await executeTool({ orgId: other.org.id, runId: run.id }, 'get_order', { orderNumber: '#1005' });
    expect(r).toMatchObject({ ok: true, result: { found: false } });
  });
});
