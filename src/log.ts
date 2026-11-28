// Minimal structured logger. Redacts anything that looks like a credential so tokens,
// API keys and authorization headers never reach log output.

const SENSITIVE_KEY = /token|secret|password|authorization|api[-_]?key|cookie|credential|code_verifier|hmac|^code$/i;
// Stripe, OpenAI/OpenRouter, Shopify (shpat_/shpua_/shprt_/shpca_), Google access (ya29.) and refresh (1//) tokens, bearer headers.
const SENSITIVE_VALUE = /\b(sk_(live|test)_[A-Za-z0-9]+|rk_(live|test)_[A-Za-z0-9]+|sk-[A-Za-z0-9_-]{10,}|shp(at|ua|rt|ca|ss)_[A-Za-z0-9]{8,}|ya29\.[A-Za-z0-9_.-]{10,}|1\/\/[A-Za-z0-9_-]{20,}|Bearer\s+\S+)/g;

export function redact(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.replace(SENSITIVE_VALUE, '[REDACTED]');
  if (depth > 5 || value === null || typeof value !== 'object') return value;
  if (value instanceof Error) return { name: value.name, message: redact(value.message) };
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, SENSITIVE_KEY.test(k) ? '[REDACTED]' : redact(v, depth + 1)]),
  );
}

function write(level: 'info' | 'warn' | 'error', msg: string, data?: Record<string, unknown>) {
  if (process.env.NODE_ENV === 'test' && level === 'info' && !process.env.LOG_IN_TESTS) return;
  const line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...(data ? (redact(data) as object) : {}) });
  (level === 'error' ? process.stderr : process.stdout).write(line + '\n');
}

export const log = {
  info: (msg: string, data?: Record<string, unknown>) => write('info', msg, data),
  warn: (msg: string, data?: Record<string, unknown>) => write('warn', msg, data),
  error: (msg: string, data?: Record<string, unknown>) => write('error', msg, data),
};

export function errorMessage(error: unknown) {
  return String(redact(error instanceof Error ? error.message : String(error))).slice(0, 1000);
}
