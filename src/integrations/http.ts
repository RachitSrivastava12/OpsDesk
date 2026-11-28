// Small HTTP client for provider APIs (Shopify, Google). Bounded timeouts, bounded retries with
// exponential backoff + jitter for safe (idempotent) requests, and explicit error classification so
// callers can tell "definitely failed" from "outcome unknown".

import { errorMessage } from '../log.ts';

export interface ProviderErrorOptions {
  status?: number;
  /** Retrying later may succeed (rate limit, 5xx, network). */
  retryable?: boolean;
  /** The request may have been processed: never blindly resend a non-idempotent write. */
  ambiguous?: boolean;
  /** Credentials rejected (revoked / expired). */
  auth?: boolean;
  retryAfterMs?: number;
  code?: string;
}

export class ProviderError extends Error {
  readonly opts: ProviderErrorOptions;
  constructor(message: string, opts: ProviderErrorOptions = {}) {
    super(message);
    this.opts = opts;
  }
  get status() {
    return this.opts.status;
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Exponential backoff with full jitter, capped. attempt starts at 0. */
export function backoffMs(attempt: number, baseMs = 500, capMs = 30_000) {
  const exp = Math.min(capMs, baseMs * 2 ** attempt);
  return Math.round(exp / 2 + Math.random() * (exp / 2));
}

let fetchImpl: typeof fetch = (...args) => fetch(...args);
/** Test hook: route all provider HTTP calls through a fake. */
export function setProviderFetch(f: typeof fetch | undefined) {
  fetchImpl = f ?? ((...args) => fetch(...args));
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  /** Retries for retryable failures. Only use > 0 for idempotent requests. */
  retries?: number;
  /** Label used in error messages (never includes secrets). */
  label: string;
}

export interface ProviderResponse {
  status: number;
  headers: Headers;
  text: string;
  json<T = unknown>(): T;
}

export async function providerRequest(url: string, opts: RequestOptions): Promise<ProviderResponse> {
  const retries = opts.retries ?? 0;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: opts.method ?? 'GET',
        headers: opts.headers,
        body: opts.body,
        redirect: 'error', // never follow redirects to other hosts
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      });
    } catch (error) {
      const err = new ProviderError(`${opts.label}: network error or timeout (${errorMessage(error).slice(0, 120)})`, { retryable: true, ambiguous: true });
      if (attempt < retries) {
        await sleep(backoffMs(attempt));
        continue;
      }
      throw err;
    }
    const text = await res.text();
    const out: ProviderResponse = {
      status: res.status,
      headers: res.headers,
      text,
      json<T>() {
        try {
          return JSON.parse(text) as T;
        } catch {
          throw new ProviderError(`${opts.label}: provider returned invalid JSON (${res.status})`, { status: res.status, retryable: res.status >= 500 });
        }
      },
    };
    if (res.ok) return out;
    const retryAfter = Number(res.headers.get('retry-after'));
    const retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 60_000) : undefined;
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt < retries) {
      await sleep(retryAfterMs ?? backoffMs(attempt));
      continue;
    }
    return out; // callers interpret provider-specific error bodies
  }
}
