// Environment for the test suite. Integration tests use the real PostgreSQL and Redis from
// compose.yaml, isolated from application data: a separate Postgres schema and a separate
// Redis DB + queue prefix. External paid services (OpenAI, Stripe, email) are always mocked.
export const testEnv: Record<string, string> = {
  NODE_ENV: 'test',
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgresql://opsdesk:opsdesk_dev_password@127.0.0.1:5433/opsdesk',
  DATABASE_SCHEMA: 'opsdesk_test',
  REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6380/1',
  QUEUE_PREFIX: 'opsdesk-test',
  AI_PROVIDER: 'mock',
  OPENAI_API_KEY: '',
  OPENROUTER_API_KEY: '',
  OPENROUTER_MODEL: '',
  PAYMENT_PROVIDER: 'mock',
  STRIPE_SECRET_KEY: '',
  AGENT_ENABLED: 'true',
  AGENT_TIMEOUT_MS: '5000',
  MAX_AGENT_STEPS: '12',
  WORKER_JOB_ATTEMPTS: '3',
  WORKER_BACKOFF_MS: '50',
  DISPATCH_GRACE_MS: '0',
  RECONCILE_INTERVAL_MS: '3600000',
  // Test-only key; never used outside the test schema.
  ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  AUTH_LOGIN_MAX_PER_EMAIL: '1000',
  AUTH_LOGIN_MAX_PER_IP: '100000',
  AUTH_REGISTER_MAX_PER_IP: '100000',
  AUTH_DEMO_MAX_PER_IP: '100000',
  // Launch flags are off in production by default; the suite exercises the full integrations.
  FEATURE_SHOPIFY: 'true',
  FEATURE_PAYMENTS: 'true',
  // Fake integration app credentials: every Shopify/Google request goes to in-memory fakes.
  APP_URL: 'http://127.0.0.1:4999',
  SHOPIFY_API_KEY: 'test-shopify-client-id',
  SHOPIFY_API_SECRET: 'test-shopify-client-secret',
  GOOGLE_CLIENT_ID: 'test-google-client-id.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'test-google-client-secret',
  GMAIL_PUBSUB_TOPIC: '',
  ALLOW_LIVE_PAYMENTS: 'false',
  MAX_CONCURRENT_RUNS_PER_ORG: '2',
  MAX_QUEUED_RUNS_PER_ORG: '25',
};
