import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { processRun } from '../src/agent.ts';
import { closeRateLimiter } from '../src/auth.ts';
import { config } from '../src/config.ts';
import { db } from '../src/db.ts';
import { addSampleCatalog } from '../src/demo.ts';
import { setCredentialVerifier } from '../src/integrations/verify.ts';
import { closeQueue, getQueue } from '../src/queue.ts';
import { decryptSecret } from '../src/secrets.ts';
import { browserClient, createFixture, createTicketRun, startServer } from './helpers.ts';

let srv: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => {
  srv = await startServer();
});
afterAll(async () => {
  await srv.close();
  await getQueue().obliterate({ force: true });
  await closeQueue();
  await closeRateLimiter();
});
afterEach(() => setCredentialVerifier(undefined));

const email = () => `user-${randomBytes(5).toString('hex')}@example.com`;
const PASSWORD = 'correct horse battery';

async function registered(opts: { workspace?: string } = {}) {
  const c = browserClient(srv.base);
  const e = email();
  const res = await c.request('POST', '/api/auth/register', { body: { name: 'Riley Ops', email: e, password: PASSWORD } });
  expect(res.status).toBe(201);
  if (opts.workspace) expect((await c.request('POST', '/api/workspaces', { body: { name: opts.workspace } })).status).toBe(201);
  return { c, email: e };
}

describe('registration and sign-in', () => {
  it('registers with a hashed password and an HttpOnly session cookie', async () => {
    const c = browserClient(srv.base);
    const e = email();
    const res = await c.request('POST', '/api/auth/register', { body: { name: 'Riley Ops', email: e.toUpperCase(), password: PASSWORD } });
    expect(res.status).toBe(201);
    const cookie = res.headers.get('set-cookie')!;
    expect(cookie).toMatch(/^opsdesk_session=/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Expires=/i);
    expect(res.body).toMatchObject({ account: { email: e, name: 'Riley Ops' }, workspaces: [], activeWorkspace: null });
    const account = await db.account.findUniqueOrThrow({ where: { email: e } });
    expect(account.passwordHash).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(account.passwordHash).not.toContain(PASSWORD);
    const session = await db.session.findFirstOrThrow({ where: { accountId: account.id } });
    expect(cookie).not.toContain(session.tokenHash); // only the hash is stored
    expect((await c.request('GET', '/api/auth/session')).body.authenticated).toBe(true);
    expect((await c.request('GET', '/api/tickets')).status).toBe(409); // no workspace yet
  });

  it('validates registration input and rejects duplicate emails', async () => {
    const c = browserClient(srv.base);
    expect(await c.request('POST', '/api/auth/register', { body: { name: 'A', email: 'nope', password: PASSWORD } })).toMatchObject({ status: 400 });
    const weak = await c.request('POST', '/api/auth/register', { body: { name: 'A', email: email(), password: 'short' } });
    expect(weak.body.details).toContain('Password must be at least 10 characters');
    expect((await c.request('POST', '/api/auth/register', { body: { name: 'A', email: email(), password: 'aaaaaaaaaaaa' } })).body.details).toContain('Password is too repetitive');
    const { email: taken } = await registered();
    expect((await c.request('POST', '/api/auth/register', { body: { name: 'B', email: taken, password: PASSWORD } })).status).toBe(409);
  });

  it('signs in with the right password only, with a generic error', async () => {
    const { email: e } = await registered({ workspace: 'Acme' });
    const c = browserClient(srv.base);
    const wrong = await c.request('POST', '/api/auth/login', { body: { email: e, password: 'wrong password!!' } });
    const unknown = await c.request('POST', '/api/auth/login', { body: { email: email(), password: PASSWORD } });
    expect(wrong).toMatchObject({ status: 401, body: { error: 'Incorrect email or password' } });
    expect(unknown).toMatchObject({ status: 401, body: { error: 'Incorrect email or password' } });
    const ok = await c.request('POST', '/api/auth/login', { body: { email: e, password: PASSWORD } });
    expect(ok.status).toBe(200);
    expect(ok.body.activeWorkspace).toMatchObject({ name: 'Acme', role: 'ADMIN', onboardingCompleted: false });
  });

  it('rate limits repeated sign-in attempts', async () => {
    const previous = config.auth.loginMaxPerEmail;
    config.auth.loginMaxPerEmail = 3;
    try {
      const { email: e } = await registered();
      const c = browserClient(srv.base);
      const statuses = [];
      for (let i = 0; i < 4; i++) statuses.push((await c.request('POST', '/api/auth/login', { body: { email: e, password: 'wrong password!!' } })).status);
      expect(statuses).toEqual([401, 401, 401, 429]);
      const blocked = await c.request('POST', '/api/auth/login', { body: { email: e, password: PASSWORD } });
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    } finally {
      config.auth.loginMaxPerEmail = previous;
    }
  });
});

describe('sessions, CSRF and revocation', () => {
  it('requires the CSRF token and same origin for cookie-authenticated writes', async () => {
    const { c } = await registered();
    expect(await c.request('POST', '/api/workspaces', { body: { name: 'No token' }, csrf: false })).toMatchObject({ status: 403, body: { error: 'Invalid or missing CSRF token' } });
    expect(await c.request('POST', '/api/workspaces', { body: { name: 'Evil' }, origin: 'https://evil.example' })).toMatchObject({ status: 403, body: { error: 'Cross-origin request blocked' } });
    expect((await c.request('POST', '/api/workspaces', { body: { name: 'Good' } })).status).toBe(201);
    // Cross-origin login attempts are refused too (login CSRF).
    expect((await browserClient(srv.base, 'https://evil.example').request('POST', '/api/auth/login', { body: { email: 'x@y.co', password: PASSWORD } })).status).toBe(403);
  });

  it('revokes the session on sign-out', async () => {
    const { c } = await registered({ workspace: 'Main' });
    const stolen = c.cookie;
    expect((await c.request('POST', '/api/auth/logout')).status).toBe(200);
    const replay = browserClient(srv.base);
    replay.setCookie(stolen);
    expect((await replay.request('GET', '/api/auth/session')).body.authenticated).toBe(false);
    expect((await replay.request('GET', '/api/tickets')).status).toBe(401);
  });

  it('expires sessions', async () => {
    const { c, email: e } = await registered({ workspace: 'Main' });
    const account = await db.account.findUniqueOrThrow({ where: { email: e } });
    await db.session.updateMany({ where: { accountId: account.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await c.request('GET', '/api/tickets')).status).toBe(401);
  });

  it('lists and revokes other sessions; changing the password signs out other devices', async () => {
    const { c: laptop, email: e } = await registered({ workspace: 'Main' });
    const phone = browserClient(srv.base);
    await phone.request('POST', '/api/auth/login', { body: { email: e, password: PASSWORD } });
    const sessions = await laptop.request('GET', '/api/account/sessions');
    expect(sessions.body).toHaveLength(2);
    expect(sessions.body.filter((s: { current: boolean }) => s.current)).toHaveLength(1);
    const other = sessions.body.find((s: { current: boolean }) => !s.current);
    expect((await laptop.request('POST', `/api/account/sessions/${other.id}/revoke`)).status).toBe(200);
    expect((await phone.request('GET', '/api/auth/session')).body.authenticated).toBe(false);

    const tablet = browserClient(srv.base);
    await tablet.request('POST', '/api/auth/login', { body: { email: e, password: PASSWORD } });
    expect((await laptop.request('POST', '/api/account/password', { body: { currentPassword: 'nope nope nope', newPassword: 'a brand new passphrase' } })).status).toBe(400);
    expect((await laptop.request('POST', '/api/account/password', { body: { currentPassword: PASSWORD, newPassword: 'a brand new passphrase' } })).status).toBe(200);
    expect((await tablet.request('GET', '/api/auth/session')).body.authenticated).toBe(false);
    expect((await laptop.request('GET', '/api/auth/session')).body.authenticated).toBe(true);
    expect((await browserClient(srv.base).request('POST', '/api/auth/login', { body: { email: e, password: 'a brand new passphrase' } })).status).toBe(200);
  });
});

describe('workspaces, membership and tenant isolation', () => {
  it('isolates workspaces between accounts', async () => {
    const a = await registered({ workspace: 'Alpha' });
    const b = await registered({ workspace: 'Beta' });
    const alphaId = (await a.c.request('GET', '/api/auth/session')).body.activeWorkspace.id;
    await addSampleCatalog(alphaId); // test fixture: regular workspaces cannot add sample data via the API
    const ticket = await a.c.request('POST', '/api/tickets', { body: { email: 'alex@example.com', subject: 'Help me', body: 'Where is NS-1004?' } });
    expect(ticket.status).toBe(202);

    expect((await b.c.request('POST', '/api/auth/switch-workspace', { body: { orgId: alphaId } })).status).toBe(403);
    expect((await b.c.request('GET', `/api/tickets/${ticket.body.ticketId}`)).status).toBe(404);
    expect((await b.c.request('GET', '/api/customers')).body.total).toBe(0);
    expect((await b.c.request('GET', '/api/metrics/overview')).body.tickets.total).toBe(0);
    expect((await a.c.request('GET', '/api/metrics/overview')).body.tickets.total).toBe(1);
  });

  it('supports multiple workspaces per account and role-based access for added members', async () => {
    const owner = await registered({ workspace: 'Owner Co' });
    const viewer = await registered();
    expect((await owner.c.request('POST', '/api/workspace/members', { body: { email: viewer.email, role: 'VIEWER' } })).status).toBe(201);
    expect((await owner.c.request('POST', '/api/workspace/members', { body: { email: 'nobody@example.com', role: 'VIEWER' } })).status).toBe(404);
    const ownerOrg = (await owner.c.request('GET', '/api/auth/session')).body.activeWorkspace.id;
    const switched = await viewer.c.request('POST', '/api/auth/switch-workspace', { body: { orgId: ownerOrg } });
    expect(switched.body.activeWorkspace).toMatchObject({ id: ownerOrg, role: 'VIEWER' });
    expect((await viewer.c.request('GET', '/api/workspace')).status).toBe(200);
    expect((await viewer.c.request('PATCH', '/api/workspace', { body: { refundWindowDays: 90 } })).status).toBe(403);
    expect((await viewer.c.request('POST', '/api/agent/kill-switch', { body: { paused: true } })).status).toBe(403);
    expect((await viewer.c.request('PUT', '/api/integrations/openai', { body: { secret: 'sk-' + 'a'.repeat(30) } })).status).toBe(403);
    // The owner can have more than one workspace and switch between them.
    await owner.c.request('POST', '/api/workspaces', { body: { name: 'Second Store' } });
    const s = await owner.c.request('GET', '/api/auth/session');
    expect(s.body.workspaces.map((w: { name: string }) => w.name)).toEqual(['Owner Co', 'Second Store']);
  });

  it('keeps API tokens working for programmatic access', async () => {
    const fx = await createFixture();
    expect((await srv.request('GET', '/api/workspace', { token: fx.adminToken })).body).toMatchObject({ id: fx.org.id });
  });
});

describe('onboarding and enforced settings', () => {
  it('walks through onboarding: workspace, policies, agent settings, completion (no sample data in real workspaces)', async () => {
    const { c } = await registered({ workspace: 'Trail Supply' });
    let ws = await c.request('GET', '/api/workspace');
    expect(ws.body).toMatchObject({ name: 'Trail Supply', onboardingCompleted: false, settings: { aiProvider: 'MOCK', paymentProvider: 'MOCK', refundWindowDays: 30 } });
    expect((await c.request('POST', '/api/workspace/sample-data')).status).toBe(403);
    expect(await db.order.count({ where: { orgId: ws.body.id } })).toBe(0);

    const bad = await c.request('PATCH', '/api/workspace', { body: { refundWindowDays: 0, maxAgentSteps: 999, aiModel: 'bad model!', allowCancellations: 'no', extra: 1 } });
    expect(bad.status).toBe(400);
    expect(bad.body.details).toEqual(expect.arrayContaining(['unexpected field "extra"', '"refundWindowDays" must be a whole number between 1 and 365']));
    expect((await c.request('PATCH', '/api/workspace', { body: { aiProvider: 'OPENAI' } })).body.details).toEqual(['Connect and verify an OpenAI API key before switching to real AI']);

    ws = await c.request('PATCH', '/api/workspace', { body: { refundWindowDays: 14, maxAgentRefundCents: 20000, allowCancellations: false, maxAgentSteps: 8, maxToolCallsPerRun: 15, agentTimeoutMs: 30000 } });
    expect(ws.body.settings).toMatchObject({ refundWindowDays: 14, maxAgentRefundCents: 20000, allowCancellations: false, maxAgentSteps: 8, maxToolCallsPerRun: 15, agentTimeoutMs: 30000 });
    const orgId = ws.body.id;
    expect(await db.auditEvent.count({ where: { orgId, action: 'workspace.settings_updated' } })).toBe(1);
    expect((await c.request('POST', '/api/workspace/onboarding/complete')).body.onboardingCompleted).toBe(true);
    expect((await c.request('GET', '/api/auth/session')).body.activeWorkspace.onboardingCompleted).toBe(true);
  });

  it('enforces policies at the tool boundary and on new runs', async () => {
    const { c } = await registered({ workspace: 'Policy Co' });
    const orgId = (await c.request('GET', '/api/workspace')).body.id;
    await addSampleCatalog(orgId); // test fixture

    // NS-1002 was delivered 9 days ago: eligible with 30 days, not with a 5-day window.
    await c.request('PATCH', '/api/workspace', { body: { refundWindowDays: 5, allowCancellations: false, maxAgentSteps: 6 } });
    const refund = await createTicketRun(orgId, 'alex@example.com', 'Refund', 'Please refund NS-1002');
    expect(await processRun(refund.run.id)).toBe('completed');
    const check = await db.toolExecution.findFirstOrThrow({ where: { runId: refund.run.id, name: 'check_refund_eligibility' } });
    expect(check.output).toMatchObject({ eligible: false, code: 'OUTSIDE_WINDOW', reason: 'The 5-day refund window has passed.' });

    const cancel = await createTicketRun(orgId, 'alex@example.com', 'Cancel', 'Please cancel order NS-1001');
    await processRun(cancel.run.id);
    const denied = await db.toolExecution.findFirstOrThrow({ where: { runId: cancel.run.id, name: 'cancel_order' } });
    expect(denied).toMatchObject({ status: 'DENIED', error: expect.stringContaining('does not allow the agent to propose cancellations') });

    const created = await c.request('POST', '/api/tickets', { body: { email: 'priya@example.com', subject: 'Status', body: 'Where is NS-1004?' } });
    expect((await db.agentRun.findUniqueOrThrow({ where: { id: created.body.runId } })).maxSteps).toBe(6);
  });

  it('fails runs with a clear message when real AI is selected without a working key', async () => {
    const fx = await createFixture();
    await db.organization.update({ where: { id: fx.org.id }, data: { aiProvider: 'OPENAI' } });
    const { run, ticket } = await createTicketRun(fx.org.id, 'alex@example.com', 'x', 'hello there');
    expect(await processRun(run.id)).toBe('failed');
    expect((await db.agentRun.findUniqueOrThrow({ where: { id: run.id } })).lastError).toMatch(/no API key is configured/);
    expect((await db.supportTicket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe('NEEDS_ATTENTION');
  });
});

describe('integrations', () => {
  it('encrypts credentials, never returns them, and only marks verified keys as connected', async () => {
    const { c } = await registered({ workspace: 'Keys Inc' });
    const orgId = (await c.request('GET', '/api/workspace')).body.id;
    const key = 'sk-test' + randomBytes(16).toString('hex');
    setCredentialVerifier(async () => ({ ok: false, error: 'Incorrect API key provided' }));
    const failed = await c.request('PUT', '/api/integrations/openai', { body: { secret: key } });
    expect(failed.body).toMatchObject({ status: 'FAILED', lastError: 'Incorrect API key provided' });
    expect((await c.request('PATCH', '/api/workspace', { body: { aiProvider: 'OPENAI' } })).status).toBe(400);

    setCredentialVerifier(async () => ({ ok: true }));
    const ok = await c.request('PUT', '/api/integrations/openai', { body: { secret: key } });
    expect(ok.body).toMatchObject({ status: 'VERIFIED', secretHint: `…${key.slice(-4)}` });
    const row = await db.orgIntegration.findFirstOrThrow({ where: { orgId, provider: 'OPENAI' } });
    expect(row.encryptedSecret).not.toContain(key);
    expect(row.encryptedSecret).toMatch(/^v2:/);
    expect(decryptSecret(row.encryptedSecret)).toBe(key);
    const listed = await c.request('GET', '/api/integrations');
    expect(JSON.stringify(listed.body)).not.toContain(key);
    expect(listed.body.openai).toMatchObject({ configured: true, status: 'VERIFIED', inUse: false });
    expect(JSON.stringify(await db.auditEvent.findMany({ where: { orgId } }))).not.toContain(key);

    expect((await c.request('PATCH', '/api/workspace', { body: { aiProvider: 'OPENAI', aiModel: 'gpt-4.1' } })).body.settings).toMatchObject({ aiProvider: 'OPENAI', aiModel: 'gpt-4.1' });
    expect((await c.request('DELETE', '/api/integrations/openai')).status).toBe(409); // in use
  });

  it('refuses live Stripe keys and refuses storage without an encryption key', async () => {
    const { c } = await registered({ workspace: 'Pay Co' });
    const live = await c.request('PUT', '/api/integrations/stripe', { body: { secret: 'sk_live_abcdefghijklmnop' } });
    expect(live.body.details).toEqual(['Live Stripe keys are not accepted. Use a test-mode key (sk_test_…).']);
    const saved = process.env.ENCRYPTION_KEY;
    delete process.env.ENCRYPTION_KEY;
    try {
      expect((await c.request('PUT', '/api/integrations/stripe', { body: { secret: 'sk_test_abcdefghijklmnop' } })).status).toBe(503);
    } finally {
      process.env.ENCRYPTION_KEY = saved;
    }
  });
});

describe('one-click demo and overview metrics', () => {
  it('defaults regular workspaces to the sole server AI, preserves explicit mock choices, and locks public demos to mock', async () => {
    const oldKey = config.ai.openrouterApiKey;
    const oldModel = config.ai.openrouterModel;
    const oldOpenAi = config.ai.apiKey;
    config.ai.openrouterApiKey = 'sk-or-v1-test-only-server-key';
    config.ai.openrouterModel = 'test/free-tool-model';
    config.ai.apiKey = '';
    try {
      const { c } = await registered({ workspace: 'Real Store' });
      const initial = await c.request('GET', '/api/workspace');
      expect(initial.body.settings).toMatchObject({ aiProvider: 'OPENROUTER', aiModel: 'test/free-tool-model' });
      expect(initial.body.server.configuredAiProviders).toEqual([{ provider: 'OPENROUTER', model: 'test/free-tool-model' }]);
      expect(JSON.stringify(initial.body)).not.toContain('sk-or-v1-test-only-server-key');
      expect((await c.request('GET', '/api/integrations')).body.openrouter.serverKeyAvailable).toBe(true);
      expect((await c.request('PATCH', '/api/workspace', { body: { aiProvider: 'MOCK' } })).body.settings.aiProvider).toBe('MOCK');
      expect((await c.request('GET', '/api/workspace')).body.settings.aiProvider).toBe('MOCK');

      const demo = browserClient(srv.base);
      expect((await demo.request('POST', '/api/auth/demo')).status).toBe(201);
      expect((await demo.request('GET', '/api/workspace')).body.settings.aiProvider).toBe('MOCK');
      expect((await demo.request('PATCH', '/api/workspace', { body: { aiProvider: 'OPENROUTER' } })).status).toBe(403);
      expect((await demo.request('POST', '/api/workspaces', { body: { name: 'Escaped demo' } })).status).toBe(403);
    } finally {
      config.ai.openrouterApiKey = oldKey;
      config.ai.openrouterModel = oldModel;
      config.ai.apiKey = oldOpenAi;
    }
  });

  it('caps ticket runs that use the shared server AI key', async () => {
    const oldKey = config.ai.openrouterApiKey;
    const oldModel = config.ai.openrouterModel;
    const oldLimit = config.ai.sharedDailyRunLimit;
    config.ai.openrouterApiKey = 'sk-or-v1-test-only-server-key';
    config.ai.openrouterModel = 'test/free-tool-model';
    config.ai.sharedDailyRunLimit = 1;
    try {
      const { c } = await registered({ workspace: 'Quota Store' });
      const ticket = { email: 'alex@example.com', subject: 'Order status', body: 'Where is my order?' };
      expect((await c.request('POST', '/api/tickets', { body: ticket })).status).toBe(202);
      expect((await c.request('POST', '/api/tickets', { body: ticket })).status).toBe(429);
    } finally {
      config.ai.openrouterApiKey = oldKey;
      config.ai.openrouterModel = oldModel;
      config.ai.sharedDailyRunLimit = oldLimit;
    }
  });

  it('creates a labelled demo workspace with sample data and real agent runs', async () => {
    const c = browserClient(srv.base);
    const res = await c.request('POST', '/api/auth/demo');
    expect(res.status).toBe(201);
    expect(res.body.account.isDemo).toBe(true);
    expect(res.body.activeWorkspace).toMatchObject({ isDemo: true, onboardingCompleted: true, role: 'ADMIN' });
    const tickets = await c.request('GET', '/api/tickets');
    expect(tickets.body.total).toBe(3);
    const ws = await c.request('GET', '/api/workspace');
    expect(ws.body.settings).toMatchObject({ aiProvider: 'MOCK', paymentProvider: 'MOCK' });
    // Demo accounts cannot sign in with a password.
    expect((await browserClient(srv.base).request('POST', '/api/auth/login', { body: { email: res.body.account.email, password: PASSWORD } })).status).toBe(401);
  });

  it('aggregates metrics over all records, not a page of recent ones', async () => {
    const fx = await createFixture();
    for (let i = 0; i < 30; i++) await createTicketRun(fx.org.id, 'priya@example.com', `Status ${i}`, 'Where is NS-1004?');
    const runs = await db.agentRun.findMany({ where: { orgId: fx.org.id }, take: 3 });
    for (const r of runs) await processRun(r.id);
    const refundTicket = await createTicketRun(fx.org.id, 'alex@example.com', 'Refund', 'refund NS-1002');
    await processRun(refundTicket.run.id);
    const m = await srv.request('GET', '/api/metrics/overview', { token: fx.viewerToken });
    expect(m.body.tickets).toMatchObject({ total: 31, resolved: 3 });
    expect(m.body.approvals.pending).toBe(1);
    expect(m.body.runs).toMatchObject({ active: 27, completed: 3, waitingApproval: 1, failed: 0 });
    expect(m.body.resolution.sampleSize).toBe(3);
    expect(m.body.activity).toHaveLength(14);
    expect(m.body.activity.at(-1).tickets).toBe(31);
    expect(m.body.attention.pendingApprovals).toHaveLength(1);
    const list = await srv.request('GET', '/api/tickets?pageSize=10', { token: fx.viewerToken });
    expect(list.body).toMatchObject({ total: 31, pageSize: 10 });
    expect(list.body.items).toHaveLength(10);
  });
});

describe('server AI status and API version', () => {
  it('reports provider, model and a live check without exposing the key, and rejects router models', async () => {
    const { setAiStatusChecker } = await import('../src/ai-status.ts');
    const oldKey = config.ai.openrouterApiKey;
    const oldModel = config.ai.openrouterModel;
    config.ai.openrouterApiKey = 'sk-or-v1-test-only-server-key';
    config.ai.openrouterModel = 'test/free-tool-model';
    let checks = 0;
    setAiStatusChecker(async () => (checks++, { status: 'connected', keyValid: true, modelFound: true, supportsTools: true, free: true, error: null }));
    try {
      const { c } = await registered({ workspace: 'Status Store' });
      const status = await c.request('GET', '/api/ai/status');
      expect(status.body.providers).toEqual([expect.objectContaining({ provider: 'OPENROUTER', model: 'test/free-tool-model', status: 'connected', free: true, supportsTools: true })]);
      expect(JSON.stringify(status.body)).not.toContain('sk-or-v1-test-only-server-key');
      await c.request('GET', '/api/ai/status');
      expect(checks).toBe(1); // cached
      expect((await c.request('POST', '/api/ai/status/refresh')).status).toBe(200);
      expect(checks).toBe(2);
      const bad = await c.request('PATCH', '/api/workspace', { body: { aiModel: 'openrouter/auto' } });
      expect(bad.body.details).toEqual(['OpenRouter routers such as openrouter/auto may select paid models; choose an explicit model id']);
      const { API_VERSION } = await import('../src/version.ts');
      expect((await c.request('GET', '/health')).body).toEqual({ status: 'ok', apiVersion: API_VERSION });
    } finally {
      setAiStatusChecker(undefined);
      config.ai.openrouterApiKey = oldKey;
      config.ai.openrouterModel = oldModel;
    }
  });
});
