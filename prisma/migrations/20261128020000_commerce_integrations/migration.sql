-- Shopify, Gmail, outbox, refund reconciliation, identity and usage tracking.
-- Purely additive: new enums/values, nullable or defaulted columns, new tables and indexes.
-- No existing column, row or constraint is changed or removed.


-- CreateEnum
CREATE TYPE "TicketSource" AS ENUM ('FORM', 'MANUAL', 'GMAIL', 'DEMO');

-- CreateEnum
CREATE TYPE "IdentityStatus" AS ENUM ('UNVERIFIED', 'VERIFIED_EMAIL', 'OPERATOR_VERIFIED', 'SAMPLE');

-- CreateEnum
CREATE TYPE "DataSource" AS ENUM ('SAMPLE', 'SHOPIFY');

-- CreateEnum
CREATE TYPE "ConnectionStatus" AS ENUM ('PENDING', 'CONNECTED', 'ERROR', 'REVOKED', 'DISCONNECTED', 'UNINSTALLED');

-- CreateEnum
CREATE TYPE "SyncStatus" AS ENUM ('IDLE', 'RUNNING', 'SUCCEEDED', 'FAILED');

-- CreateEnum
CREATE TYPE "WebhookEventStatus" AS ENUM ('RECEIVED', 'PROCESSED', 'FAILED', 'IGNORED');

-- CreateEnum
CREATE TYPE "InboundStatus" AS ENUM ('TICKET_CREATED', 'APPENDED', 'IGNORED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "EmailStatus" ADD VALUE 'QUEUED';
ALTER TYPE "EmailStatus" ADD VALUE 'SENDING';
ALTER TYPE "EmailStatus" ADD VALUE 'SIMULATED';
ALTER TYPE "EmailStatus" ADD VALUE 'UNKNOWN';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "RefundStatus" ADD VALUE 'SUBMITTING';
ALTER TYPE "RefundStatus" ADD VALUE 'PROCESSING';
ALTER TYPE "RefundStatus" ADD VALUE 'UNKNOWN';

-- AlterTable
ALTER TABLE "customers" ADD COLUMN     "redactedAt" TIMESTAMP(3),
ADD COLUMN     "shopifyCustomerId" TEXT,
ADD COLUMN     "source" "DataSource" NOT NULL DEFAULT 'SAMPLE';

-- AlterTable
ALTER TABLE "email_messages" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "from" TEXT,
ADD COLUMN     "gmailThreadId" TEXT,
ADD COLUMN     "inReplyTo" TEXT,
ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'AGENT',
ADD COLUMN     "lastError" TEXT,
ADD COLUMN     "nextAttemptAt" TIMESTAMP(3),
ADD COLUMN     "references" TEXT,
ADD COLUMN     "rfcMessageId" TEXT,
ADD COLUMN     "sentAt" TIMESTAMP(3),
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "externalId" TEXT,
ADD COLUMN     "externalName" TEXT,
ADD COLUMN     "externalUpdatedAt" TIMESTAMP(3),
ADD COLUMN     "financialStatus" TEXT,
ADD COLUMN     "fulfillmentStatus" TEXT,
ADD COLUMN     "refundedCents" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "source" "DataSource" NOT NULL DEFAULT 'SAMPLE',
ADD COLUMN     "syncedAt" TIMESTAMP(3),
ADD COLUMN     "test" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "organizations" ADD COLUMN     "emailAutomationEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "livePaymentsEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "livePaymentsEnabledAt" TIMESTAMP(3),
ADD COLUMN     "livePaymentsEnabledById" TEXT;

-- AlterTable
ALTER TABLE "refunds" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "executionMode" TEXT,
ADD COLUMN     "lastAttemptAt" TIMESTAMP(3),
ADD COLUMN     "providerResponse" JSONB,
ADD COLUMN     "providerStatus" TEXT,
ADD COLUMN     "reconciledAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "support_tickets" ADD COLUMN     "gmailThreadId" TEXT,
ADD COLUMN     "identity" "IdentityStatus" NOT NULL DEFAULT 'UNVERIFIED',
ADD COLUMN     "identityNote" TEXT,
ADD COLUMN     "lastInboundAt" TIMESTAMP(3),
ADD COLUMN     "source" "TicketSource" NOT NULL DEFAULT 'MANUAL';

-- CreateTable
CREATE TABLE "shopify_stores" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "shopDomain" TEXT NOT NULL,
    "activeShopDomain" TEXT,
    "shopName" TEXT,
    "status" "ConnectionStatus" NOT NULL DEFAULT 'PENDING',
    "scopes" TEXT NOT NULL DEFAULT '',
    "encryptedAccessToken" TEXT,
    "encryptedRefreshToken" TEXT,
    "accessTokenExpiresAt" TIMESTAMP(3),
    "refreshTokenExpiresAt" TIMESTAMP(3),
    "webhooksRegisteredAt" TIMESTAMP(3),
    "webhookError" TEXT,
    "syncStatus" "SyncStatus" NOT NULL DEFAULT 'IDLE',
    "syncCursor" TEXT,
    "syncProgress" JSONB NOT NULL DEFAULT '{}',
    "syncStartedAt" TIMESTAMP(3),
    "lastSyncAt" TIMESTAMP(3),
    "syncHighWater" TIMESTAMP(3),
    "lastError" TEXT,
    "lastErrorAt" TIMESTAMP(3),
    "connectedAt" TIMESTAMP(3),
    "disconnectedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shopify_stores_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gmail_accounts" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "emailAddress" TEXT NOT NULL,
    "activeEmailAddress" TEXT,
    "status" "ConnectionStatus" NOT NULL DEFAULT 'PENDING',
    "scopes" TEXT NOT NULL DEFAULT '',
    "encryptedRefreshToken" TEXT,
    "encryptedAccessToken" TEXT,
    "accessTokenExpiresAt" TIMESTAMP(3),
    "labelId" TEXT,
    "labelName" TEXT,
    "backfillDays" INTEGER NOT NULL DEFAULT 2,
    "historyId" TEXT,
    "watchExpiresAt" TIMESTAMP(3),
    "watchError" TEXT,
    "syncStatus" "SyncStatus" NOT NULL DEFAULT 'IDLE',
    "lastSyncAt" TIMESTAMP(3),
    "lastError" TEXT,
    "lastErrorAt" TIMESTAMP(3),
    "ingestedCount" INTEGER NOT NULL DEFAULT 0,
    "connectedAt" TIMESTAMP(3),
    "disconnectedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "gmail_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "oauth_states" (
    "id" TEXT NOT NULL,
    "stateHash" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "shopDomain" TEXT,
    "encryptedVerifier" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "oauth_states_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_events" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "orgId" TEXT,
    "topic" TEXT NOT NULL,
    "shopDomain" TEXT,
    "payload" JSONB NOT NULL,
    "status" "WebhookEventStatus" NOT NULL DEFAULT 'RECEIVED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "triggeredAt" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inbound_messages" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "ticketId" TEXT,
    "gmailMessageId" TEXT NOT NULL,
    "gmailThreadId" TEXT NOT NULL,
    "rfcMessageId" TEXT,
    "fromEmail" TEXT NOT NULL,
    "fromName" TEXT,
    "subject" TEXT NOT NULL,
    "bodyText" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "status" "InboundStatus" NOT NULL,
    "ignoreReason" TEXT,
    "authResult" TEXT,
    "attachmentCount" INTEGER NOT NULL DEFAULT 0,
    "deliveredRunId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inbound_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "usage_daily" (
    "id" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "aiRequests" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "runs" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "usage_daily_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shopify_stores_orgId_key" ON "shopify_stores"("orgId");

-- CreateIndex
CREATE UNIQUE INDEX "shopify_stores_activeShopDomain_key" ON "shopify_stores"("activeShopDomain");

-- CreateIndex
CREATE UNIQUE INDEX "gmail_accounts_orgId_key" ON "gmail_accounts"("orgId");

-- CreateIndex
CREATE UNIQUE INDEX "gmail_accounts_activeEmailAddress_key" ON "gmail_accounts"("activeEmailAddress");

-- CreateIndex
CREATE UNIQUE INDEX "oauth_states_stateHash_key" ON "oauth_states"("stateHash");

-- CreateIndex
CREATE INDEX "oauth_states_expiresAt_idx" ON "oauth_states"("expiresAt");

-- CreateIndex
CREATE INDEX "webhook_events_status_receivedAt_idx" ON "webhook_events"("status", "receivedAt");

-- CreateIndex
CREATE INDEX "webhook_events_orgId_receivedAt_idx" ON "webhook_events"("orgId", "receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_events_provider_externalId_key" ON "webhook_events"("provider", "externalId");

-- CreateIndex
CREATE INDEX "inbound_messages_ticketId_receivedAt_idx" ON "inbound_messages"("ticketId", "receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "inbound_messages_orgId_gmailMessageId_key" ON "inbound_messages"("orgId", "gmailMessageId");

-- CreateIndex
CREATE UNIQUE INDEX "usage_daily_scope_day_key" ON "usage_daily"("scope", "day");

-- CreateIndex
CREATE UNIQUE INDEX "customers_orgId_shopifyCustomerId_key" ON "customers"("orgId", "shopifyCustomerId");

-- CreateIndex
CREATE INDEX "email_messages_status_nextAttemptAt_idx" ON "email_messages"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "orders_orgId_source_externalId_key" ON "orders"("orgId", "source", "externalId");

-- CreateIndex
CREATE INDEX "support_tickets_orgId_gmailThreadId_idx" ON "support_tickets"("orgId", "gmailThreadId");

-- AddForeignKey
ALTER TABLE "shopify_stores" ADD CONSTRAINT "shopify_stores_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gmail_accounts" ADD CONSTRAINT "gmail_accounts_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inbound_messages" ADD CONSTRAINT "inbound_messages_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inbound_messages" ADD CONSTRAINT "inbound_messages_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "support_tickets"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Backfill only the NEW columns: tickets of existing demo workspaces are fictional sample data.
UPDATE "support_tickets" t SET "source" = 'DEMO', "identity" = 'SAMPLE' FROM "organizations" o WHERE o."id" = t."orgId" AND o."isDemo" = true;
