-- Additive and non-destructive.
-- refunds.recoveries: human-requested retries of a definitively failed refund (after reconciliation).
-- agent_runs.rateLimitRetries: bounded count of provider 429 delays taken by a run.
-- shopify_stores.webhookCheckedAt: last webhook registration attempt, for automatic re-registration.
ALTER TABLE "refunds" ADD COLUMN "recoveries" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "agent_runs" ADD COLUMN "rateLimitRetries" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "shopify_stores" ADD COLUMN "webhookCheckedAt" TIMESTAMP(3);
