// Per-workspace configuration: business policies, agent limits, and which AI / payment
// providers a workspace uses. Everything here is enforced by the backend.

import { aiProviderOverride, mockProvider, openAiProvider, openRouterProvider, type AiProvider } from './ai.ts';
import { config } from './config.ts';
import { db, type Order, type Organization } from './db.ts';
import type { IntegrationProvider } from './generated/prisma/enums.ts';
import { mockPayments, paymentProviderOverride, shopifyPayments, stripePayments, type ExecutionMode, type PaymentProvider } from './integrations/payments.ts';
import { decryptSecret } from './secrets.ts';

/** A configuration problem that retrying will not fix (e.g. a missing API key). */
export class ConfigurationError extends Error {}

export type OrgSettings = Pick<
  Organization,
  'refundWindowDays' | 'maxAgentRefundCents' | 'allowCancellations' | 'maxAgentSteps' | 'maxToolCallsPerRun' | 'agentTimeoutMs' | 'aiProvider' | 'aiModel' | 'paymentProvider'
>;

export const ruleOptions = (org: Pick<Organization, 'refundWindowDays' | 'maxAgentRefundCents'>) => ({
  refundWindowDays: org.refundWindowDays,
  maxAgentRefundCents: org.maxAgentRefundCents,
});

export async function integrationSecret(orgId: string, provider: IntegrationProvider): Promise<string | null> {
  const row = await db.orgIntegration.findUnique({ where: { orgId_provider: { orgId, provider } } });
  if (!row || row.status === 'FAILED') return null;
  return decryptSecret(row.encryptedSecret);
}

export async function aiProviderForOrg(org: Pick<Organization, 'id' | 'aiProvider' | 'aiModel' | 'isDemo'>): Promise<AiProvider> {
  const override = aiProviderOverride();
  if (override) return override;
  if (org.aiProvider === 'MOCK') return mockProvider();
  // Public demo workspaces must never spend a real provider key. Fail loudly; never degrade to mock.
  if (org.isDemo) throw new ConfigurationError('Demo workspaces can only use simulated AI');
  if (org.aiModel.startsWith('openrouter/')) throw new ConfigurationError('OpenRouter routers may select paid models; configure an explicit model id');
  if (org.aiProvider === 'OPENROUTER') {
    const apiKey = (await integrationSecret(org.id, 'OPENROUTER')) ?? config.ai.openrouterApiKey;
    if (!apiKey) throw new ConfigurationError('OpenRouter is selected for this workspace but no API key is configured');
    if (!org.aiModel) throw new ConfigurationError('OpenRouter is selected but no model is configured');
    return openRouterProvider({ apiKey, model: org.aiModel, maxRetries: config.ai.requestRetries, timeoutMs: config.ai.timeoutMs });
  }
  const apiKey = (await integrationSecret(org.id, 'OPENAI')) ?? config.ai.apiKey;
  if (!apiKey) throw new ConfigurationError('OpenAI is selected for this workspace but no API key is configured');
  return openAiProvider({ apiKey, model: org.aiModel, maxRetries: config.ai.requestRetries, timeoutMs: config.ai.timeoutMs });
}

export async function paymentProviderForOrg(org: Pick<Organization, 'id' | 'paymentProvider'>): Promise<PaymentProvider> {
  const override = paymentProviderOverride();
  if (override) return override;
  if (org.paymentProvider === 'MOCK') return mockPayments;
  const key = (await integrationSecret(org.id, 'STRIPE')) ?? config.payments.stripeSecretKey;
  if (!key) throw new ConfigurationError('Stripe is selected for this workspace but no test key is configured');
  return stripePayments(key);
}

type RefundOrder = Pick<Order, 'source' | 'test' | 'externalId'>;
type RefundOrg = Pick<Organization, 'id' | 'paymentProvider' | 'isDemo' | 'livePaymentsEnabled'>;

/** Real-money refunds need BOTH the server (ALLOW_LIVE_PAYMENTS) and a workspace administrator to opt in. */
export function livePaymentsAllowed(org: Pick<Organization, 'isDemo' | 'livePaymentsEnabled'>) {
  return config.payments.allowLivePayments && org.livePaymentsEnabled && !org.isDemo;
}

/** How a refund for this order would execute, without making any request. */
export const PAYMENTS_COMING_SOON = 'Automated refund execution for this order is not enabled on this server; a teammate must refund it manually.';
export const LIVE_REFUNDS_DISABLED = 'Real-money refunds are disabled on this server; a teammate must refund this order in Shopify. Only Shopify test orders can be refunded automatically.';

export function refundExecutionMode(org: RefundOrg, order: RefundOrder): { mode: ExecutionMode; allowed: boolean; reason?: string } {
  if (order.source === 'SHOPIFY') {
    const mode = order.test ? 'shopify_test' : 'shopify_live';
    if (org.isDemo) return { mode, allowed: false, reason: 'Demo workspaces cannot execute Shopify refunds' };
    if (!config.features.shopify) return { mode, allowed: false, reason: 'The Shopify integration is disabled on this server; a teammate must refund this order in Shopify.' };
    // Test orders (development stores, bogus gateway / test mode) move no money. Shopify reports
    // `test` and the preflight re-checks it at execution time.
    if (order.test) return { mode: 'shopify_test', allowed: true };
    if (!config.features.payments) return { mode, allowed: false, reason: LIVE_REFUNDS_DISABLED };
  }
  if (!config.features.payments && !org.isDemo && org.paymentProvider === 'STRIPE') {
    return { mode: 'stripe_test', allowed: false, reason: PAYMENTS_COMING_SOON };
  }
  if (order.source === 'SHOPIFY') {
    return livePaymentsAllowed(org)
      ? { mode: 'shopify_live', allowed: true }
      : {
          mode: 'shopify_live',
          allowed: false,
          reason: config.payments.allowLivePayments
            ? 'Live refunds are disabled for this workspace. An administrator can enable them in Settings → Agent.'
            : 'Live refunds are disabled on this server (ALLOW_LIVE_PAYMENTS is not set).',
        };
  }
  return { mode: org.paymentProvider === 'STRIPE' ? 'stripe_test' : 'simulated', allowed: true };
}

/** The authoritative refund provider for an order. Shopify orders are never refunded through Stripe. */
export async function paymentProviderForOrder(org: RefundOrg, order: RefundOrder): Promise<PaymentProvider> {
  const override = paymentProviderOverride();
  if (override) return override;
  const decision = refundExecutionMode(org, order);
  if (!decision.allowed) throw new ConfigurationError(decision.reason!);
  if (order.source === 'SHOPIFY') {
    const store = await db.shopifyStore.findUnique({ where: { orgId: org.id } });
    if (!store || (store.status !== 'CONNECTED' && store.status !== 'ERROR')) throw new ConfigurationError('The Shopify store is not connected; reconnect it in Integrations');
    if (!store.scopes.split(',').includes('write_orders')) throw new ConfigurationError('The Shopify connection lacks the write_orders permission needed for refunds; reconnect the store');
    return shopifyPayments(store.id, decision.mode as 'shopify_test' | 'shopify_live');
  }
  return paymentProviderForOrg(org);
}

/** Display names stored on each run, so simulated output is never mistaken for real AI output. */
export const runProviderLabel = (org: Pick<Organization, 'aiProvider' | 'aiModel'>) =>
  org.aiProvider === 'MOCK' ? { aiProvider: 'mock', model: 'mock-deterministic-v1' } : { aiProvider: org.aiProvider.toLowerCase(), model: org.aiModel };
