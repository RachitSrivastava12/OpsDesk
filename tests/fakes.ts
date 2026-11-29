// In-memory fakes of the Shopify Admin API and Google OAuth/Gmail API, served through the provider
// fetch hook. Automated tests never contact real providers and never move money.

import { createHmac } from 'node:crypto';
import type { ShopifyOrderNode } from '../src/integrations/shopify.ts';

type Handler = (url: URL, init: RequestInit) => Promise<Response | null> | Response | null;

export function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export function composeFetch(...handlers: Handler[]): typeof fetch {
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    for (const h of handlers) {
      const r = await h(url, init);
      if (r) return r;
    }
    throw new Error(`Unexpected external request in test: ${url.origin}${url.pathname}`);
  }) as typeof fetch;
}

// ---- Shopify ---------------------------------------------------------------------------------------

export function shopifyOrder(n: number, overrides: Partial<ShopifyOrderNode> = {}): ShopifyOrderNode {
  return {
    id: `gid://shopify/Order/${1000 + n}`,
    name: `#${1000 + n}`,
    createdAt: new Date(Date.now() - 5 * 86_400_000).toISOString(),
    updatedAt: new Date(Date.now() - 4 * 86_400_000 + n * 1000).toISOString(),
    processedAt: new Date(Date.now() - 5 * 86_400_000).toISOString(),
    cancelledAt: null,
    test: true,
    email: `buyer${n}@example.com`,
    displayFinancialStatus: 'PAID',
    displayFulfillmentStatus: 'FULFILLED',
    currencyCode: 'USD',
    presentmentCurrencyCode: 'USD',
    totalPriceSet: { shopMoney: { amount: '49.95', currencyCode: 'USD' } },
    totalRefundedSet: { shopMoney: { amount: '0.0', currencyCode: 'USD' } },
    customer: { id: `gid://shopify/Customer/${500 + n}`, firstName: 'Buyer', lastName: String(n), defaultEmailAddress: { emailAddress: `buyer${n}@example.com` } },
    lineItems: { nodes: [{ name: 'Trail Mug', sku: 'MUG-1', quantity: 2 }] },
    fulfillments: [{ createdAt: new Date(Date.now() - 4 * 86_400_000).toISOString(), deliveredAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), displayStatus: 'DELIVERED' }],
    ...overrides,
  };
}

export class FakeShopify {
  orders: ShopifyOrderNode[] = [];
  refunds: { id: string; orderId: string; note: string; amount: string; idempotencyKey: string; status: string }[] = [];
  refundCreateCalls = 0;
  graphqlCalls: string[] = [];
  tokenCalls: Record<string, string>[] = [];
  validTokens = new Set<string>();
  grantedScopes = 'read_orders,write_orders,read_customers';
  pageSize = 50;
  throttleNext = 0;
  failOrdersPage: number | null = null;
  /**
   * 'network' = throw after processing (ambiguous); '500' = 500 after processing;
   * 'network-before' = throw before anything was created; 'concurrent' = the refund is created but
   * Shopify answers IDEMPOTENCY_CONCURRENT_REQUEST (an earlier request with the key is in flight).
   */
  refundFailure: null | 'network' | '500' | 'network-before' | 'concurrent' | 'rejected' = null;
  /** Simulates an app without protected customer data access (Order.email / Order.customer). */
  protectedDataDenied = false;
  refreshRejects = false;
  webhookSubscriptions: string[] = [];
  /** Simulates an app whose protected customer data access is not approved yet: order/refund webhook topics are refused. */
  webhookProtectedDenied = false;
  webhookUri = '';
  private tokenSeq = 0;

  constructor(public shop = 'test-store.myshopify.com') {}

  issue() {
    const t = `shpat_fake${++this.tokenSeq}xxxxxxxxxx`;
    this.validTokens.add(t);
    return t;
  }

  handler: Handler = async (url, init) => {
    if (url.hostname !== this.shop) return null;
    if (url.pathname === '/admin/oauth/access_token') {
      const body = Object.fromEntries(new URLSearchParams(String(init.body)));
      this.tokenCalls.push(body);
      if (body.grant_type === 'refresh_token') {
        if (this.refreshRejects || !body.refresh_token?.startsWith('shprt_')) return json({ error: 'invalid_request' }, 401);
      } else if (body.code !== 'good-code') return json({ error: 'invalid_request' }, 400);
      return json({ access_token: this.issue(), scope: this.grantedScopes, expires_in: 3600, refresh_token: `shprt_fake${this.tokenSeq}yyyyyyyyyy`, refresh_token_expires_in: 7776000 });
    }
    if (/\/admin\/api\/[\d-]+\/graphql\.json$/.test(url.pathname)) {
      const token = (init.headers as Record<string, string>)['x-shopify-access-token'];
      if (!token || !this.validTokens.has(token)) return json({ errors: '[API] Invalid API key or access token' }, 401);
      const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Record<string, any> };
      const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? 'anonymous';
      this.graphqlCalls.push(op);
      if (this.throttleNext > 0) {
        this.throttleNext--;
        return json({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }], extensions: { cost: { requestedQueryCost: 10, throttleStatus: { currentlyAvailable: 0, restoreRate: 1000 } } } });
      }
      // Schema validation like Shopify's: UserError has only `field` and `message`.
      if (/userErrors\s*\{[^}]*\bcode\b/.test(query)) {
        return json({ errors: [{ message: "Field 'code' doesn't exist on type 'UserError'", extensions: { code: 'undefinedField', typeName: 'UserError', fieldName: 'code' } }] });
      }
      return this.graphql(op, query, variables);
    }
    return json({ errors: 'not found' }, 404);
  };

  private graphql(op: string, query: string, v: Record<string, any>): Response {
    switch (op) {
      case 'Orders': {
        if (this.protectedDataDenied) {
          return json({ data: null, errors: [{ message: 'This app is not approved to access the Customer object. See https://shopify.dev/docs/apps/launch/protected-customer-data for more details.', extensions: { code: 'ACCESS_DENIED' } }] });
        }
        const since = /updated_at:>='([^']+)'/.exec(v.query ?? '')?.[1];
        const all = this.orders.filter((o) => !since || o.updatedAt >= since).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
        const start = v.after ? Number(v.after.replace('cursor-', '')) : 0;
        const page = Math.floor(start / this.pageSize);
        if (this.failOrdersPage !== null && page === this.failOrdersPage) {
          this.failOrdersPage = null;
          return json({ errors: 'boom' }, 503);
        }
        const nodes = all.slice(start, start + this.pageSize);
        const next = start + nodes.length;
        return json({ data: { orders: { nodes, pageInfo: { hasNextPage: next < all.length, endCursor: next < all.length ? `cursor-${next}` : null } } } });
      }
      case 'One':
        return json({ data: { order: this.orders.find((o) => o.id === v.id) ?? null } });
      case 'RefundState': {
        const o = this.orders.find((x) => x.id === v.id);
        if (!o) return json({ data: { order: null } });
        const refunded = this.refunds.filter((r) => r.orderId === o.id);
        return json({
          data: {
            order: {
              id: o.id,
              test: o.test,
              currencyCode: o.currencyCode,
              presentmentCurrencyCode: o.presentmentCurrencyCode,
              displayFinancialStatus: o.displayFinancialStatus,
              cancelledAt: o.cancelledAt,
              totalRefundedSet: o.totalRefundedSet,
              suggestedRefund: refunded.length
                ? { amountSet: { shopMoney: { amount: '0.00', currencyCode: 'USD' } }, suggestedTransactions: [] }
                : {
                    amountSet: { shopMoney: { amount: o.totalPriceSet.shopMoney.amount, currencyCode: 'USD' } },
                    suggestedTransactions: [{ gateway: 'bogus', kind: 'SUGGESTED_REFUND', amountSet: { shopMoney: { amount: o.totalPriceSet.shopMoney.amount } }, parentTransaction: { id: `gid://shopify/OrderTransaction/${o.id.split('/').pop()}` } }],
                  },
              refunds: refunded.map((r) => ({ id: r.id, note: r.note, totalRefundedSet: { shopMoney: { amount: r.amount } }, transactions: { nodes: [{ id: `${r.id}-tx`, status: r.status, kind: 'REFUND' }] } })),
            },
          },
        });
      }
      case 'Refund': {
        this.refundCreateCalls++;
        // Like Shopify: the directive belongs on the refundCreate field, not on the operation.
        const key = /refundCreate\(input: \$input\)\s*@idempotent\(key: "([^"]+)"\)/.exec(query)?.[1];
        if (!key) return json({ errors: [{ message: 'Idempotency key required', extensions: { code: 'BAD_REQUEST' } }] });
        if (this.refundFailure === 'rejected') {
          // A definitive rejection before anything is created (e.g. a GraphQL validation error).
          this.refundFailure = null;
          return json({ errors: [{ message: "Field 'code' doesn't exist on type 'UserError'", extensions: { code: 'undefinedField' } }] });
        }
                if (this.refundFailure === 'network-before') {
          this.refundFailure = null;
          throw new TypeError('fetch failed: connect ECONNRESET');
        }
        const existing = this.refunds.find((r) => r.idempotencyKey === key);
        let refund = existing;
        if (!refund) {
          const input = v.input as { orderId: string; note: string; transactions: { amount: string }[] };
          const o = this.orders.find((x) => x.id === input.orderId)!;
          refund = { id: `gid://shopify/Refund/${this.refunds.length + 1}`, orderId: o.id, note: input.note, amount: input.transactions[0]!.amount, idempotencyKey: key, status: 'SUCCESS' };
          this.refunds.push(refund);
          o.displayFinancialStatus = 'REFUNDED';
          o.totalRefundedSet = { shopMoney: { amount: refund.amount, currencyCode: 'USD' } };
          o.updatedAt = new Date().toISOString();
        }
        if (this.refundFailure === 'network') {
          this.refundFailure = null;
          throw new TypeError('fetch failed: socket hang up');
        }
        if (this.refundFailure === '500') {
          this.refundFailure = null;
          return json({ errors: 'Internal error' }, 500);
        }
        if (this.refundFailure === 'concurrent') {
          this.refundFailure = null;
          // Shopify reports idempotency conflicts as top-level errors with extensions.code.
          return json({ data: null, errors: [{ message: 'This request is currently in progress, please try again.', extensions: { code: 'IDEMPOTENCY_CONCURRENT_REQUEST' } }] });
        }
        return json({ data: { refundCreate: { refund: { id: refund.id, transactions: { nodes: [{ id: `${refund.id}-tx`, status: refund.status, kind: 'REFUND' }] } }, userErrors: [] } } });
      }
      case 'Webhooks':
        return json({ data: { webhookSubscriptions: { nodes: this.webhookSubscriptions.map((topic, i) => ({ id: `gid://shopify/WebhookSubscription/${i + 1}`, topic, uri: this.webhookUri })) } } });
      case 'Subscribe': {
        if (this.webhookProtectedDenied && /^(ORDERS|REFUNDS)_/.test(v.topic)) {
          return json({ data: { webhookSubscriptionCreate: { webhookSubscription: null, userErrors: [{ field: ['webhookSubscription'], message: `You do not have permission to create or update webhooks with ${String(v.topic).toLowerCase().replace('_', '/')} topic. This topic contains protected customer data.` }] } } });
        }
        if (this.webhookSubscriptions.includes(v.topic)) return json({ data: { webhookSubscriptionCreate: { webhookSubscription: null, userErrors: [{ field: ['webhookSubscription', 'callbackUrl'], message: 'Address for this topic has already been taken' }] } } });
        this.webhookSubscriptions.push(v.topic);
        this.webhookUri = String(v.sub?.uri ?? '');
        return json({ data: { webhookSubscriptionCreate: { webhookSubscription: { id: `gid://shopify/WebhookSubscription/${this.webhookSubscriptions.length}` }, userErrors: [] } } });
      }
      default:
        if (/shop\s*\{\s*name/.test(query)) return json({ data: { shop: { name: 'Test Store' } } });
        return json({ errors: [{ message: `unknown op ${op}` }] });
    }
  }
}

export function signShopifyQuery(params: Record<string, string>, secret: string) {
  const message = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
  return { ...params, hmac: createHmac('sha256', secret).update(message).digest('hex') };
}

export const signWebhook = (body: string, secret: string) => createHmac('sha256', secret).update(body).digest('base64');

// ---- Google ------------------------------------------------------------------------------------------

export interface FakeMail {
  id: string;
  threadId: string;
  labelIds: string[];
  internalDate: string;
  headers: Record<string, string>;
  text?: string;
  html?: string;
  attachment?: boolean;
  historyId: number;
}

const enc = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

export class FakeGoogle {
  mailbox = 'support@shop.example';
  messages: FakeMail[] = [];
  historyId = 100;
  sent: { raw: string; threadId?: string; id: string }[] = [];
  tokenCalls: Record<string, string>[] = [];
  validTokens = new Set<string>();
  grantScopes = 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send';
  refreshInvalid = false;
  historyExpired = false;
  /** 'network' after accepting, '500' after accepting, '429' before accepting */
  sendFailure: null | 'network' | '500' | '429' = null;
  getCalls = 0;
  /** Query strings of messages.list / history.list calls, and bodies of users.watch calls. */
  listCalls: URLSearchParams[] = [];
  historyCalls: URLSearchParams[] = [];
  watchCalls: { labelIds?: string[]; labelFilterBehavior?: string; topicName?: string }[] = [];
  private seq = 0;

  issue() {
    const t = `ya29.fake${++this.seq}aaaaaaaaaaaa`;
    this.validTokens.add(t);
    return t;
  }

  add(m: Partial<FakeMail> & { from: string; subject: string; text?: string; html?: string }) {
    this.historyId += 1;
    const id = `m${this.messages.length + 1}`;
    const mail: FakeMail = {
      id,
      threadId: m.threadId ?? `t${this.messages.length + 1}`,
      labelIds: m.labelIds ?? ['INBOX', 'Label_support'],
      internalDate: m.internalDate ?? String(Date.now()),
      headers: {
        From: m.from,
        To: this.mailbox,
        Subject: m.subject,
        'Message-ID': `<${id}@mail.example>`,
        'Authentication-Results': `mx.google.com; dkim=pass header.i=@${m.from.split('@')[1]?.replace('>', '')}; dmarc=pass (p=REJECT) header.from=${m.from.split('@')[1]?.replace('>', '')}`,
        ...m.headers,
      },
      text: m.text,
      html: m.html,
      attachment: m.attachment,
      historyId: this.historyId,
    };
    this.messages.push(mail);
    return mail;
  }

  private payload(m: FakeMail) {
    const headers = Object.entries(m.headers).filter(([, v]) => v !== '').map(([name, value]) => ({ name, value }));
    const parts: unknown[] = [];
    if (m.text !== undefined) parts.push({ partId: '0', mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset="UTF-8"' }], body: { data: enc(m.text), size: m.text.length } });
    if (m.html !== undefined) parts.push({ partId: '1', mimeType: 'text/html', headers: [{ name: 'Content-Type', value: 'text/html; charset="UTF-8"' }], body: { data: enc(m.html), size: m.html.length } });
    if (m.attachment) parts.push({ partId: '2', mimeType: 'application/pdf', filename: 'invoice.pdf', body: { attachmentId: 'att1', size: 1000 } });
    return { mimeType: 'multipart/mixed', headers, parts };
  }

  handler: Handler = async (url, init) => {
    if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token') {
      const body = Object.fromEntries(new URLSearchParams(String(init.body)));
      this.tokenCalls.push(body);
      if (body.grant_type === 'refresh_token') {
        if (this.refreshInvalid) return json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400);
        return json({ access_token: this.issue(), expires_in: 3599, scope: this.grantScopes, token_type: 'Bearer' });
      }
      if (body.code !== 'good-code' || !body.code_verifier) return json({ error: 'invalid_grant' }, 400);
      return json({ access_token: this.issue(), expires_in: 3599, refresh_token: `1//fake-refresh-${this.seq}-abcdefghijklmnop`, scope: this.grantScopes, token_type: 'Bearer' });
    }
    if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/revoke') return json({});
    if (url.hostname !== 'gmail.googleapis.com') return null;
    const auth = String((init.headers as Record<string, string>).authorization ?? '').replace('Bearer ', '');
    if (!this.validTokens.has(auth)) return json({ error: { code: 401, errors: [{ reason: 'authError' }] } }, 401);
    const path = url.pathname.replace('/gmail/v1/users/me', '');
    if (path === '/profile') return json({ emailAddress: this.mailbox, historyId: String(this.historyId) });
    if (path === '/labels') return json({ labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }, { id: 'Label_support', name: 'Support', type: 'user' }] });
    if (path === '/messages' && (init.method ?? 'GET') === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      const rfc = /rfc822msgid:(\S+)/.exec(q)?.[1];
      if (rfc) {
        const hit = this.sent.find((s) => Buffer.from(s.raw, 'base64url').toString().includes(`<${rfc}>`));
        return json(hit ? { messages: [{ id: hit.id, threadId: hit.threadId ?? 'new' }] } : {});
      }
      this.listCalls.push(url.searchParams);
      const label = url.searchParams.get('labelIds');
      const after = Number(/after:(\d+)/.exec(q)?.[1] ?? 0) * 1000;
      const list = this.messages.filter((m) => (!label || m.labelIds.includes(label)) && Number(m.internalDate) >= after).reverse();
      return json({ messages: list.map((m) => ({ id: m.id, threadId: m.threadId })) });
    }
    const get = path === '/messages/send' ? null : /^\/messages\/([\w-]+)$/.exec(path);
    if (get) {
      this.getCalls++;
      const m = this.messages.find((x) => x.id === get[1]);
      return m ? json({ id: m.id, threadId: m.threadId, labelIds: m.labelIds, internalDate: m.internalDate, payload: this.payload(m) }) : json({ error: { code: 404 } }, 404);
    }
    if (path === '/history') {
      if (this.historyExpired) {
        this.historyExpired = false;
        return json({ error: { code: 404, message: 'Requested entity was not found.' } }, 404);
      }
      this.historyCalls.push(url.searchParams);
      const start = Number(url.searchParams.get('startHistoryId'));
      const label = url.searchParams.get('labelId');
      const added = this.messages.filter((m) => m.historyId > start && (!label || m.labelIds.includes(label)));
      return json({ history: added.map((m) => ({ id: String(m.historyId), messagesAdded: [{ message: { id: m.id, threadId: m.threadId } }] })), historyId: String(this.historyId) });
    }
    if (path === '/messages/send') {
      if (this.sendFailure === '429') {
        this.sendFailure = null;
        return json({ error: { code: 429, errors: [{ reason: 'rateLimitExceeded' }] } }, 429);
      }
      const body = JSON.parse(String(init.body)) as { raw: string; threadId?: string };
      const id = `sent${this.sent.length + 1}`;
      this.sent.push({ ...body, id });
      if (this.sendFailure === 'network') {
        this.sendFailure = null;
        throw new TypeError('fetch failed: ECONNRESET');
      }
      if (this.sendFailure === '500') {
        this.sendFailure = null;
        return json({ error: { code: 500, errors: [{ reason: 'backendError' }] } }, 500);
      }
      return json({ id, threadId: body.threadId ?? `t-new-${id}`, labelIds: ['SENT'] });
    }
    if (path === '/watch') this.watchCalls.push(JSON.parse(String(init.body)));
    if (path === '/watch') return json({ historyId: String(this.historyId), expiration: String(Date.now() + 7 * 86_400_000) });
    if (path === '/stop') return json({});
    return json({ error: { code: 404 } }, 404);
  };
}
