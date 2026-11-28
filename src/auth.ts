// Authentication: password hashing (native scrypt), cookie sessions with expiry and revocation,
// CSRF protection for cookie-authenticated writes, Redis-backed rate limiting, and API tokens
// for programmatic access.

import type { NextFunction, Request, Response } from 'express';
import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { Redis } from 'ioredis';
import { sha256 } from './audit.ts';
import { config } from './config.ts';
import { db, type User } from './db.ts';
import { errorMessage, log } from './log.ts';
import { createRedis } from './queue.ts';

// ---- Passwords ---------------------------------------------------------------------------
// scrypt N=2^15, r=8, p=1 (~32 MiB, OWASP-recommended minimum), 16-byte salt, 64-byte key.
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64 };
const scrypt = (password: string, salt: Buffer, keylen: number, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scryptCb(password, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))));

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const key = await scrypt(password.normalize('NFKC'), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 128 * SCRYPT.N * SCRYPT.r * 2 });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string) {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  const N = Number(n);
  const actual = await scrypt(password.normalize('NFKC'), Buffer.from(salt, 'base64url'), expected.length, { N, r: Number(r), p: Number(p), maxmem: 128 * N * Number(r) * 2 });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Used to equalize timing when the account does not exist. */
let dummyHash: Promise<string> | undefined;
export const dummyPasswordHash = () => (dummyHash ??= hashPassword(randomBytes(16).toString('hex')));

export function passwordProblems(password: unknown): string[] {
  if (typeof password !== 'string') return ['"password" is required'];
  const errors: string[] = [];
  if (password.length < 10) errors.push('Password must be at least 10 characters');
  if (password.length > 200) errors.push('Password must be at most 200 characters');
  if (password.length >= 10 && new Set(password).size < 4) errors.push('Password is too repetitive');
  return errors;
}

// ---- Sessions ----------------------------------------------------------------------------
export const SESSION_COOKIE = 'opsdesk_session';

export async function createSession(accountId: string, req: Request, activeOrgId: string | null, ttlMs = config.auth.sessionTtlMs) {
  const token = randomBytes(32).toString('base64url');
  const session = await db.session.create({
    data: {
      tokenHash: sha256(token),
      accountId,
      activeOrgId,
      csrfToken: randomBytes(24).toString('base64url'),
      userAgent: req.header('user-agent')?.slice(0, 300) ?? null,
      ipAddress: clientIp(req),
      expiresAt: new Date(Date.now() + ttlMs),
    },
  });
  return { token, session };
}

export function setSessionCookie(res: Response, token: string, expiresAt: Date) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: config.auth.secureCookies,
    sameSite: 'lax',
    path: '/',
    expires: expiresAt,
  });
}

export function clearSessionCookie(res: Response) {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, secure: config.auth.secureCookies, sameSite: 'lax', path: '/' });
}

export function readCookie(req: Request, name: string): string | undefined {
  const header = req.header('cookie');
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export async function loadSession(req: Request) {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token || token.length > 200) return null;
  const session = await db.session.findUnique({ where: { tokenHash: sha256(token) }, include: { account: true } });
  if (!session || session.revokedAt || session.expiresAt <= new Date()) return null;
  // Touch at most every 5 minutes to avoid a write per request.
  if (Date.now() - session.lastSeenAt.getTime() > 5 * 60_000) {
    await db.session.update({ where: { id: session.id }, data: { lastSeenAt: new Date() } }).catch(() => undefined);
  }
  return session;
}

export type LoadedSession = NonNullable<Awaited<ReturnType<typeof loadSession>>>;

export function clientIp(req: Request) {
  return (req.ip ?? req.socket.remoteAddress ?? 'unknown').slice(0, 64);
}

// ---- Request authentication --------------------------------------------------------------
export type AuthedRequest = Request & {
  /** The organization membership acting in this request (org-scoped). */
  user?: User;
  session?: LoadedSession;
  authMethod?: 'session' | 'token';
};

// Explicit fields (no TypeScript parameter properties) so the sources also run under Node's
// built-in type stripping in production, without a TypeScript loader.
export class HttpError extends Error {
  status: number;
  details?: string[];
  headers?: Record<string, string>;
  constructor(status: number, message: string, details?: string[], headers?: Record<string, string>) {
    super(message);
    this.status = status;
    this.details = details;
    this.headers = headers;
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Rejects cross-origin browser requests. Requests without Origin (curl, server-to-server) pass. */
const appHost = (() => {
  try {
    return new URL(config.appUrl).host;
  } catch {
    return undefined;
  }
})();

export function assertSameOrigin(req: Request) {
  const origin = req.header('origin');
  if (!origin) return;
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    throw new HttpError(403, 'Invalid origin');
  }
  // The public APP_URL host is always allowed too (covers reverse proxies that rewrite Host).
  const allowed = new Set([req.header('host'), appHost, ...config.auth.allowedOriginHosts]);
  if (!allowed.has(host)) throw new HttpError(403, 'Cross-origin request blocked');
}

/** CSRF: cookie-authenticated writes must echo the session's CSRF token in X-CSRF-Token. */
export function assertCsrf(req: Request, session: LoadedSession) {
  if (SAFE_METHODS.has(req.method)) return;
  assertSameOrigin(req);
  const sent = req.header('x-csrf-token') ?? '';
  const a = Buffer.from(sent);
  const b = Buffer.from(session.csrfToken);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new HttpError(403, 'Invalid or missing CSRF token');
}

/**
 * Org-scoped authentication. Accepts either:
 *  - Authorization: Bearer <api token>  (programmatic access; no CSRF needed), or
 *  - the session cookie, resolved to the membership in the session's active workspace.
 */
export async function authenticate(req: AuthedRequest, _res: Response, next: NextFunction) {
  const header = req.header('authorization');
  if (header) {
    const token = /^Bearer\s+(\S{16,200})$/i.exec(header)?.[1];
    if (!token) throw new HttpError(401, 'Authentication required');
    const user = await db.user.findUnique({ where: { apiTokenHash: sha256(token) } });
    if (!user) throw new HttpError(401, 'Invalid credentials');
    req.user = user;
    req.authMethod = 'token';
    return next();
  }
  const session = await loadSession(req);
  if (!session) throw new HttpError(401, 'Authentication required');
  assertCsrf(req, session);
  if (!session.activeOrgId) throw new HttpError(409, 'No workspace selected');
  const membership = await db.user.findUnique({ where: { orgId_accountId: { orgId: session.activeOrgId, accountId: session.accountId } } });
  if (!membership) throw new HttpError(403, 'You are not a member of this workspace');
  req.user = membership;
  req.session = session;
  req.authMethod = 'session';
  next();
}

/** Session-only authentication for account-level endpoints (no workspace required). */
export async function requireSession(req: AuthedRequest, _res: Response, next: NextFunction) {
  const session = await loadSession(req);
  if (!session) throw new HttpError(401, 'Authentication required');
  assertCsrf(req, session);
  req.session = session;
  req.authMethod = 'session';
  next();
}

export const requireAdmin = (req: AuthedRequest, _res: Response, next: NextFunction) => {
  if (req.user?.role !== 'ADMIN') throw new HttpError(403, 'Administrator role required');
  next();
};

// ---- Rate limiting -----------------------------------------------------------------------
let limiterRedis: Redis | undefined;
const limiter = () => (limiterRedis ??= createRedis());

export async function closeRateLimiter() {
  await limiterRedis?.quit().catch(() => undefined);
  limiterRedis = undefined;
}

/**
 * Fixed-window rate limit stored in Redis. Fails open (with a warning) if Redis is unavailable,
 * so an outage does not lock every user out.
 */
export async function rateLimit(bucket: string, id: string, max: number, windowSec: number, opts: { failClosed?: boolean; message?: string } = {}) {
  const key = `${config.queuePrefix}:rl:${bucket}:${sha256(id).slice(0, 32)}`;
  let count: number;
  try {
    const res = await limiter().multi().incr(key).expire(key, windowSec, 'NX').ttl(key).exec();
    count = Number(res?.[0]?.[1] ?? 0);
    const ttl = Number(res?.[2]?.[1] ?? windowSec);
    if (count > max) {
      throw new HttpError(429, opts.message ?? 'Too many attempts. Please wait and try again.', undefined, { 'Retry-After': String(Math.max(ttl, 1)) });
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (opts.failClosed) {
      // Spending a shared, paid-for resource: refuse rather than allow unmetered use.
      log.warn('Rate limiter unavailable; refusing request', { bucket, error: errorMessage(error) });
      throw new HttpError(503, 'Usage limits cannot be checked right now. Please try again shortly.');
    }
    log.warn('Rate limiter unavailable; allowing request', { bucket, error: errorMessage(error) });
  }
}

export async function resetRateLimit(bucket: string, id: string) {
  await limiter()
    .del(`${config.queuePrefix}:rl:${bucket}:${sha256(id).slice(0, 32)}`)
    .catch(() => undefined);
}
