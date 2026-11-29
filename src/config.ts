import './env.ts';

function int(name: string, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const raw = process.env[name];
  const n = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return n;
}

function oneOf<T extends string>(name: string, fallback: T, allowed: readonly T[]): T {
  const value = (process.env[name] || fallback) as T;
  if (!allowed.includes(value)) throw new Error(`${name} must be one of: ${allowed.join(', ')}`);
  return value;
}

function bool(name: string, fallback: boolean) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (raw !== 'true' && raw !== 'false') throw new Error(`${name} must be true or false`);
  return raw === 'true';
}

const isProduction = process.env.NODE_ENV === 'production';
/** Local fake provider endpoints for development/E2E only. Refused in production. */
const devOverride = (name: string) => {
  const v = process.env[name] || '';
  if (v && isProduction) throw new Error(`${name} is a development-only override and is refused in production`);
  return v;
};

const aiProvider = oneOf('AI_PROVIDER', 'mock', ['mock', 'openai', 'openrouter'] as const);
const paymentProvider = oneOf('PAYMENT_PROVIDER', 'mock', ['mock', 'stripe'] as const);

export const config = {
  env: process.env.NODE_ENV ?? 'development',
  isProduction,
  /** Public origin of this deployment (OAuth callbacks, webhooks). Must be HTTPS in production. */
  appUrl: (process.env.APP_URL || `http://localhost:${process.env.PORT || 4000}`).replace(/\/+$/, ''),
  port: int('PORT', 4000, 1, 65535),
  host: process.env.HOST || '127.0.0.1',
  // REDIS_URL, or REDIS_HOST + REDIS_PORT (how a Render Blueprint references a Key Value instance).
  redisUrl: process.env.REDIS_URL || (process.env.REDIS_HOST ? `redis://${process.env.REDIS_HOST}:${process.env.REDIS_PORT || 6379}` : 'redis://127.0.0.1:6380'),
  queuePrefix: process.env.QUEUE_PREFIX || 'opsdesk',
  /** Global hard kill switch. When false no agent work runs for any organization. */
  agentEnabled: process.env.AGENT_ENABLED !== 'false',
  ai: {
    provider: aiProvider,
    model: process.env.OPENAI_MODEL || 'gpt-4.1-mini',
    apiKey: process.env.OPENAI_API_KEY || '',
    openrouterApiKey: process.env.OPENROUTER_API_KEY || '',
    openrouterModel: process.env.OPENROUTER_MODEL || '',
    maxSteps: int('MAX_AGENT_STEPS', 12, 1, 50),
    maxToolCalls: int('MAX_TOOL_CALLS_PER_RUN', 25, 1, 200),
    timeoutMs: int('AGENT_TIMEOUT_MS', 60_000, 1_000, 15 * 60_000),
    requestRetries: int('OPENAI_MAX_RETRIES', 3, 0, 5),
    /** Delayed (BullMQ) retries after a provider 429 that outlasted the in-request retries. */
    rateLimitMaxRetries: int('AI_RATE_LIMIT_MAX_RETRIES', 6, 0, 50),
    /** Backoff base when the provider sends no Retry-After; doubles per retry, capped at 10 minutes. */
    rateLimitBaseDelayMs: int('AI_RATE_LIMIT_BASE_DELAY_MS', 15_000, 1, 600_000),
    sharedDailyRunLimit: int('SHARED_AI_RUNS_PER_ORG_DAY', 50, 1, 100_000),
  },
  /** Cost controls for the server-managed AI key. Counted per UTC day, persisted in usage_daily. */
  quotas: {
    orgDailyRequests: int('AI_ORG_DAILY_REQUESTS', 300, 1, 10_000_000),
    orgDailyTokens: int('AI_ORG_DAILY_TOKENS', 400_000, 1_000, 1_000_000_000),
    serverDailyRequests: int('AI_SERVER_DAILY_REQUESTS', 3_000, 1, 100_000_000),
    serverDailyTokens: int('AI_SERVER_DAILY_TOKENS', 4_000_000, 1_000, 10_000_000_000),
    maxConcurrentRunsPerOrg: int('MAX_CONCURRENT_RUNS_PER_ORG', 2, 1, 100),
    maxQueuedRunsPerOrg: int('MAX_QUEUED_RUNS_PER_ORG', 25, 1, 10_000),
  },
  shopify: {
    apiKey: process.env.SHOPIFY_API_KEY || '',
    apiSecret: process.env.SHOPIFY_API_SECRET || '',
    // Minimum: read orders (+ write for refunds) and customer identity on orders.
    scopes: (process.env.SHOPIFY_SCOPES || 'read_orders,write_orders,read_customers').split(',').map((s) => s.trim()).filter(Boolean),
    apiVersion: process.env.SHOPIFY_API_VERSION || '2026-10',
    initialSyncDays: int('SHOPIFY_INITIAL_SYNC_DAYS', 60, 1, 365),
    reconcileIntervalMs: int('SHOPIFY_RECONCILE_INTERVAL_MS', 15 * 60_000, 10_000, 86_400_000),
    /** DEV ONLY: send Admin API calls to this origin instead of https://{shop}. */
    adminOriginOverride: devOverride('SHOPIFY_ADMIN_ORIGIN_OVERRIDE'),
  },
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    /** projects/<project>/topics/<topic>. Optional: without it OpsDesk polls. */
    pubsubTopic: process.env.GMAIL_PUBSUB_TOPIC || '',
    pushAudience: process.env.GMAIL_PUSH_AUDIENCE || '',
    pushServiceAccount: process.env.GMAIL_PUSH_SERVICE_ACCOUNT || '',
    pollIntervalMs: int('GMAIL_POLL_INTERVAL_MS', 60_000, 5_000, 86_400_000),
    maxBackfillMessages: int('GMAIL_MAX_BACKFILL_MESSAGES', 50, 1, 500),
    /** DEV ONLY: base URL replacing accounts.google.com / oauth2.googleapis.com / gmail.googleapis.com. */
    apiOverride: devOverride('GOOGLE_API_OVERRIDE'),
  },
  worker: {
    attempts: int('WORKER_JOB_ATTEMPTS', 3, 1, 10),
    backoffMs: int('WORKER_BACKOFF_MS', 2_000, 1, 600_000),
    concurrency: int('WORKER_CONCURRENCY', 2, 1, 50),
    integrationConcurrency: int('INTEGRATION_WORKER_CONCURRENCY', 4, 1, 50),
    reconcileIntervalMs: int('RECONCILE_INTERVAL_MS', 15_000, 100, 3_600_000),
    /** A QUEUED run older than this that is not in Redis is considered a lost dispatch. */
    dispatchGraceMs: int('DISPATCH_GRACE_MS', 10_000, 0, 3_600_000),
  },
  /**
   * Feature flags, enforced by the API (not just the UI).
   * - shopify: when FEATURE_SHOPIFY is unset, Shopify is available exactly when the app credentials
   *   are configured. FEATURE_SHOPIFY=false is a server-wide off switch.
   * - payments: refund execution through Stripe and real-money (non-test) Shopify refunds. Refunds
   *   of Shopify TEST orders (development stores, bogus gateway) move no money and only need Shopify.
   */
  features: {
    shopify: bool('FEATURE_SHOPIFY', Boolean(process.env.SHOPIFY_API_KEY && process.env.SHOPIFY_API_SECRET)),
    payments: bool('FEATURE_PAYMENTS', false),
  },
  payments: {
    provider: paymentProvider,
    stripeSecretKey: process.env.STRIPE_SECRET_KEY || '',
    /** Server-side authorization for real-money refunds. Workspaces must also opt in. */
    allowLivePayments: bool('ALLOW_LIVE_PAYMENTS', false),
  },
  email: {
    from: process.env.EMAIL_FROM || 'support@opsdesk.local',
  },
  auth: {
    sessionTtlMs: int('SESSION_TTL_HOURS', 168, 1, 24 * 90) * 3_600_000,
    demoSessionTtlMs: 24 * 3_600_000,
    /** Secure cookies require HTTPS. Defaults on in production. */
    secureCookies: process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE === 'true' : process.env.NODE_ENV === 'production',
    /** Extra Origin hosts allowed for cookie-authenticated writes (comma separated, host:port). */
    allowedOriginHosts: (process.env.ALLOWED_ORIGIN_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean),
    loginMaxPerEmail: int('AUTH_LOGIN_MAX_PER_EMAIL', 8, 1, 10_000),
    loginMaxPerIp: int('AUTH_LOGIN_MAX_PER_IP', 50, 1, 100_000),
    registerMaxPerIp: int('AUTH_REGISTER_MAX_PER_IP', 10, 1, 100_000),
    demoMaxPerIp: int('AUTH_DEMO_MAX_PER_IP', 10, 1, 100_000),
    windowSec: int('AUTH_RATE_WINDOW_SEC', 900, 1, 86_400),
  },
  rules: {
    refundWindowDays: int('REFUND_WINDOW_DAYS', 30, 1, 365),
    maxAgentRefundCents: int('MAX_AGENT_REFUND_CENTS', 50_000, 1),
  },
};

export type Config = typeof config;

export type RealAiKind = 'OPENAI' | 'OPENROUTER';

/** Server-side availability only. No credential value is returned to the browser. */
export function configuredAiProviders(): { provider: RealAiKind; model: string }[] {
  const providers: { provider: RealAiKind; model: string }[] = [];
  if (config.ai.apiKey && config.ai.model) providers.push({ provider: 'OPENAI', model: config.ai.model });
  if (config.ai.openrouterApiKey && config.ai.openrouterModel) providers.push({ provider: 'OPENROUTER', model: config.ai.openrouterModel });
  return providers;
}

/** Only new authenticated workspaces inherit the sole configured real provider. */
export function defaultAiForWorkspace(isDemo: boolean): { aiProvider: RealAiKind | 'MOCK'; aiModel?: string } {
  if (isDemo) return { aiProvider: 'MOCK' };
  const providers = configuredAiProviders();
  if (providers.length === 1) return { aiProvider: providers[0]!.provider, aiModel: providers[0]!.model };
  const selected = providers.find((p) => p.provider.toLowerCase() === config.ai.provider);
  return selected ? { aiProvider: selected.provider, aiModel: selected.model } : { aiProvider: 'MOCK' };
}

/** Fail fast on configurations that would be unsafe or cannot work. */
export function assertRuntimeConfig() {
  if (config.ai.provider === 'openai' && !config.ai.apiKey) throw new Error('AI_PROVIDER=openai requires OPENAI_API_KEY');
  if (config.ai.provider === 'openrouter' && (!config.ai.openrouterApiKey || !config.ai.openrouterModel)) {
    throw new Error('AI_PROVIDER=openrouter requires OPENROUTER_API_KEY and OPENROUTER_MODEL');
  }
  if (config.ai.openrouterModel.startsWith('openrouter/')) {
    throw new Error('OPENROUTER_MODEL must be an explicit model id; routers such as openrouter/auto may select paid models');
  }
  // ALLOW_INSECURE_LOCAL_PRODUCTION exists only for the local docker compose profile (plain HTTP on localhost).
  const localCompose = process.env.ALLOW_INSECURE_LOCAL_PRODUCTION === 'true' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(config.appUrl);
  if (config.isProduction && !localCompose) {
    if (!config.appUrl.startsWith('https://')) throw new Error('APP_URL must be an https:// URL in production (OAuth callbacks and webhooks)');
    if (!process.env.ENCRYPTION_KEY) throw new Error('ENCRYPTION_KEY is required in production');
    if (!config.auth.secureCookies) throw new Error('COOKIE_SECURE must not be false in production');
  }
  if (Boolean(config.shopify.apiKey) !== Boolean(config.shopify.apiSecret)) throw new Error('SHOPIFY_API_KEY and SHOPIFY_API_SECRET must be set together');
  if (Boolean(config.google.clientId) !== Boolean(config.google.clientSecret)) throw new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together');
  if (config.google.pubsubTopic && !/^projects\/[a-z][a-z0-9-]{4,29}\/topics\/[A-Za-z][\w.~+%-]{2,254}$/.test(config.google.pubsubTopic)) {
    throw new Error('GMAIL_PUBSUB_TOPIC must look like projects/<project-id>/topics/<topic>');
  }
  if (config.google.pubsubTopic && (!config.google.pushAudience || !config.google.pushServiceAccount)) {
    throw new Error('GMAIL_PUBSUB_TOPIC requires GMAIL_PUSH_AUDIENCE and GMAIL_PUSH_SERVICE_ACCOUNT to authenticate push requests');
  }
  if (!/^\d{4}-(01|04|07|10)$/.test(config.shopify.apiVersion)) throw new Error('SHOPIFY_API_VERSION must look like 2026-10');
  if (config.payments.allowLivePayments && !config.features.payments) throw new Error('ALLOW_LIVE_PAYMENTS requires FEATURE_PAYMENTS=true');
  if (config.payments.provider === 'stripe' && !config.payments.stripeSecretKey.startsWith('sk_test_')) {
    throw new Error('PAYMENT_PROVIDER=stripe requires a Stripe TEST secret key (sk_test_...). Live keys are refused.');
  }
}

/** A description of the configuration that is safe to log: never includes secrets. */
export function describeConfig() {
  return {
    env: config.env,
    aiProvider: config.ai.provider === 'mock' ? 'mock (deterministic, no API calls)' : `${config.ai.provider} (${config.ai.provider === 'openrouter' ? config.ai.openrouterModel : config.ai.model})`,
    openaiKeyConfigured: Boolean(config.ai.apiKey),
    openrouterKeyConfigured: Boolean(config.ai.openrouterApiKey),
    paymentProvider: config.payments.provider === 'mock' ? 'mock (simulated)' : 'stripe (test mode)',
    emailProvider: 'gmail per workspace when connected; otherwise simulated (stored locally)',
    shopifyConfigured: Boolean(config.shopify.apiKey),
    googleConfigured: Boolean(config.google.clientId),
    gmailPush: Boolean(config.google.pubsubTopic),
    livePaymentsAllowed: config.payments.allowLivePayments,
    appUrl: config.appUrl,
    agentEnabled: config.agentEnabled,
    maxSteps: config.ai.maxSteps,
    timeoutMs: config.ai.timeoutMs,
  };
}
