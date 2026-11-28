// Live status of the server-configured AI providers (OPENAI_* / OPENROUTER_* in the environment).
// Performs free, read-only checks: is the key accepted, does the model exist, does it support
// tool calling, and (OpenRouter) is it a zero-cost model. Results are cached; keys never leave
// the server.

import OpenAI from 'openai';
import { config, configuredAiProviders, type RealAiKind } from './config.ts';
import { errorMessage } from './log.ts';

export interface AiProviderStatus {
  provider: RealAiKind;
  model: string;
  /** connected = key accepted and model usable; error = something is wrong; unchecked = not yet checked. */
  status: 'connected' | 'error' | 'unchecked';
  keyValid: boolean | null;
  modelFound: boolean | null;
  supportsTools: boolean | null;
  /** OpenRouter only: prompt and completion price are both zero. null when unknown. */
  free: boolean | null;
  checkedAt: string | null;
  error: string | null;
}

type Checker = (provider: RealAiKind, model: string) => Promise<Omit<AiProviderStatus, 'provider' | 'model' | 'checkedAt'>>;

const TTL_MS = 10 * 60_000;
let cache: { at: number; result: AiProviderStatus[] } | null = null;
let inflight: Promise<AiProviderStatus[]> | null = null;

const realChecker: Checker = async (provider, model) => {
  const timeout = () => AbortSignal.timeout(10_000);
  try {
    if (provider === 'OPENROUTER') {
      const key = await fetch('https://openrouter.ai/api/v1/key', { headers: { authorization: `Bearer ${config.ai.openrouterApiKey}` }, signal: timeout() });
      if (!key.ok) return { status: 'error', keyValid: false, modelFound: null, supportsTools: null, free: null, error: `OpenRouter rejected the server key (${key.status})` };
      const res = await fetch('https://openrouter.ai/api/v1/models?supported_parameters=tools', { signal: timeout() });
      if (!res.ok) return { status: 'error', keyValid: true, modelFound: null, supportsTools: null, free: null, error: `Could not list OpenRouter models (${res.status})` };
      const list = ((await res.json()) as { data?: { id: string; pricing?: { prompt?: string; completion?: string } }[] }).data ?? [];
      const hit = list.find((m) => m.id === model);
      if (!hit) {
        return { status: 'error', keyValid: true, modelFound: false, supportsTools: false, free: null, error: `Model ${model} is not available on OpenRouter with tool calling` };
      }
      const free = Number(hit.pricing?.prompt ?? NaN) === 0 && Number(hit.pricing?.completion ?? NaN) === 0;
      return { status: 'connected', keyValid: true, modelFound: true, supportsTools: true, free, error: null };
    }
    const client = new OpenAI({ apiKey: config.ai.apiKey, maxRetries: 0, timeout: 10_000 });
    await client.models.retrieve(model);
    return { status: 'connected', keyValid: true, modelFound: true, supportsTools: null, free: null, error: null };
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 401 || status === 403) return { status: 'error', keyValid: false, modelFound: null, supportsTools: null, free: null, error: `${provider} rejected the server key (${status})` };
    if (status === 404) return { status: 'error', keyValid: true, modelFound: false, supportsTools: null, free: null, error: `Model ${model} was not found` };
    return { status: 'error', keyValid: null, modelFound: null, supportsTools: null, free: null, error: `Status check failed: ${errorMessage(error).slice(0, 160)}` };
  }
};

let checker: Checker = realChecker;
/** Test hook: never call real providers from automated tests. */
export function setAiStatusChecker(c: Checker | undefined) {
  checker = c ?? realChecker;
  cache = null;
}

export async function serverAiStatus(opts: { refresh?: boolean } = {}): Promise<AiProviderStatus[]> {
  if (!opts.refresh && cache && Date.now() - cache.at < TTL_MS) return cache.result;
  if (inflight) return inflight;
  inflight = (async () => {
    const result = await Promise.all(
      configuredAiProviders().map(async ({ provider, model }) => ({ provider, model, checkedAt: new Date().toISOString(), ...(await checker(provider, model)) })),
    );
    cache = { at: Date.now(), result };
    return result;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

/** Cached status without performing a network check (for fast page loads). */
export function cachedAiStatus(): AiProviderStatus[] {
  const fresh = cache && Date.now() - cache.at < TTL_MS ? cache.result : [];
  return configuredAiProviders().map(
    ({ provider, model }) =>
      fresh.find((s) => s.provider === provider && s.model === model) ?? { provider, model, status: 'unchecked', keyValid: null, modelFound: null, supportsTools: null, free: null, checkedAt: null, error: null },
  );
}
