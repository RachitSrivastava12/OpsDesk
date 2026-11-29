// Refund providers. Each order has exactly one authoritative provider:
//   - SAMPLE orders: the workspace's payment provider (simulated, or Stripe TEST mode for orders with
//     a Stripe PaymentIntent).
//   - SHOPIFY orders: Shopify's refundCreate. Never refunded independently through Stripe.
//
// Outcomes are explicit: succeeded / pending (accepted, not yet confirmed) / failed (definitive).
// A ProviderError with `ambiguous` means the request may have been processed: callers record the
// refund as UNKNOWN and reconcile with `lookup` before trying again.

import Stripe from 'stripe';
import { fromMinorUnits, toMinorUnits } from '../money.ts';
import { ProviderError } from './http.ts';
import { graphql, refundNote, refundOutcome, shopifyIdempotencyKey, shopifyRefundState } from './shopify.ts';

export type ExecutionMode = 'simulated' | 'stripe_test' | 'shopify_test' | 'shopify_live';

export interface RefundRequest {
  /** Our refund row id (written into provider metadata/notes for reconciliation). */
  refundId?: string;
  amountCents: number;
  currency: string;
  paymentIntentId: string | null;
  /** Stable per refund. Providers must return the same refund when called twice with the same key. */
  idempotencyKey: string;
  /** Shopify order GID for Shopify-originated orders. */
  externalOrderId?: string | null;
}

export interface RefundResult {
  providerRefundId: string;
  status: 'succeeded' | 'pending' | 'failed';
  providerStatus?: string;
  /** Sanitized: identifiers and statuses only. */
  response?: Record<string, unknown>;
  error?: string;
}

export interface PaymentProvider {
  name: 'mock' | 'stripe' | 'shopify';
  mode: ExecutionMode;
  refund(request: RefundRequest): Promise<RefundResult>;
  /** Find the outcome of a previously dispatched refund. null = provider has no record of it. */
  lookup?(request: RefundRequest): Promise<RefundResult | null>;
  /**
   * Strictly read-only: what the provider recorded for this refund (null = nothing). Unlike
   * `lookup`, it never sends a payment request. Used before a human-requested retry of a failed refund.
   */
  inspect?(request: RefundRequest): Promise<RefundResult | null>;
  /** Validates the provider-side state right before execution (amount, currency, refundable balance). */
  preflight?(request: RefundRequest): Promise<void>;
}

/** Simulated payments. Deterministic and idempotent by construction: the refund id derives from the key. */
export const mockPayments: PaymentProvider = {
  name: 'mock',
  mode: 'simulated',
  async refund(request) {
    if (request.amountCents <= 0) throw new Error('Refund amount must be positive');
    return { providerRefundId: `mock_re_${request.idempotencyKey}`, status: 'succeeded', providerStatus: 'simulated' };
  },
  async lookup(request) {
    return { providerRefundId: `mock_re_${request.idempotencyKey}`, status: 'succeeded', providerStatus: 'simulated' };
  },
  // Simulated refunds never fail after dispatch, so a failed simulated refund moved no (fake) money.
  async inspect() {
    return null;
  },
};

type StripeRefunds = Pick<Stripe['refunds'], 'create'> & Partial<Pick<Stripe['refunds'], 'list'>>;

function stripeStatus(refund: Stripe.Refund): RefundResult {
  const status = refund.status === 'succeeded' ? 'succeeded' : refund.status === 'failed' || refund.status === 'canceled' ? 'failed' : 'pending';
  return { providerRefundId: refund.id, status, providerStatus: refund.status ?? 'unknown', response: { id: refund.id, status: refund.status, amount: refund.amount, currency: refund.currency } };
}

function classifyStripe(error: unknown): never {
  const e = error as { type?: string; statusCode?: number; message?: string };
  const msg = `Stripe: ${String(e.message ?? error).slice(0, 200)}`;
  if (e.type === 'StripeConnectionError' || e.type === 'StripeAPIError' || (e.statusCode ?? 0) >= 500) throw new ProviderError(msg, { ambiguous: true, retryable: true, status: e.statusCode });
  if (e.type === 'StripeRateLimitError' || e.statusCode === 429) throw new ProviderError(msg, { retryable: true, status: 429 }); // rejected before processing
  if (e.type === 'StripeAuthenticationError' || e.type === 'StripePermissionError') throw new ProviderError(msg, { auth: true, status: e.statusCode });
  throw new ProviderError(msg, { status: e.statusCode });
}

/** Stripe refunds in TEST mode only. Live keys are refused before any request is made. */
export function stripePayments(secretKey: string, refunds?: StripeRefunds): PaymentProvider {
  if (!secretKey.startsWith('sk_test_')) throw new Error('Only Stripe test-mode keys (sk_test_...) are accepted');
  const api: StripeRefunds = refunds ?? new Stripe(secretKey, { maxNetworkRetries: 2, timeout: 20_000 }).refunds;
  const create = async (request: RefundRequest) => {
    if (!request.paymentIntentId) throw new ProviderError('Order has no Stripe PaymentIntent; cannot refund through Stripe');
    try {
      const refund = await api.create(
        { payment_intent: request.paymentIntentId, amount: request.amountCents, metadata: { source: 'opsdesk', opsdesk_refund_id: request.refundId ?? '' } },
        { idempotencyKey: request.idempotencyKey },
      );
      return stripeStatus(refund);
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      classifyStripe(error);
    }
  };
  const inspect = async (request: RefundRequest): Promise<RefundResult | null> => {
    if (!api.list) throw new ProviderError('Stripe refunds cannot be listed; check the refund in the Stripe dashboard');
    if (!request.paymentIntentId || !request.refundId) return null;
    try {
      const page = await api.list({ payment_intent: request.paymentIntentId, limit: 100 });
      const hit = page.data.find((r) => r.metadata?.opsdesk_refund_id === request.refundId);
      return hit ? stripeStatus(hit) : null;
    } catch (error) {
      classifyStripe(error);
    }
  };
  return {
    name: 'stripe',
    mode: 'stripe_test',
    refund: create,
    inspect,
    async lookup(request) {
      // Stripe idempotency keys make a replay with the same key and parameters safe: it returns the
      // original refund instead of creating a second one (keys are kept for at least 24 hours).
      if (api.list && request.paymentIntentId && request.refundId) {
        try {
          const page = await api.list({ payment_intent: request.paymentIntentId, limit: 100 });
          const hit = page.data.find((r) => r.metadata?.opsdesk_refund_id === request.refundId);
          if (hit) return stripeStatus(hit);
        } catch (error) {
          classifyStripe(error);
        }
      }
      return create(request);
    },
  };
}

const IDEMPOTENCY_CONFLICT = /IDEMPOTENCY_(CONCURRENT_REQUEST|KEY_PARAMETER_MISMATCH)/;
const IN_PROGRESS_MESSAGE = /currently in progress|still (being )?process/i;

/** Shopify refundCreate (full refund of the order's suggested transactions) with an idempotency key. */
export function shopifyPayments(storeId: string, mode: 'shopify_test' | 'shopify_live'): PaymentProvider {
  const find = async (request: RefundRequest): Promise<RefundResult | null> => {
    const order = await shopifyRefundState(storeId, request.externalOrderId!);
    const ours = order.refunds.find((r) => r.note?.includes(refundNote(request.refundId ?? '')));
    if (!ours) return null;
    const txs = ours.transactions.nodes;
    return { providerRefundId: ours.id, status: refundOutcome(txs), providerStatus: txs.map((t) => t.status).join(',') || 'none', response: { id: ours.id, transactions: txs } };
  };
  return {
    name: 'shopify',
    mode,
    async preflight(request) {
      if (!request.externalOrderId) throw new ProviderError('Order is not linked to a Shopify order');
      const order = await shopifyRefundState(storeId, request.externalOrderId);
      if (order.cancelledAt) throw new ProviderError('The Shopify order is cancelled');
      if (order.presentmentCurrencyCode !== order.currencyCode) throw new ProviderError('Multi-currency Shopify orders are not supported for automated refunds');
      if (order.currencyCode.toLowerCase() !== request.currency.toLowerCase()) throw new ProviderError('Order currency changed since approval');
      if (order.test !== (mode === 'shopify_test')) throw new ProviderError('Order test mode changed since approval');
      const refunded = toMinorUnits(order.totalRefundedSet.shopMoney.amount, order.currencyCode);
      if (refunded > 0) throw new ProviderError('The order already has refunds in Shopify; partial refunds are not supported');
      if (order.displayFinancialStatus !== 'PAID') throw new ProviderError(`The Shopify order is ${String(order.displayFinancialStatus).toLowerCase()}, not paid`);
      const suggested = order.suggestedRefund;
      if (!suggested?.suggestedTransactions.length) throw new ProviderError('Shopify has no refundable payment for this order');
      const amount = toMinorUnits(suggested.amountSet.shopMoney.amount, order.currencyCode);
      if (amount !== request.amountCents) throw new ProviderError(`Refundable balance (${fromMinorUnits(amount, order.currencyCode)}) no longer matches the approved amount`);
    },
    async refund(request) {
      if (!request.externalOrderId || !request.refundId) throw new ProviderError('Order is not linked to a Shopify order');
      // Reconcile first: if a previous attempt already created our refund, return it.
      const existing = await find(request);
      if (existing) return existing;
      const order = await shopifyRefundState(storeId, request.externalOrderId);
      const suggested = order.suggestedRefund;
      if (!suggested) throw new ProviderError('Shopify has no refundable payment for this order');
      const transactions = suggested.suggestedTransactions.map((t) => {
        if (!t.parentTransaction?.id || !t.gateway) throw new ProviderError('Shopify returned a refund suggestion without a parent transaction');
        return { orderId: order.id, parentId: t.parentTransaction.id, amount: t.amountSet.shopMoney.amount, gateway: t.gateway, kind: 'REFUND' };
      });
      const total = transactions.reduce((s, t) => s + toMinorUnits(t.amount, order.currencyCode), 0);
      if (total !== request.amountCents) throw new ProviderError('Shopify refund transactions do not add up to the approved amount');
      // RefundCreatePayload.userErrors is [UserError!]! and UserError has only `field` and `message`
      // (no `code`): selecting `code` fails GraphQL validation for the whole mutation.
      let data: { refundCreate: { refund: { id: string; transactions: { nodes: { id: string; status: string; kind: string }[] } } | null; userErrors: { field?: string[] | null; message: string }[] } };
      try {
        data = await graphql(
          storeId,
          `mutation Refund($input: RefundInput!) {
            refundCreate(input: $input) @idempotent(key: "${shopifyIdempotencyKey(request.idempotencyKey)}") {
              refund { id transactions(first: 10) { nodes { id status kind } } }
              userErrors { field message }
            }
          }`,
          { input: { orderId: order.id, note: refundNote(request.refundId), notify: false, transactions } },
          { mutation: true },
        );
      } catch (error) {
        // Idempotency conflicts are reported as top-level GraphQL errors (extensions.code): an earlier
        // request with this key may still be processed, so the outcome is unknown, not failed.
        if (error instanceof ProviderError && (IDEMPOTENCY_CONFLICT.test(error.opts.code ?? '') || IDEMPOTENCY_CONFLICT.test(error.message))) {
          throw new ProviderError(`Shopify is still processing this refund: ${error.message}`.slice(0, 300), { ambiguous: true, retryable: true, code: error.opts.code });
        }
        if (error instanceof ProviderError && (error.opts.ambiguous || error.opts.retryable)) throw new ProviderError(error.message, { ambiguous: true, retryable: true });
        throw error;
      }
      const r = data.refundCreate;
      const inFlight = r.userErrors.find((e) => IN_PROGRESS_MESSAGE.test(e.message));
      if (inFlight) throw new ProviderError(`Shopify is still processing this refund: ${inFlight.message}`.slice(0, 300), { ambiguous: true, retryable: true });
      if (r.userErrors.length || !r.refund) throw new ProviderError(`Shopify refused the refund: ${r.userErrors.map((e) => e.message).join('; ').slice(0, 300) || 'no refund returned'}`);
      const txs = r.refund.transactions.nodes;
      return { providerRefundId: r.refund.id, status: refundOutcome(txs), providerStatus: txs.map((t) => t.status).join(','), response: { id: r.refund.id, transactions: txs } };
    },
    lookup: find,
    inspect: find,
  };
}

let override: PaymentProvider | undefined;
/** Test hook: replace the payment provider for every workspace. */
export function setPaymentProvider(provider: PaymentProvider | undefined) {
  override = provider;
}
export const paymentProviderOverride = () => override;
