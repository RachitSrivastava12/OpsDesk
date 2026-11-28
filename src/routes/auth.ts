// Account-level routes: registration, sign-in/out, one-click demo, session management,
// workspace creation and switching. All are cookie-session based.

import express, { type Request, type Response } from 'express';
import { randomBytes } from 'node:crypto';
import { audit } from '../audit.ts';
import {
  assertSameOrigin,
  clearSessionCookie,
  clientIp,
  createSession,
  dummyPasswordHash,
  hashPassword,
  HttpError,
  loadSession,
  passwordProblems,
  rateLimit,
  requireSession,
  resetRateLimit,
  setSessionCookie,
  verifyPassword,
  type AuthedRequest,
  type LoadedSession,
} from '../auth.ts';
import { config, defaultAiForWorkspace } from '../config.ts';
import { db } from '../db.ts';
import { addSampleCatalog, createDemoTickets } from '../demo.ts';
import { validateObject, type ObjectSchema } from '../validate.ts';

const EMAIL = { type: 'string', maxLength: 254, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' } as const;
const NAME = { type: 'string', minLength: 1, maxLength: 100 } as const;

function parse<T>(schema: ObjectSchema, body: unknown): T {
  const r = validateObject<T>(schema, body ?? {});
  if (!r.ok) throw new HttpError(400, 'Validation failed', r.errors);
  return r.value;
}
/** Password fields are validated separately so they are never trimmed. */
function rawString(body: unknown, key: string) {
  const v = (body as Record<string, unknown> | null)?.[key];
  return typeof v === 'string' ? v : undefined;
}

export async function sessionPayload(session: LoadedSession) {
  const memberships = await db.user.findMany({
    where: { accountId: session.accountId },
    include: { org: true },
    orderBy: { createdAt: 'asc' },
  });
  const active = memberships.find((m) => m.orgId === session.activeOrgId);
  return {
    account: { id: session.account.id, name: session.account.name, email: session.account.email, isDemo: session.account.isDemo },
    csrfToken: session.csrfToken,
    sessionExpiresAt: session.expiresAt,
    workspaces: memberships.map((m) => ({ id: m.org.id, name: m.org.name, slug: m.org.slug, role: m.role, isDemo: m.org.isDemo })),
    activeWorkspace: active
      ? {
          id: active.org.id,
          name: active.org.name,
          slug: active.org.slug,
          role: active.role,
          isDemo: active.org.isDemo,
          agentPaused: active.org.agentPaused,
          onboardingCompleted: Boolean(active.org.onboardingCompletedAt),
        }
      : null,
  };
}

async function startSession(req: Request, res: Response, accountId: string, activeOrgId: string | null, ttlMs?: number) {
  const { token, session } = await createSession(accountId, req, activeOrgId, ttlMs);
  setSessionCookie(res, token, session.expiresAt);
  const loaded = await loadSessionById(session.id);
  return sessionPayload(loaded);
}

async function loadSessionById(id: string) {
  return db.session.findUniqueOrThrow({ where: { id }, include: { account: true } });
}

function slugify(name: string) {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'workspace';
  return `${base}-${randomBytes(3).toString('hex')}`;
}

export async function createWorkspace(account: { id: string; email: string; name: string }, name: string, opts: { isDemo?: boolean } = {}) {
  return db.$transaction(async (tx) => {
    const isDemo = opts.isDemo ?? false;
    const org = await tx.organization.create({ data: { name, slug: slugify(name), isDemo, ...defaultAiForWorkspace(isDemo) } });
    const member = await tx.user.create({ data: { orgId: org.id, accountId: account.id, email: account.email, name: account.name, role: 'ADMIN' } });
    await audit({ orgId: org.id, actorType: 'USER', actorId: member.id, action: 'workspace.created', data: { name } }, tx);
    return org;
  });
}

export function authRouter() {
  const r = express.Router();

  r.post('/auth/register', async (req, res) => {
    assertSameOrigin(req);
    await rateLimit('register-ip', clientIp(req), config.auth.registerMaxPerIp, 3600);
    const input = parse<{ name: string; email: string }>(
      { type: 'object', properties: { name: NAME, email: EMAIL, password: { type: 'string', maxLength: 200 } }, required: ['name', 'email', 'password'], additionalProperties: false },
      req.body,
    );
    const password = rawString(req.body, 'password');
    const problems = passwordProblems(password);
    if (problems.length) throw new HttpError(400, 'Validation failed', problems);
    const email = input.email.toLowerCase();
    if (await db.account.findUnique({ where: { email } })) throw new HttpError(409, 'An account with this email already exists. Sign in instead.');
    const account = await db.account.create({ data: { email, name: input.name, passwordHash: await hashPassword(password!) } });
    res.status(201).json(await startSession(req, res, account.id, null));
  });

  r.post('/auth/login', async (req, res) => {
    assertSameOrigin(req);
    const ip = clientIp(req);
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase().slice(0, 254) : '';
    const password = rawString(req.body, 'password');
    if (!email || !password) throw new HttpError(400, 'Validation failed', ['Email and password are required']);
    await rateLimit('login-ip', ip, config.auth.loginMaxPerIp, config.auth.windowSec);
    await rateLimit('login-email', email, config.auth.loginMaxPerEmail, config.auth.windowSec);
    const account = await db.account.findUnique({ where: { email } });
    // Always run scrypt so response time does not reveal whether the email exists.
    const ok = account && !account.isDemo ? await verifyPassword(password, account.passwordHash) : (await verifyPassword(password, await dummyPasswordHash()), false);
    if (!ok || !account) throw new HttpError(401, 'Incorrect email or password');
    await resetRateLimit('login-email', email);
    const first = await db.user.findFirst({ where: { accountId: account.id }, orderBy: { createdAt: 'asc' } });
    await db.account.update({ where: { id: account.id }, data: { lastLoginAt: new Date() } });
    res.json(await startSession(req, res, account.id, first?.orgId ?? null));
  });

  /** One-click demo: a temporary account with a simulated workspace and real agent runs. */
  r.post('/auth/demo', async (req, res) => {
    assertSameOrigin(req);
    await rateLimit('demo-ip', clientIp(req), config.auth.demoMaxPerIp, 3600);
    const id = randomBytes(6).toString('hex');
    const account = await db.account.create({
      data: {
        email: `demo-${id}@demo.opsdesk.invalid`,
        name: 'Demo user',
        isDemo: true,
        // Random, never revealed: demo accounts cannot sign in with a password.
        passwordHash: await hashPassword(randomBytes(32).toString('hex')),
      },
    });
    const org = await createWorkspace(account, 'Northstar Outfitters (demo)', { isDemo: true });
    await addSampleCatalog(org.id);
    const ready = await db.organization.update({ where: { id: org.id }, data: { onboardingCompletedAt: new Date() } });
    await createDemoTickets(ready);
    res.status(201).json(await startSession(req, res, account.id, org.id, config.auth.demoSessionTtlMs));
  });

  r.get('/auth/session', async (req, res) => {
    const session = await loadSession(req);
    // Being signed out is a normal state for public pages, not an error.
    if (!session) {
      res.json({ authenticated: false });
      return;
    }
    res.json({ authenticated: true, ...(await sessionPayload(session)) });
  });

  r.post('/auth/logout', async (req: AuthedRequest, res) => {
    const session = await loadSession(req);
    if (session) {
      // Logging out does not need CSRF protection beyond same-origin: the worst case is being signed out.
      assertSameOrigin(req);
      await db.session.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
    }
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  // ---- Everything below requires a session (and CSRF token for writes) ----
  r.post('/auth/switch-workspace', requireSession, async (req: AuthedRequest, res) => {
    const orgId = typeof req.body?.orgId === 'string' ? req.body.orgId : '';
    const membership = orgId ? await db.user.findUnique({ where: { orgId_accountId: { orgId, accountId: req.session!.accountId } } }) : null;
    if (!membership) throw new HttpError(403, 'You are not a member of this workspace');
    await db.session.update({ where: { id: req.session!.id }, data: { activeOrgId: orgId } });
    res.json(await sessionPayload(await loadSessionById(req.session!.id)));
  });

  r.post('/workspaces', requireSession, async (req: AuthedRequest, res) => {
    if (req.session!.account.isDemo) throw new HttpError(403, 'Demo accounts cannot create regular workspaces');
    const input = parse<{ name: string }>({ type: 'object', properties: { name: { type: 'string', minLength: 2, maxLength: 80 } }, required: ['name'], additionalProperties: false }, req.body);
    const count = await db.user.count({ where: { accountId: req.session!.accountId } });
    if (count >= 20) throw new HttpError(400, 'Workspace limit reached');
    const org = await createWorkspace(req.session!.account, input.name);
    await db.session.update({ where: { id: req.session!.id }, data: { activeOrgId: org.id } });
    res.status(201).json(await sessionPayload(await loadSessionById(req.session!.id)));
  });

  r.patch('/account', requireSession, async (req: AuthedRequest, res) => {
    const input = parse<{ name: string }>({ type: 'object', properties: { name: NAME }, required: ['name'], additionalProperties: false }, req.body);
    await db.$transaction([
      db.account.update({ where: { id: req.session!.accountId }, data: { name: input.name } }),
      db.user.updateMany({ where: { accountId: req.session!.accountId }, data: { name: input.name } }),
    ]);
    res.json(await sessionPayload(await loadSessionById(req.session!.id)));
  });

  r.post('/account/password', requireSession, async (req: AuthedRequest, res) => {
    const session = req.session!;
    if (session.account.isDemo) throw new HttpError(400, 'Demo accounts do not have a password');
    await rateLimit('password-change', session.accountId, config.auth.loginMaxPerEmail, config.auth.windowSec);
    const current = rawString(req.body, 'currentPassword') ?? '';
    const next = rawString(req.body, 'newPassword');
    const problems = passwordProblems(next);
    if (problems.length) throw new HttpError(400, 'Validation failed', problems);
    if (!(await verifyPassword(current, session.account.passwordHash))) throw new HttpError(400, 'Validation failed', ['Current password is incorrect']);
    await db.$transaction([
      db.account.update({ where: { id: session.accountId }, data: { passwordHash: await hashPassword(next!) } }),
      // Changing the password signs out every other session.
      db.session.updateMany({ where: { accountId: session.accountId, id: { not: session.id }, revokedAt: null }, data: { revokedAt: new Date() } }),
    ]);
    res.json({ ok: true });
  });

  r.get('/account/sessions', requireSession, async (req: AuthedRequest, res) => {
    const sessions = await db.session.findMany({
      where: { accountId: req.session!.accountId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { lastSeenAt: 'desc' },
      take: 50,
      select: { id: true, userAgent: true, ipAddress: true, createdAt: true, lastSeenAt: true, expiresAt: true },
    });
    res.json(sessions.map((s) => ({ ...s, current: s.id === req.session!.id })));
  });

  r.post('/account/sessions/:id/revoke', requireSession, async (req: AuthedRequest, res) => {
    const result = await db.session.updateMany({ where: { id: String(req.params.id), accountId: req.session!.accountId, revokedAt: null }, data: { revokedAt: new Date() } });
    if (result.count === 0) throw new HttpError(404, 'Not found');
    if (req.params.id === req.session!.id) clearSessionCookie(res);
    res.json({ ok: true });
  });

  r.post('/account/sessions/revoke-others', requireSession, async (req: AuthedRequest, res) => {
    const result = await db.session.updateMany({ where: { accountId: req.session!.accountId, id: { not: req.session!.id }, revokedAt: null }, data: { revokedAt: new Date() } });
    res.json({ revoked: result.count });
  });

  return r;
}
