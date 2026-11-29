// Workspace settings, onboarding, members, emergency stop and integrations.
// Settings are validated, persisted, audited, and read by the agent and tool boundary.

import express from 'express';
import { audit } from '../audit.ts';
import { authenticate, HttpError, rateLimit, requireAdmin, type AuthedRequest } from '../auth.ts';
import { serverAiStatus } from '../ai-status.ts';
import { config, configuredAiProviders } from '../config.ts';
import { db, type Organization } from '../db.ts';
import { addSampleCatalog } from '../demo.ts';
import type { IntegrationProvider } from '../generated/prisma/enums.ts';
import { verifyCredential } from '../integrations/verify.ts';
import { log } from '../log.ts';
import { dispatchRun } from '../queue.ts';
import { decryptSecret, encryptionConfigured, encryptSecret, secretHint } from '../secrets.ts';
import { optionalInt } from '../validate.ts';
import { id } from './app.ts';
import { commerceStatus } from './integrations.ts';
import { usageSummary } from '../usage.ts';

const PROVIDERS: Record<string, IntegrationProvider> = { openai: 'OPENAI', openrouter: 'OPENROUTER', stripe: 'STRIPE' };

function workspaceView(org: Organization) {
  return {
    id: org.id,
    name: org.name,
    slug: org.slug,
    isDemo: org.isDemo,
    agentPaused: org.agentPaused,
    pausedAt: org.pausedAt,
    onboardingCompleted: Boolean(org.onboardingCompletedAt),
    intakeUrl: `/api/public/orgs/${org.slug}/tickets`,
    settings: {
      aiProvider: org.aiProvider,
      aiModel: org.aiModel,
      paymentProvider: org.paymentProvider,
      refundWindowDays: org.refundWindowDays,
      maxAgentRefundCents: org.maxAgentRefundCents,
      allowCancellations: org.allowCancellations,
      maxAgentSteps: org.maxAgentSteps,
      maxToolCallsPerRun: org.maxToolCallsPerRun,
      agentTimeoutMs: org.agentTimeoutMs,
      livePaymentsEnabled: org.livePaymentsEnabled,
      emailAutomationEnabled: org.emailAutomationEnabled,
    },
    server: {
      agentEnabledGlobally: config.agentEnabled,
      encryptionConfigured: encryptionConfigured(),
      configuredAiProviders: configuredAiProviders(),
      livePaymentsAllowed: config.payments.allowLivePayments && config.features.payments,
      features: { shopify: config.features.shopify, payments: config.features.payments },
      shopifyConfigured: Boolean(config.shopify.apiKey),
      gmailConfigured: Boolean(config.google.clientId),
    },
  };
}

async function providerReady(orgId: string, provider: IntegrationProvider) {
  const row = await db.orgIntegration.findUnique({ where: { orgId_provider: { orgId, provider } } });
  if (row?.status === 'VERIFIED') return true;
  return provider === 'OPENAI' ? Boolean(config.ai.apiKey && config.ai.model) : provider === 'OPENROUTER' ? Boolean(config.ai.openrouterApiKey && config.ai.openrouterModel) : config.payments.stripeSecretKey.startsWith('sk_test_');
}

export function settingsRouter() {
  const api = express.Router();
  api.use(authenticate);

  api.get('/workspace', async (req: AuthedRequest, res) => {
    res.json(workspaceView(await db.organization.findUniqueOrThrow({ where: { id: req.user!.orgId } })));
  });

  api.patch('/workspace', requireAdmin, async (req: AuthedRequest, res) => {
    const user = req.user!;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const allowed = new Set(['name', 'aiProvider', 'aiModel', 'paymentProvider', 'refundWindowDays', 'maxAgentRefundCents', 'allowCancellations', 'maxAgentSteps', 'maxToolCallsPerRun', 'agentTimeoutMs', 'livePaymentsEnabled', 'emailAutomationEnabled']);
    const errors: string[] = Object.keys(body).filter((k) => !allowed.has(k)).map((k) => `unexpected field "${k}"`);
    const data: Partial<Organization> = {};
    if (body.name !== undefined) {
      if (typeof body.name !== 'string' || body.name.trim().length < 2 || body.name.trim().length > 80) errors.push('"name" must be 2-80 characters');
      else data.name = body.name.trim();
    }
    if (body.aiProvider !== undefined) {
      if (body.aiProvider !== 'MOCK' && body.aiProvider !== 'OPENAI' && body.aiProvider !== 'OPENROUTER') errors.push('"aiProvider" must be MOCK, OPENAI or OPENROUTER');
      else data.aiProvider = body.aiProvider;
    }
    if (body.paymentProvider !== undefined) {
      if (body.paymentProvider !== 'MOCK' && body.paymentProvider !== 'STRIPE') errors.push('"paymentProvider" must be MOCK or STRIPE');
      else data.paymentProvider = body.paymentProvider;
    }
    if (body.aiModel !== undefined) {
      if (typeof body.aiModel !== 'string' || !/^[A-Za-z0-9._:/-]{2,128}$/.test(body.aiModel)) errors.push('"aiModel" must be a valid model id');
      else if (body.aiModel.startsWith('openrouter/')) errors.push('OpenRouter routers such as openrouter/auto may select paid models; choose an explicit model id');
      else data.aiModel = body.aiModel;
    }
    for (const key of ['livePaymentsEnabled', 'emailAutomationEnabled'] as const) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== 'boolean') errors.push(`"${key}" must be true or false`);
      else data[key] = body[key];
    }
    if (body.allowCancellations !== undefined) {
      if (typeof body.allowCancellations !== 'boolean') errors.push('"allowCancellations" must be true or false');
      else data.allowCancellations = body.allowCancellations;
    }
    const ints: [keyof Organization, number, number][] = [
      ['refundWindowDays', 1, 365],
      ['maxAgentRefundCents', 100, 10_000_000],
      ['maxAgentSteps', 3, 50],
      ['maxToolCallsPerRun', 5, 200],
      ['agentTimeoutMs', 10_000, 600_000],
    ];
    for (const [key, min, max] of ints) {
      const v = optionalInt(body, key, min, max, errors);
      if (v !== undefined) (data as Record<string, unknown>)[key] = v;
    }
    if (errors.length) throw new HttpError(400, 'Validation failed', errors);
    // Real providers can only be selected once a working credential exists.
    const current = await db.organization.findUniqueOrThrow({ where: { id: user.orgId } });
    const chosenProvider = data.aiProvider ?? current.aiProvider;
    if (current.isDemo && chosenProvider !== 'MOCK') throw new HttpError(403, 'Demo workspaces can only use simulated AI');
    if (!config.features.payments && (data.livePaymentsEnabled === true || data.paymentProvider === 'STRIPE')) {
      throw new HttpError(403, 'Real-money refunds and Stripe refunds are not enabled on this server (FEATURE_PAYMENTS).');
    }
    if (data.livePaymentsEnabled === true) {
      if (current.isDemo) throw new HttpError(403, 'Demo workspaces cannot enable live payments');
      // Real-money refunds require server-side authorization in addition to the admin's choice.
      if (!config.payments.allowLivePayments) throw new HttpError(403, 'Live payments are not allowed on this server (ALLOW_LIVE_PAYMENTS is not set)');
      if (req.authMethod !== 'session') throw new HttpError(403, 'Enabling live payments requires a signed-in administrator');
      Object.assign(data, { livePaymentsEnabledAt: new Date(), livePaymentsEnabledById: user.id });
    }
    if (data.livePaymentsEnabled === false) Object.assign(data, { livePaymentsEnabledAt: null, livePaymentsEnabledById: null });
    if (data.emailAutomationEnabled === true && current.isDemo) throw new HttpError(403, 'Demo workspaces have no mailbox to automate');
    if (data.aiProvider === 'OPENAI' && !(await providerReady(user.orgId, 'OPENAI'))) {
      throw new HttpError(400, 'Validation failed', ['Connect and verify an OpenAI API key before switching to real AI']);
    }
    if (data.aiProvider === 'OPENROUTER' && !(await providerReady(user.orgId, 'OPENROUTER'))) {
      throw new HttpError(400, 'Validation failed', ['Connect and verify an OpenRouter API key before switching to real AI']);
    }
    if (data.aiProvider === 'OPENROUTER' && !data.aiModel) {
      if (!config.ai.openrouterModel) throw new HttpError(400, 'Validation failed', ['Set an OpenRouter model in the form or OPENROUTER_MODEL on the server']);
      data.aiModel = config.ai.openrouterModel;
    }
    if (data.paymentProvider === 'STRIPE' && !(await providerReady(user.orgId, 'STRIPE'))) {
      throw new HttpError(400, 'Validation failed', ['Connect and verify a Stripe test key before switching to Stripe']);
    }
    const before = current;
    const changes = Object.fromEntries(Object.entries(data).filter(([k]) => k !== 'livePaymentsEnabledAt' && k !== 'livePaymentsEnabledById').filter(([k, v]) => (before as Record<string, unknown>)[k] !== v).map(([k, v]) => [k, { from: (before as Record<string, unknown>)[k], to: v }]));
    const org = await db.$transaction(async (tx) => {
      const org = await tx.organization.update({ where: { id: user.orgId }, data });
      if (Object.keys(changes).length) await audit({ orgId: user.orgId, actorType: 'USER', actorId: user.id, action: 'workspace.settings_updated', data: { changes } }, tx);
      return org;
    });
    res.json(workspaceView(org));
  });

  api.post('/workspace/sample-data', requireAdmin, async (req: AuthedRequest, res) => {
    // Fictional commerce data lives only in explicitly designated demo workspaces.
    const ws = await db.organization.findUniqueOrThrow({ where: { id: req.user!.orgId }, select: { isDemo: true } });
    if (!ws.isDemo) throw new HttpError(403, 'Sample data is only available in demo workspaces. Open the interactive demo to explore it.');
    const result = await addSampleCatalog(req.user!.orgId);
    await audit({ orgId: req.user!.orgId, actorType: 'USER', actorId: req.user!.id, action: 'workspace.sample_data_added', data: result });
    res.json(result);
  });

  api.post('/workspace/onboarding/complete', requireAdmin, async (req: AuthedRequest, res) => {
    const org = await db.organization.update({ where: { id: req.user!.orgId }, data: { onboardingCompletedAt: new Date() } });
    await audit({ orgId: org.id, actorType: 'USER', actorId: req.user!.id, action: 'workspace.onboarding_completed' });
    res.json(workspaceView(org));
  });

  // ---- Server AI status (provider, model, live connection check; never the key) ------------
  api.get('/ai/status', async (_req: AuthedRequest, res) => {
    res.json({ providers: await serverAiStatus() });
  });

  api.get('/usage', async (req: AuthedRequest, res) => {
    res.json(await usageSummary(req.user!.orgId));
  });

  api.post('/ai/status/refresh', requireAdmin, async (req: AuthedRequest, res) => {
    await rateLimit('ai-status-refresh', req.user!.orgId, 6, 600);
    res.json({ providers: await serverAiStatus({ refresh: true }) });
  });

  // ---- Members ---------------------------------------------------------------------------
  api.get('/workspace/members', async (req: AuthedRequest, res) => {
    const members = await db.user.findMany({
      where: { orgId: req.user!.orgId },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, email: true, role: true, createdAt: true, accountId: true, apiTokenHash: true },
    });
    res.json(members.map(({ apiTokenHash, accountId, ...m }) => ({ ...m, canSignIn: Boolean(accountId), hasApiToken: Boolean(apiTokenHash), isYou: m.id === req.user!.id })));
  });

  api.post('/workspace/members', requireAdmin, async (req: AuthedRequest, res) => {
    const user = req.user!;
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const role = req.body?.role === 'ADMIN' ? 'ADMIN' : req.body?.role === 'VIEWER' ? 'VIEWER' : null;
    if (!email || !role) throw new HttpError(400, 'Validation failed', ['"email" and "role" (ADMIN or VIEWER) are required']);
    const account = await db.account.findUnique({ where: { email } });
    if (!account || account.isDemo) throw new HttpError(404, 'No OpsDesk account uses that email. Ask them to sign up first.');
    const exists = await db.user.findFirst({ where: { orgId: user.orgId, OR: [{ accountId: account.id }, { email }] } });
    if (exists) throw new HttpError(409, 'That person is already a member');
    const member = await db.user.create({ data: { orgId: user.orgId, accountId: account.id, email, name: account.name, role } });
    await audit({ orgId: user.orgId, actorType: 'USER', actorId: user.id, action: 'workspace.member_added', data: { memberId: member.id, email, role } });
    res.status(201).json({ id: member.id });
  });

  api.delete('/workspace/members/:id', requireAdmin, async (req: AuthedRequest, res) => {
    const user = req.user!;
    const member = await db.user.findFirst({ where: { id: id(req.params.id), orgId: user.orgId } });
    if (!member) throw new HttpError(404, 'Not found');
    if (member.id === user.id) throw new HttpError(400, 'You cannot remove yourself');
    if (await db.approvalRequest.count({ where: { decidedById: member.id } })) {
      throw new HttpError(409, 'This member has decided approvals and is kept for the audit trail');
    }
    await db.user.delete({ where: { id: member.id } });
    await audit({ orgId: user.orgId, actorType: 'USER', actorId: user.id, action: 'workspace.member_removed', data: { memberId: member.id, email: member.email } });
    res.json({ ok: true });
  });

  // ---- Emergency stop --------------------------------------------------------------------
  api.post('/agent/kill-switch', requireAdmin, async (req: AuthedRequest, res) => {
    const user = req.user!;
    if (typeof req.body?.paused !== 'boolean' || Object.keys(req.body).length !== 1) throw new HttpError(400, 'Validation failed', ['"paused" must be a boolean']);
    const paused: boolean = req.body.paused;
    await db.$transaction(async (tx) => {
      await tx.organization.update({ where: { id: user.orgId }, data: { agentPaused: paused, pausedAt: paused ? new Date() : null } });
      await audit({ orgId: user.orgId, actorType: 'USER', actorId: user.id, action: paused ? 'agent.paused' : 'agent.resumed' }, tx);
    });
    if (!paused) {
      const queued = await db.agentRun.findMany({ where: { orgId: user.orgId, status: 'QUEUED' }, select: { id: true }, take: 200 });
      for (const run of queued) await dispatchRun(user.orgId, run.id);
    }
    log.warn(paused ? 'Agent paused by kill switch' : 'Agent resumed', { orgId: user.orgId, userId: user.id });
    res.json({ agentPaused: paused });
  });

  // ---- Integrations ----------------------------------------------------------------------
  api.get('/integrations', async (req: AuthedRequest, res) => {
    const orgId = req.user!.orgId;
    const [org, rows] = await Promise.all([db.organization.findUniqueOrThrow({ where: { id: orgId } }), db.orgIntegration.findMany({ where: { orgId } })]);
    const view = (provider: IntegrationProvider) => {
      const row = rows.find((r) => r.provider === provider);
      return row
        ? { configured: true, status: row.status, secretHint: row.secretHint, lastCheckedAt: row.lastCheckedAt, lastError: row.lastError, updatedAt: row.updatedAt }
        : { configured: false, status: null, secretHint: null, lastCheckedAt: null, lastError: null, updatedAt: null };
    };
    res.json({
      encryptionConfigured: encryptionConfigured(),
      openai: { ...view('OPENAI'), inUse: org.aiProvider === 'OPENAI', serverKeyAvailable: Boolean(config.ai.apiKey) },
      openrouter: { ...view('OPENROUTER'), inUse: org.aiProvider === 'OPENROUTER', serverKeyAvailable: Boolean(config.ai.openrouterApiKey && config.ai.openrouterModel) },
      stripe: { ...view('STRIPE'), inUse: org.paymentProvider === 'STRIPE', serverKeyAvailable: config.payments.stripeSecretKey.startsWith('sk_test_') },
      aiProvider: org.aiProvider,
      aiModel: org.aiModel,
      paymentProvider: org.paymentProvider,
      commerce: await commerceStatus(orgId),
    });
  });

  api.put('/integrations/:provider', requireAdmin, async (req: AuthedRequest, res) => {
    const user = req.user!;
    const provider = PROVIDERS[String(req.params.provider)];
    if (!provider) throw new HttpError(404, 'Not found');
    const secret = typeof req.body?.secret === 'string' ? req.body.secret.trim() : '';
    if (provider === 'OPENAI' && !/^sk-[A-Za-z0-9_-]{20,}$/.test(secret)) throw new HttpError(400, 'Validation failed', ['That does not look like an OpenAI API key (sk-…)']);
    if (provider === 'OPENROUTER' && !/^sk-or-v1-[A-Za-z0-9]{20,}$/.test(secret)) throw new HttpError(400, 'Validation failed', ['That does not look like an OpenRouter API key (sk-or-v1-…)']);
    if (provider === 'STRIPE' && !config.features.payments) throw new HttpError(403, 'Stripe refunds are not enabled on this server (FEATURE_PAYMENTS).');
    if (provider === 'STRIPE') {
      if (secret.startsWith('sk_live_') || secret.startsWith('rk_live_')) throw new HttpError(400, 'Validation failed', ['Live Stripe keys are not accepted. Use a test-mode key (sk_test_…).']);
      if (!/^sk_test_[A-Za-z0-9]{10,}$/.test(secret)) throw new HttpError(400, 'Validation failed', ['That does not look like a Stripe test secret key (sk_test_…)']);
    }
    if (!encryptionConfigured()) throw new HttpError(503, 'Credential storage is disabled: the server has no ENCRYPTION_KEY configured');
    const check = await verifyCredential(provider, secret);
    const data = {
      encryptedSecret: encryptSecret(secret),
      secretHint: secretHint(secret),
      status: check.ok ? ('VERIFIED' as const) : ('FAILED' as const),
      lastCheckedAt: new Date(),
      lastError: check.ok ? null : check.error,
      updatedById: user.id,
    };
    await db.orgIntegration.upsert({ where: { orgId_provider: { orgId: user.orgId, provider } }, update: data, create: { orgId: user.orgId, provider, ...data } });
    // Never log or audit the secret itself.
    await audit({ orgId: user.orgId, actorType: 'USER', actorId: user.id, action: 'integration.credential_saved', data: { provider, verified: check.ok, hint: data.secretHint } });
    res.json({ provider, status: data.status, secretHint: data.secretHint, lastError: data.lastError });
  });

  api.post('/integrations/:provider/verify', requireAdmin, async (req: AuthedRequest, res) => {
    const user = req.user!;
    const provider = PROVIDERS[String(req.params.provider)];
    if (!provider) throw new HttpError(404, 'Not found');
    const row = await db.orgIntegration.findUnique({ where: { orgId_provider: { orgId: user.orgId, provider } } });
    if (!row) throw new HttpError(404, 'No credential saved for this integration');
    const check = await verifyCredential(provider, decryptSecret(row.encryptedSecret));
    const updated = await db.orgIntegration.update({
      where: { id: row.id },
      data: { status: check.ok ? 'VERIFIED' : 'FAILED', lastCheckedAt: new Date(), lastError: check.ok ? null : check.error },
    });
    await audit({ orgId: user.orgId, actorType: 'USER', actorId: user.id, action: 'integration.verified', data: { provider, ok: check.ok } });
    res.json({ provider, status: updated.status, lastError: updated.lastError });
  });

  api.delete('/integrations/:provider', requireAdmin, async (req: AuthedRequest, res) => {
    const user = req.user!;
    const provider = PROVIDERS[String(req.params.provider)];
    if (!provider) throw new HttpError(404, 'Not found');
    const org = await db.organization.findUniqueOrThrow({ where: { id: user.orgId } });
    if ((provider === 'OPENAI' && org.aiProvider === 'OPENAI') || (provider === 'OPENROUTER' && org.aiProvider === 'OPENROUTER') || (provider === 'STRIPE' && org.paymentProvider === 'STRIPE')) {
      throw new HttpError(409, 'This integration is in use. Switch the workspace back to the simulated provider first.');
    }
    await db.orgIntegration.deleteMany({ where: { orgId: user.orgId, provider } });
    await audit({ orgId: user.orgId, actorType: 'USER', actorId: user.id, action: 'integration.disconnected', data: { provider } });
    res.json({ ok: true });
  });

  return api;
}
