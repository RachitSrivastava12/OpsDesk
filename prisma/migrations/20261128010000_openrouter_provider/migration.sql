-- Additive enum values only. Existing organizations and integrations are untouched.
ALTER TYPE "AiProviderKind" ADD VALUE IF NOT EXISTS 'OPENROUTER';
ALTER TYPE "IntegrationProvider" ADD VALUE IF NOT EXISTS 'OPENROUTER';
