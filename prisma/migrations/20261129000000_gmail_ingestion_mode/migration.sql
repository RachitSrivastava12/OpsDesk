-- Additive and non-destructive: Gmail ingestion mode per workspace.
-- Every existing mailbox keeps label-based ingestion (default LABEL); labelId / labelName / cursors
-- are untouched. All-incoming mode can only be enabled later through the confirmed settings flow.
CREATE TYPE "GmailIngestionMode" AS ENUM ('LABEL', 'ALL_INBOX');

ALTER TABLE "gmail_accounts"
  ADD COLUMN "ingestionMode" "GmailIngestionMode" NOT NULL DEFAULT 'LABEL',
  ADD COLUMN "ingestionConfirmedAt" TIMESTAMP(3),
  ADD COLUMN "ingestionConfirmedBy" TEXT,
  ADD COLUMN "importFrom" TIMESTAMP(3);
