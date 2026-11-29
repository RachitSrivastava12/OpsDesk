// Shopify: OAuth (authorization code grant with expiring offline tokens), GraphQL Admin API client
// with cost-based throttling, order/customer synchronization, webhooks and refunds.
//
// Security:
// - Shop domains are validated against Shopify's documented hostname pattern before ANY request is
//   made, and requests only ever go to https://{validated-shop}/admin/... (SSRF prevention).
// - OAuth callbacks are verified with the HMAC Shopify signs them with, plus a one-time state bound
//   to the browser session that started the flow (see routes/integrations.ts).
// - Webhooks are verified against the raw request body (base64 HMAC-SHA256 with the app secret).
// - Access/refresh tokens are encrypted at rest with authenticated encryption bound to the store row.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { audit } from '../audit.ts';
import { config } from '../config.ts';
import { db, Prisma, type ShopifyStore } from '../db.ts';
import type { OrderStatus } from '../generated/prisma/enums.ts';
import { errorMessage, log } from '../log.ts';
import { toMinorUnits } from '../money.ts';
import { decryptSecret, encryptSecret } from '../secrets.ts';
import { backoffMs, ProviderError, providerRequest, sleep } from './http.ts';

// ---- Domains, HMAC ---------------------------------------------------------------------------

const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

/** Accepts "my-store", "my-store.myshopify.com" or "https://my-store.myshopify.com/"; returns the canonical domain or null. */
export function normalizeShopDomain(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let s = input.trim().toLowerCase();
  if (s.length === 0 || s.length > 255) return null;
  s = s.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!s.includes('.')) s = `${s}.myshopify.com`;
  return SHOP_DOMAIN.test(s) && s.length <= 100 ? s : null;
}

const safeEqual = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

/** OAuth callback / app URL query HMAC: remove hmac, sort params, join k=v with &, HMAC-SHA256 (hex). */
export function verifyQueryHmac(query: Record<string, unknown>, secret = config.shopify.apiSecret): boolean {
  if (!secret) return false;
  const hmac = typeof query.hmac === 'string' ? query.hmac : '';
  if (!/^[a-f0-9]{64}$/i.test(hmac)) return false;
  const message = Object.keys(query)
    .filter((k) => k !== 'hmac' && k !== 'signature')
    .sort()
    .map((k) => {
      const v = query[k];
      return `${k}=${Array.isArray(v) ? v.join(',') : String(v)}`;
    })
    .join('&');
  const digest = createHmac('sha256', secret).update(message).digest();
  return safeEqual(digest, Buffer.from(hmac, 'hex'));
}

/** Webhook HMAC over the ORIGINAL raw body: base64(HMAC-SHA256(secret, body)). */
export function verifyWebhookHmac(rawBody: Buffer, header: string | undefined, secret = config.shopify.apiSecret): boolean {
  if (!secret || !header || header.length > 200) return false;
  const digest = createHmac('sha256', secret).update(rawBody).digest();
  return safeEqual(digest, Buffer.from(header, 'base64'));
}

export const shopifyConfigured = () => Boolean(config.shopify.apiKey && config.shopify.apiSecret);
export const shopifyCallbackUrl = () => `${config.appUrl}/api/integrations/shopify/callback`;
export const shopifyWebhookUrl = () => `${config.appUrl}/webhooks/shopify`;

/** Origin for Admin API calls. Only the validated shop domain (or a dev-only override) is ever used. */
function adminOrigin(shop: string) {
  const domain = normalizeShopDomain(shop);
  if (!domain) throw new ProviderError('Invalid Shopify domain');
  return config.shopify.adminOriginOverride || `https://${domain}`;
}

export function authorizeUrl(shop: string, state: string) {
  const domain = normalizeShopDomain(shop);
  if (!domain) throw new Error('Invalid Shopify domain');
  const params = new URLSearchParams({
    client_id: config.shopify.apiKey,
    scope: config.shopify.scopes.join(','),
    redirect_uri: shopifyCallbackUrl(),
    state,
  });
  // Browser redirect: always the real Shopify domain (dev override only affects server-side API calls).
  return `${config.shopify.adminOriginOverride ? config.shopify.adminOriginOverride : `https://${domain}`}/admin/oauth/authorize?${params}`;
}

// ---- Tokens ----------------------------------------------------------------------------------

interface TokenResponse {
  access_token?: string;
  scope?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  error?: string;
}

async function tokenRequest(shop: string, body: Record<string, string>, label: string): Promise<TokenResponse> {
  const res = await providerRequest(`${adminOrigin(shop)}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(body).toString(),
    label,
    retries: 0,
    timeoutMs: 15_000,
  });
  if (res.status === 401 || res.status === 400 || res.status === 403) {
    throw new ProviderError(`${label} rejected by Shopify (${res.status})`, { status: res.status, auth: true });
  }
  if (res.status >= 300) throw new ProviderError(`${label} failed (${res.status})`, { status: res.status, retryable: res.status === 429 || res.status >= 500 });
  const json = res.json<TokenResponse>();
  if (!json.access_token) throw new ProviderError(`${label}: Shopify returned no access token`);
  return json;
}

export async function exchangeCode(shop: string, code: string) {
  return tokenRequest(shop, { client_id: config.shopify.apiKey, client_secret: config.shopify.apiSecret, code, expiring: '1' }, 'Shopify token exchange');
}

const ctx = (store: Pick<ShopifyStore, 'id'>, field: 'access' | 'refresh') => `shopify:${store.id}:${field}`;

export function tokenData(store: Pick<ShopifyStore, 'id'>, t: TokenResponse) {
  const now = Date.now();
  return {
    encryptedAccessToken: encryptSecret(t.access_token!, ctx(store, 'access')),
    encryptedRefreshToken: t.refresh_token ? encryptSecret(t.refresh_token, ctx(store, 'refresh')) : null,
    accessTokenExpiresAt: t.expires_in ? new Date(now + t.expires_in * 1000) : null,
    refreshTokenExpiresAt: t.refresh_token_expires_in ? new Date(now + t.refresh_token_expires_in * 1000) : null,
    scopes: t.scope ?? '',
  };
}

export function missingScopes(granted: string) {
  const have = new Set(granted.split(',').map((s) => s.trim()));
  // write_X implies read_X
  for (const s of [...have]) if (s.startsWith('write_')) have.add(`read_${s.slice(6)}`);
  return config.shopify.scopes.filter((s) => !have.has(s));
}

/** Marks a store as needing reconnection (credentials rejected). */
async function markRevoked(storeId: string, reason: string) {
  const store = await db.shopifyStore.update({
    where: { id: storeId },
    data: { status: 'REVOKED', encryptedAccessToken: null, encryptedRefreshToken: null, lastError: reason, lastErrorAt: new Date(), syncStatus: 'FAILED' },
  });
  await audit({ orgId: store.orgId, actorType: 'SYSTEM', action: 'integration.shopify_revoked', data: { shop: store.shopDomain, reason } });
}

/**
 * A valid access token for the store, refreshing it if it expires within 5 minutes. Shopify rotates
 * refresh tokens, so concurrent refreshes are serialized with a transaction-scoped advisory lock.
 */
export async function accessToken(storeId: string): Promise<{ token: string; store: ShopifyStore }> {
  const store = await db.shopifyStore.findUniqueOrThrow({ where: { id: storeId } });
  if (store.status !== 'CONNECTED' && store.status !== 'ERROR') throw new ProviderError(`Shopify store is ${store.status.toLowerCase()}; reconnect it in Integrations`, { auth: true });
  if (!store.encryptedAccessToken) throw new ProviderError('Shopify store has no access token; reconnect it in Integrations', { auth: true });
  const fresh = (s: ShopifyStore) => !s.accessTokenExpiresAt || s.accessTokenExpiresAt.getTime() - Date.now() > 5 * 60_000;
  if (fresh(store)) return { token: decryptSecret(store.encryptedAccessToken, ctx(store, 'access')), store };

  try {
    return await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`shopify-refresh:${storeId}`}, 0))`;
        const current = await tx.shopifyStore.findUniqueOrThrow({ where: { id: storeId } });
        if (current.encryptedAccessToken && fresh(current)) return { token: decryptSecret(current.encryptedAccessToken, ctx(current, 'access')), store: current };
        if (!current.encryptedRefreshToken) throw new ProviderError('Shopify access token expired and no refresh token is stored; reconnect the store', { auth: true });
        const t = await tokenRequest(
          current.shopDomain,
          { client_id: config.shopify.apiKey, client_secret: config.shopify.apiSecret, grant_type: 'refresh_token', refresh_token: decryptSecret(current.encryptedRefreshToken, ctx(current, 'refresh')) },
          'Shopify token refresh',
        );
        const updated = await tx.shopifyStore.update({ where: { id: storeId }, data: tokenData(current, t) });
        return { token: t.access_token!, store: updated };
      },
      { timeout: 30_000 },
    );
  } catch (error) {
    // Persisted outside the (rolled back) transaction.
    if (error instanceof ProviderError && error.opts.auth) await markRevoked(storeId, error.message).catch(() => undefined);
    throw error;
  }
}

// ---- GraphQL client --------------------------------------------------------------------------

interface GqlResponse<T> {
  data?: T;
  errors?: { message: string; extensions?: { code?: string } }[];
  extensions?: { cost?: { requestedQueryCost?: number; throttleStatus?: { currentlyAvailable: number; restoreRate: number } } };
}

/**
 * Runs a GraphQL Admin API request. Queries are retried on throttling/5xx with backoff based on the
 * cost throttle status. Mutations are NOT retried here (callers decide, using idempotency keys).
 */
export async function graphql<T>(storeId: string, query: string, variables: Record<string, unknown> = {}, opts: { mutation?: boolean } = {}): Promise<T> {
  const maxAttempts = opts.mutation ? 1 : 5;
  let refreshed = false;
  for (let attempt = 0; ; attempt++) {
    const { token, store } = await accessToken(storeId);
    const res = await providerRequest(`${adminOrigin(store.shopDomain)}/admin/api/${config.shopify.apiVersion}/graphql.json`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-shopify-access-token': token },
      body: JSON.stringify({ query, variables }),
      label: 'Shopify Admin API',
      timeoutMs: 20_000,
      retries: 0,
    }).catch((error: unknown) => {
      if (error instanceof ProviderError && !opts.mutation && attempt + 1 < maxAttempts) return null;
      throw error;
    });
    if (!res) {
      await sleep(backoffMs(attempt));
      continue;
    }
    if (res.status === 401) {
      if (!refreshed) {
        // Token may have been rotated or expired early: force one refresh, then give up.
        refreshed = true;
        await db.shopifyStore.update({ where: { id: storeId }, data: { accessTokenExpiresAt: new Date(0) } });
        continue;
      }
      await markRevoked(storeId, 'Shopify rejected the access token (401); reconnect the store');
      throw new ProviderError('Shopify rejected the access token; reconnect the store', { status: 401, auth: true });
    }
    if (res.status === 402 || res.status === 403 || res.status === 404 || res.status === 423) {
      throw new ProviderError(`Shopify refused the request (${res.status}${res.status === 402 ? ': store frozen/unpaid' : res.status === 423 ? ': shop locked' : ''})`, { status: res.status });
    }
    if (res.status === 429 || res.status >= 500) {
      if (attempt + 1 < maxAttempts) {
        await sleep(Number(res.headers.get('retry-after')) * 1000 || backoffMs(attempt, 1000));
        continue;
      }
      throw new ProviderError(`Shopify temporarily unavailable (${res.status})`, { status: res.status, retryable: true, ambiguous: opts.mutation });
    }
    const body = res.json<GqlResponse<T>>();
    const throttled = body.errors?.some((e) => e.extensions?.code === 'THROTTLED');
    if (throttled) {
      if (attempt + 1 < maxAttempts) {
        const t = body.extensions?.cost;
        const need = (t?.requestedQueryCost ?? 100) - (t?.throttleStatus?.currentlyAvailable ?? 0);
        const waitMs = t?.throttleStatus?.restoreRate ? Math.ceil((need / t.throttleStatus.restoreRate) * 1000) + 250 : backoffMs(attempt, 1000);
        await sleep(Math.min(Math.max(waitMs, 500), 20_000));
        continue;
      }
      throw new ProviderError('Shopify API throttled', { retryable: true, code: 'THROTTLED' });
    }
    if (body.errors?.length) {
      const msg = body.errors.map((e) => e.message).join('; ').slice(0, 300);
      if (/not approved to (access|use)/i.test(msg)) {
        throw new ProviderError(
          `Shopify has not granted this app access to protected customer data (customer name and email), which OpsDesk needs to match support emails to orders. In the Shopify Dev Dashboard open the app → Settings → Access requests → Protected customer data, select Customer data plus the Name and Email fields, and save. Shopify said: ${msg}`.slice(0, 900),
          { code: 'ACCESS_DENIED' },
        );
      }
      throw new ProviderError(`Shopify GraphQL error: ${msg}`, { code: body.errors[0]?.extensions?.code });
    }
    if (!body.data) throw new ProviderError('Shopify returned no data');
    return body.data;
  }
}

// ---- Webhook registration ----------------------------------------------------------------------

export const WEBHOOK_TOPICS = ['ORDERS_CREATE', 'ORDERS_UPDATED', 'ORDERS_CANCELLED', 'ORDERS_FULFILLED', 'ORDERS_PAID', 'REFUNDS_CREATE', 'APP_UNINSTALLED'] as const;

/** How long a failed webhook registration waits before the background sweep tries again. */
export const WEBHOOK_RETRY_INTERVAL_MS = 60 * 60_000;

const PROTECTED_DATA_ERROR = /protected customer data|not approved to (access|use|subscribe)/i;

/**
 * Subscribes to order/refund/uninstall webhooks. Requires a public HTTPS APP_URL.
 *
 * Idempotent and self-healing: existing subscriptions to our endpoint are read first and only missing
 * topics are created, so it is safe to run again at any time. The stored result always reflects the
 * latest attempt (`webhookCheckedAt`): a topic that failed earlier - typically because protected
 * customer data access had not been approved yet when the store was connected - is retried by the
 * background sweep and after a successful order sync, and the error clears once it succeeds.
 */
export async function registerWebhooks(storeId: string): Promise<{ ok: boolean; error?: string; registered: string[]; failed: string[] }> {
  const checkedAt = new Date();
  if (!shopifyWebhookUrl().startsWith('https://')) {
    const error = 'Webhooks need a public HTTPS APP_URL; OpsDesk keeps the store in sync by polling instead.';
    await db.shopifyStore.update({ where: { id: storeId }, data: { webhookError: error, webhookCheckedAt: checkedAt } });
    return { ok: false, error, registered: [], failed: [...WEBHOOK_TOPICS] };
  }
  const uri = shopifyWebhookUrl();
  const existing = new Set<string>();
  try {
    const list = await graphql<{ webhookSubscriptions: { nodes: { id: string; topic: string; uri?: string | null }[] } }>(
      storeId,
      `query Webhooks { webhookSubscriptions(first: 100) { nodes { id topic uri } } }`,
    );
    for (const n of list.webhookSubscriptions.nodes) if (!n.uri || n.uri === uri) existing.add(n.topic);
  } catch (error) {
    log.warn('Listing Shopify webhook subscriptions failed; creating all topics', { storeId, error: errorMessage(error) });
  }
  const registered: string[] = [];
  const failed: { topic: string; message: string }[] = [];
  for (const topic of WEBHOOK_TOPICS) {
    if (existing.has(topic)) {
      registered.push(topic);
      continue;
    }
    try {
      const r = await graphql<{ webhookSubscriptionCreate: { userErrors: { field?: string[] | null; message: string }[] } }>(
        storeId,
        `mutation Subscribe($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
          webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) { webhookSubscription { id } userErrors { field message } }
        }`,
        { topic, sub: { uri } },
        { mutation: true },
      );
      const errs = r.webhookSubscriptionCreate.userErrors.filter((e) => !/already been taken|already exists/i.test(e.message));
      if (errs.length) failed.push({ topic, message: errs.map((e) => e.message).join(', ') });
      else registered.push(topic);
    } catch (error) {
      failed.push({ topic, message: errorMessage(error) });
    }
  }
  const protectedTopics = failed.filter((f) => PROTECTED_DATA_ERROR.test(f.message)).map((f) => f.topic);
  const other = failed.filter((f) => !PROTECTED_DATA_ERROR.test(f.message));
  const parts = [
    ...(protectedTopics.length
      ? [`${protectedTopics.join(', ')}: Shopify has not approved this app's protected customer data access for webhooks yet. Approve it in the Shopify Dev Dashboard (app → API access → Protected customer data); OpsDesk retries automatically and polls orders meanwhile.`]
      : []),
    ...other.map((f) => `${f.topic}: ${f.message}`),
  ];
  const error = parts.join(' | ').slice(0, 1000);
  await db.shopifyStore.update({
    where: { id: storeId },
    data: failed.length ? { webhookError: error, webhookCheckedAt: checkedAt, webhooksRegisteredAt: null } : { webhookError: null, webhookCheckedAt: checkedAt, webhooksRegisteredAt: checkedAt },
  });
  return failed.length ? { ok: false, error, registered, failed: failed.map((f) => f.topic) } : { ok: true, registered, failed: [] };
}

// ---- Orders: mapping and idempotent upserts ----------------------------------------------------

const ORDER_FIELDS = `
  id name createdAt updatedAt processedAt cancelledAt test email
  displayFinancialStatus displayFulfillmentStatus currencyCode presentmentCurrencyCode
  totalPriceSet { shopMoney { amount currencyCode } }
  totalRefundedSet { shopMoney { amount currencyCode } }
  customer { id firstName lastName defaultEmailAddress { emailAddress } }
  lineItems(first: 50) { nodes { name sku quantity } }
  fulfillments(first: 10) { createdAt deliveredAt displayStatus }
`;

export interface ShopifyOrderNode {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  processedAt?: string | null;
  cancelledAt?: string | null;
  test: boolean;
  email?: string | null;
  displayFinancialStatus?: string | null;
  displayFulfillmentStatus?: string | null;
  currencyCode: string;
  presentmentCurrencyCode?: string | null;
  totalPriceSet: { shopMoney: { amount: string; currencyCode: string } };
  totalRefundedSet?: { shopMoney: { amount: string; currencyCode: string } } | null;
  customer?: { id: string; firstName?: string | null; lastName?: string | null; defaultEmailAddress?: { emailAddress: string } | null } | null;
  lineItems?: { nodes: { name: string; sku?: string | null; quantity: number }[] };
  fulfillments?: { createdAt: string; deliveredAt?: string | null; displayStatus?: string | null }[];
}

export function mapOrderStatus(o: ShopifyOrderNode): { status: OrderStatus; shippedAt: Date | null; deliveredAt: Date | null; cancelledAt: Date | null } {
  const fulfillments = o.fulfillments ?? [];
  const delivered = fulfillments.map((f) => f.deliveredAt).filter(Boolean).sort().at(-1) ?? (fulfillments.some((f) => f.displayStatus === 'DELIVERED') ? fulfillments.at(-1)!.createdAt : null);
  const shipped = fulfillments.map((f) => f.createdAt).sort()[0] ?? null;
  const base = { shippedAt: shipped ? new Date(shipped) : null, deliveredAt: delivered ? new Date(delivered) : null, cancelledAt: o.cancelledAt ? new Date(o.cancelledAt) : null };
  if (o.cancelledAt) return { ...base, status: 'CANCELLED' };
  const fin = o.displayFinancialStatus ?? '';
  if (fin === 'REFUNDED') return { ...base, status: 'REFUNDED' };
  if (fin !== 'PAID' && fin !== 'PARTIALLY_REFUNDED') return { ...base, status: 'PENDING' };
  if (delivered) return { ...base, status: 'DELIVERED' };
  if (o.displayFulfillmentStatus === 'FULFILLED' || o.displayFulfillmentStatus === 'PARTIALLY_FULFILLED' || shipped) return { ...base, status: 'SHIPPED' };
  return { ...base, status: 'PAID' };
}

/** "#1001" -> "1001"; keeps only characters the agent tools accept. */
export const orderNumberFromName = (name: string) => name.replace(/^#/, '').replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36) || 'ORDER';

export type UpsertResult = 'created' | 'updated' | 'stale' | 'skipped';

/**
 * Idempotent, order-independent upsert. Keyed by (org, SHOPIFY, order GID); an older version of an
 * order (by Shopify updatedAt) never overwrites a newer one, so out-of-order webhooks are harmless.
 */
export async function upsertShopifyOrder(orgId: string, o: ShopifyOrderNode): Promise<UpsertResult> {
  const email = (o.email || o.customer?.defaultEmailAddress?.emailAddress || '').trim().toLowerCase();
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'skipped'; // no identity to support against
  const currency = o.totalPriceSet.shopMoney.currencyCode;
  const totalCents = toMinorUnits(o.totalPriceSet.shopMoney.amount, currency);
  const refundedCents = o.totalRefundedSet ? toMinorUnits(o.totalRefundedSet.shopMoney.amount, o.totalRefundedSet.shopMoney.currencyCode) : 0;
  const updatedAt = new Date(o.updatedAt);
  const status = mapOrderStatus(o);
  const items = (o.lineItems?.nodes ?? []).slice(0, 50).map((li) => ({ sku: (li.sku ?? '').slice(0, 64), name: String(li.name).slice(0, 200), qty: li.quantity }));
  const name = [o.customer?.firstName, o.customer?.lastName].filter(Boolean).join(' ').trim().slice(0, 100) || email.split('@')[0]!;

  return db.$transaction(async (tx) => {
    // Serialize upserts of the same order (concurrent webhook + sync).
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`shopify-order:${orgId}:${o.id}`}, 0))`;
    const shopifyCustomerId = o.customer?.id ?? null;
    let customer =
      (shopifyCustomerId ? await tx.customer.findUnique({ where: { orgId_shopifyCustomerId: { orgId, shopifyCustomerId } } }) : null) ??
      (await tx.customer.findUnique({ where: { orgId_email: { orgId, email } } }));
    if (!customer) {
      customer = await tx.customer.create({ data: { orgId, email, name, source: 'SHOPIFY', shopifyCustomerId } });
      // Tickets that arrived before this customer was imported are linked now, by the same exact
      // email match used when a ticket is created (identity verification is unchanged).
      await tx.supportTicket.updateMany({ where: { orgId, customerId: null, customerEmail: email }, data: { customerId: customer.id } });
    } else if (!customer.redactedAt && (customer.source === 'SHOPIFY' || !customer.shopifyCustomerId)) {
      customer = await tx.customer.update({ where: { id: customer.id }, data: { shopifyCustomerId: customer.shopifyCustomerId ?? shopifyCustomerId, ...(customer.source === 'SHOPIFY' ? { name } : {}) } });
    }
    const data = {
      customerId: customer.id,
      status: status.status,
      totalCents,
      currency: currency.toLowerCase(),
      items,
      placedAt: new Date(o.processedAt ?? o.createdAt),
      shippedAt: status.shippedAt,
      deliveredAt: status.deliveredAt,
      cancelledAt: status.cancelledAt,
      externalName: o.name.slice(0, 64),
      externalUpdatedAt: updatedAt,
      financialStatus: o.displayFinancialStatus ?? null,
      fulfillmentStatus: o.displayFulfillmentStatus ?? null,
      refundedCents,
      test: Boolean(o.test),
      syncedAt: new Date(),
    };
    const existing = await tx.order.findUnique({ where: { orgId_source_externalId: { orgId, source: 'SHOPIFY', externalId: o.id } } });
    if (existing) {
      if (existing.externalUpdatedAt && existing.externalUpdatedAt >= updatedAt) return 'stale';
      await tx.order.update({ where: { id: existing.id }, data });
      return 'updated';
    }
    let number = orderNumberFromName(o.name);
    if (await tx.order.findUnique({ where: { orgId_number: { orgId, number } } })) number = `${number}-SHOP-${createHash('sha256').update(o.id).digest('hex').slice(0, 6)}`.toUpperCase();
    await tx.order.create({ data: { orgId, number: number.toUpperCase(), source: 'SHOPIFY', externalId: o.id, ...data } });
    return 'created';
  });
}

// ---- Synchronization ---------------------------------------------------------------------------

interface SyncProgress {
  since?: string;
  pages?: number;
  created?: number;
  updated?: number;
  withoutEmail?: number;
  stale?: number;
  full?: boolean;
}

/**
 * Initial (full) or incremental order sync with cursor pagination. Progress and the cursor are
 * persisted after every page, so a restart resumes where it stopped. Only one sync per store runs at
 * a time (conditional claim with a 30 minute lease).
 */
export async function syncShopifyStore(storeId: string, opts: { full?: boolean } = {}) {
  const now = new Date();
  const claimed = await db.shopifyStore.updateMany({
    where: { id: storeId, status: { in: ['CONNECTED', 'ERROR'] }, OR: [{ syncStatus: { not: 'RUNNING' } }, { syncStartedAt: { lt: new Date(now.getTime() - 30 * 60_000) } }] },
    data: { syncStatus: 'RUNNING', syncStartedAt: now },
  });
  if (!claimed.count) return { skipped: true as const };
  const store = await db.shopifyStore.findUniqueOrThrow({ where: { id: storeId } });
  const previous = (store.syncProgress ?? {}) as SyncProgress;
  const full = opts.full || !store.syncHighWater;
  // Resume an interrupted sync with its cursor; otherwise start a new window.
  const resuming = Boolean(store.syncCursor && previous.since);
  const since = resuming
    ? previous.since!
    : full
      ? new Date(now.getTime() - config.shopify.initialSyncDays * 86_400_000).toISOString()
      : new Date(store.syncHighWater!.getTime() - 10 * 60_000).toISOString(); // overlap guards against clock skew
  const progress: SyncProgress = resuming ? previous : { since, pages: 0, created: 0, updated: 0, withoutEmail: 0, stale: 0, full };
  let cursor = resuming ? store.syncCursor : null;
  let highWater = store.syncHighWater;
  try {
    for (let page = 0; page < 500; page++) {
      const data = await graphql<{ orders: { nodes: ShopifyOrderNode[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } }>(
        storeId,
        `query Orders($first: Int!, $after: String, $query: String) {
          orders(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {
            nodes { ${ORDER_FIELDS} }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        { first: 50, after: cursor, query: `updated_at:>='${since}'` },
      );
      for (const node of data.orders.nodes) {
        const r = await upsertShopifyOrder(store.orgId, node);
        const key = r === 'created' ? 'created' : r === 'updated' ? 'updated' : r === 'stale' ? 'stale' : 'withoutEmail';
        progress[key] = (progress[key] ?? 0) + 1;
        const u = new Date(node.updatedAt);
        if (!highWater || u > highWater) highWater = u;
      }
      progress.pages = (progress.pages ?? 0) + 1;
      cursor = data.orders.pageInfo.hasNextPage ? data.orders.pageInfo.endCursor : null;
      await db.shopifyStore.update({ where: { id: storeId }, data: { syncCursor: cursor, syncProgress: progress as object, syncHighWater: highWater } });
      if (!cursor) break;
    }
    await db.shopifyStore.update({
      where: { id: storeId },
      data: { syncStatus: 'SUCCEEDED', lastSyncAt: new Date(), syncCursor: null, syncHighWater: highWater ?? now, lastError: null, status: 'CONNECTED' },
    });
    if (full) await audit({ orgId: store.orgId, actorType: 'SYSTEM', action: 'integration.shopify_synced', data: { shop: store.shopDomain, ...progress } });
    // A successful sync proves the store's access works now: webhook topics that failed earlier
    // (e.g. before protected customer data access was approved) are retried instead of showing a
    // stale error. Throttled by webhookCheckedAt; never fails the sync.
    if (store.webhookError && (!store.webhookCheckedAt || Date.now() - store.webhookCheckedAt.getTime() > 5 * 60_000)) {
      await registerWebhooks(storeId).catch((e: unknown) => log.warn('Webhook re-registration failed', { storeId, error: errorMessage(e) }));
    }
    return { skipped: false as const, ...progress };
  } catch (error) {
    const message = errorMessage(error);
    const auth = error instanceof ProviderError && error.opts.auth;
    await db.shopifyStore.update({
      where: { id: storeId },
      data: { syncStatus: 'FAILED', lastError: message, lastErrorAt: new Date(), ...(auth ? {} : { status: 'ERROR' }) },
    });
    log.warn('Shopify sync failed', { storeId, error: message });
    throw error;
  }
}

/** Re-fetch one order from Shopify (authoritative) and upsert it. Used for webhooks and refund reconciliation. */
export async function refreshShopifyOrder(storeId: string, orderGid: string) {
  if (!/^gid:\/\/shopify\/Order\/\d{1,20}$/.test(orderGid)) throw new Error('Invalid Shopify order id');
  const store = await db.shopifyStore.findUniqueOrThrow({ where: { id: storeId } });
  const data = await graphql<{ order: ShopifyOrderNode | null }>(storeId, `query One($id: ID!) { order(id: $id) { ${ORDER_FIELDS} } }`, { id: orderGid });
  if (!data.order) return 'skipped' as const;
  return upsertShopifyOrder(store.orgId, data.order);
}

// ---- Webhook processing ------------------------------------------------------------------------

/** Processes a stored, verified webhook event. Idempotent: re-processing an event has no extra effect. */
export async function processShopifyWebhook(eventId: string) {
  const event = await db.webhookEvent.findUniqueOrThrow({ where: { id: eventId } });
  if (event.status === 'PROCESSED' || event.status === 'IGNORED') return event.status;
  await db.webhookEvent.update({ where: { id: event.id }, data: { attempts: { increment: 1 } } });
  const payload = event.payload as Record<string, unknown>;
  const store = event.shopDomain ? await db.shopifyStore.findFirst({ where: { shopDomain: event.shopDomain, orgId: event.orgId ?? undefined } }) : null;
  const finish = (status: 'PROCESSED' | 'IGNORED', error?: string) =>
    db.webhookEvent.update({ where: { id: event.id }, data: { status, processedAt: new Date(), error: error ?? null } }).then(() => status);
  try {
    switch (event.topic) {
      case 'orders/create':
      case 'orders/updated':
      case 'orders/cancelled':
      case 'orders/fulfilled':
      case 'orders/paid':
      case 'refunds/create': {
        if (!store || store.status === 'DISCONNECTED' || store.status === 'UNINSTALLED' || store.status === 'REVOKED') return finish('IGNORED', 'store not connected');
        // Never trust the payload body as the new state: fetch the current order from Shopify. This
        // makes out-of-order and duplicate deliveries converge to the latest state.
        const gid =
          event.topic === 'refunds/create'
            ? `gid://shopify/Order/${String(payload.order_id ?? '')}`
            : String(payload.admin_graphql_api_id ?? `gid://shopify/Order/${String(payload.id ?? '')}`);
        await refreshShopifyOrder(store.id, gid);
        return finish('PROCESSED');
      }
      case 'app/uninstalled': {
        if (!store) return finish('IGNORED', 'unknown store');
        await db.shopifyStore.update({
          where: { id: store.id },
          data: { status: 'UNINSTALLED', activeShopDomain: null, encryptedAccessToken: null, encryptedRefreshToken: null, disconnectedAt: new Date(), lastError: 'The app was uninstalled from the Shopify admin', lastErrorAt: new Date() },
        });
        await audit({ orgId: store.orgId, actorType: 'SYSTEM', action: 'integration.shopify_uninstalled', data: { shop: store.shopDomain } });
        return finish('PROCESSED');
      }
      case 'customers/data_request': {
        // OpsDesk stores only email, name, and order records for Shopify customers. Record the request
        // for the workspace administrator, who must respond to the merchant within 30 days.
        if (store) {
          const customer = (payload.customer ?? {}) as { id?: number; email?: string };
          const gid = customer.id ? `gid://shopify/Customer/${customer.id}` : null;
          const row = gid ? await db.customer.findUnique({ where: { orgId_shopifyCustomerId: { orgId: store.orgId, shopifyCustomerId: gid } } }) : null;
          await audit({ orgId: store.orgId, actorType: 'SYSTEM', action: 'integration.shopify_data_request', data: { shop: store.shopDomain, customerFound: Boolean(row), customerId: row?.id ?? null, ordersRequested: payload.orders_requested ?? [] } });
        }
        return finish('PROCESSED');
      }
      case 'customers/redact': {
        if (store) {
          const customer = (payload.customer ?? {}) as { id?: number };
          const gid = customer.id ? `gid://shopify/Customer/${customer.id}` : null;
          if (gid) await redactCustomer(store.orgId, gid);
        }
        return finish('PROCESSED');
      }
      case 'shop/redact': {
        if (store) {
          const rows = await db.customer.findMany({ where: { orgId: store.orgId, source: 'SHOPIFY', redactedAt: null }, select: { shopifyCustomerId: true } });
          for (const r of rows) if (r.shopifyCustomerId) await redactCustomer(store.orgId, r.shopifyCustomerId);
          await db.shopifyStore.update({ where: { id: store.id }, data: { encryptedAccessToken: null, encryptedRefreshToken: null, activeShopDomain: null, status: 'UNINSTALLED' } });
          await audit({ orgId: store.orgId, actorType: 'SYSTEM', action: 'integration.shopify_shop_redacted', data: { shop: store.shopDomain, customers: rows.length } });
        }
        return finish('PROCESSED');
      }
      default:
        return finish('IGNORED', 'unhandled topic');
    }
  } catch (error) {
    const message = errorMessage(error);
    await db.webhookEvent.update({ where: { id: event.id }, data: { status: 'FAILED', error: message } });
    throw error;
  }
}

/** Removes personal data of a Shopify customer: name and email are replaced; order records remain for accounting. */
export async function redactCustomer(orgId: string, shopifyCustomerId: string) {
  const c = await db.customer.findUnique({ where: { orgId_shopifyCustomerId: { orgId, shopifyCustomerId } } });
  if (!c || c.redactedAt) return false;
  await db.$transaction(async (tx) => {
    await tx.customer.update({ where: { id: c.id }, data: { name: 'Redacted customer', email: `redacted+${c.id}@redacted.invalid`, redactedAt: new Date() } });
    await tx.supportTicket.updateMany({ where: { orgId, customerId: c.id }, data: { customerEmail: `redacted+${c.id}@redacted.invalid`, body: '[redacted at the customer’s request]' } });
    await tx.inboundMessage.updateMany({ where: { orgId, fromEmail: c.email }, data: { fromEmail: `redacted+${c.id}@redacted.invalid`, fromName: null, bodyText: '[redacted]' } });
    await audit({ orgId, actorType: 'SYSTEM', action: 'integration.shopify_customer_redacted', data: { customerId: c.id } }, tx);
  });
  return true;
}

// ---- Refunds -----------------------------------------------------------------------------------

/** Deterministic UUID-shaped idempotency key derived from our refund's idempotency key. */
export function shopifyIdempotencyKey(key: string) {
  const h = createHash('sha256').update(key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export const refundNote = (refundId: string) => `OpsDesk refund ${refundId}`;

interface RefundState {
  order: {
    id: string;
    test: boolean;
    currencyCode: string;
    presentmentCurrencyCode: string;
    displayFinancialStatus: string | null;
    cancelledAt: string | null;
    totalRefundedSet: { shopMoney: { amount: string; currencyCode: string } };
    suggestedRefund: {
      amountSet: { shopMoney: { amount: string; currencyCode: string } };
      suggestedTransactions: { gateway: string | null; kind: string; amountSet: { shopMoney: { amount: string } }; parentTransaction: { id: string } | null }[];
    } | null;
    refunds: { id: string; note: string | null; totalRefundedSet: { shopMoney: { amount: string } }; transactions: { nodes: { id: string; status: string; kind: string }[] } }[];
  } | null;
}

export async function shopifyRefundState(storeId: string, orderGid: string) {
  const data = await graphql<RefundState>(
    storeId,
    `query RefundState($id: ID!) {
      order(id: $id) {
        id test currencyCode presentmentCurrencyCode displayFinancialStatus cancelledAt
        totalRefundedSet { shopMoney { amount currencyCode } }
        suggestedRefund(suggestFullRefund: true) {
          amountSet { shopMoney { amount currencyCode } }
          suggestedTransactions { gateway kind amountSet { shopMoney { amount } } parentTransaction { id } }
        }
        refunds(first: 50) { id note totalRefundedSet { shopMoney { amount } } transactions(first: 10) { nodes { id status kind } } }
      }
    }`,
    { id: orderGid },
  );
  if (!data.order) throw new ProviderError('Shopify order no longer exists', { status: 404 });
  return data.order;
}

export function refundOutcome(transactions: { status: string }[]): 'succeeded' | 'pending' | 'failed' {
  if (transactions.length && transactions.every((t) => t.status === 'SUCCESS')) return 'succeeded';
  if (transactions.some((t) => t.status === 'FAILURE' || t.status === 'ERROR')) return 'failed';
  return 'pending';
}
