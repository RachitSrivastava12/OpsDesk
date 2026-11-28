// Verifies integration credentials with a real, read-only call to the provider.
// A connection is only ever reported as verified if the provider accepted the key.

import OpenAI from 'openai';
import Stripe from 'stripe';
import type { IntegrationProvider } from '../generated/prisma/enums.ts';
import { errorMessage } from '../log.ts';

export type VerifyResult = { ok: true } | { ok: false; error: string };
type Verifier = (provider: IntegrationProvider, secret: string) => Promise<VerifyResult>;

const realVerifier: Verifier = async (provider, secret) => {
  try {
    if (provider === 'OPENROUTER') {
      // OpenRouter's /models is public (200 even for an invalid key), so it cannot prove a key works.
      // /key requires authentication: 200 for a valid key, 401 otherwise. Free and read-only.
      const res = await fetch('https://openrouter.ai/api/v1/key', { headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return { ok: false, error: res.status === 401 || res.status === 403 ? `OpenRouter rejected the key (${res.status})` : `OpenRouter returned ${res.status}` };
    } else if (provider === 'OPENAI') {
      // OpenAI's model list requires authentication: free, read-only, 401 on a bad key.
      await new OpenAI({ apiKey: secret, maxRetries: 0, timeout: 10_000 }).models.list();
    } else {
      if (!secret.startsWith('sk_test_')) return { ok: false, error: 'Only Stripe test-mode secret keys (sk_test_…) are accepted' };
      await new Stripe(secret, { maxNetworkRetries: 0, timeout: 10_000 }).balance.retrieve();
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error).slice(0, 300) };
  }
};

let override: Verifier | undefined;
/** Test hook: never call real providers from automated tests. */
export function setCredentialVerifier(v: Verifier | undefined) {
  override = v;
}

export const verifyCredential: Verifier = (provider, secret) => (override ?? realVerifier)(provider, secret);
