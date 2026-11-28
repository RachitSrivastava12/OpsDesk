-- CreateEnum
CREATE TYPE "AiProviderKind" AS ENUM ('MOCK', 'OPENAI');

-- CreateEnum
CREATE TYPE "PaymentProviderKind" AS ENUM ('MOCK', 'STRIPE');

-- CreateEnum
CREATE TYPE "IntegrationProvider" AS ENUM ('OPENAI', 'STRIPE');

-- CreateEnum
CREATE TYPE "IntegrationStatus" AS ENUM ('UNVERIFIED', 'VERIFIED', 'FAILED');

-- AlterTable
ALTER TABLE "organizations" ADD COLUMN     "agentTimeoutMs" INTEGER NOT NULL DEFAULT 60000,
ADD COLUMN     "aiModel" TEXT NOT NULL DEFAULT 'gpt-4.1-mini',
ADD COLUMN     "aiProvider" "AiProviderKind" NOT NULL DEFAULT 'MOCK',
ADD COLUMN     "allowCancellations" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "isDemo" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "maxAgentRefundCents" INTEGER NOT NULL DEFAULT 50000,
ADD COLUMN     "maxAgentSteps" INTEGER NOT NULL DEFAULT 12,
ADD COLUMN     "maxToolCallsPerRun" INTEGER NOT NULL DEFAULT 25,
ADD COLUMN     "onboardingCompletedAt" TIMESTAMP(3),
ADD COLUMN     "pausedAt" TIMESTAMP(3),
ADD COLUMN     "paymentProvider" "PaymentProviderKind" NOT NULL DEFAULT 'MOCK',
ADD COLUMN     "refundWindowDays" INTEGER NOT NULL DEFAULT 30;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "accountId" TEXT,
ALTER COLUMN "apiTokenHash" DROP NOT NULL;

-- CreateTable
CREATE TABLE "accounts" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "isDemo" BOOLEAN NOT NULL DEFAULT false,
    "lastLoginAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sessions" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "activeOrgId" TEXT,
    "csrfToken" TEXT NOT NULL,
    "userAgent" TEXT,
    "ipAddress" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "org_integrations" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "provider" "IntegrationProvider" NOT NULL,
    "encryptedSecret" TEXT NOT NULL,
    "secretHint" TEXT NOT NULL,
    "status" "IntegrationStatus" NOT NULL DEFAULT 'UNVERIFIED',
    "lastCheckedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "org_integrations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "accounts_email_key" ON "accounts"("email");

-- CreateIndex
CREATE UNIQUE INDEX "sessions_tokenHash_key" ON "sessions"("tokenHash");

-- CreateIndex
CREATE INDEX "sessions_accountId_createdAt_idx" ON "sessions"("accountId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "org_integrations_orgId_provider_key" ON "org_integrations"("orgId", "provider");

-- CreateIndex
CREATE UNIQUE INDEX "users_orgId_accountId_key" ON "users"("orgId", "accountId");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_integrations" ADD CONSTRAINT "org_integrations_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

