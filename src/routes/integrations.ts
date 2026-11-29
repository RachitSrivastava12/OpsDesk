// Shopify and Gmail connections: OAuth start/callback, status, sync, settings, disconnect, and the
// public webhook endpoints (Shopify webhooks, Gmail Pub/Sub push).
//
// OAuth hardening:
// - The flow can only be started by a workspace administrator in a browser session.
// - `state` is 32 random bytes, stored only as a SHA-256 hash, single-use, valid for 10 minutes, and
//   bound to the session, workspace and user that started the flow. The callback must arrive in the
//   same browser session.
// - Shopify callbacks must carry a valid HMAC and the exact shop the flow was started for.
// - Gmail uses PKCE (S256); the verifier is stored encrypted and bound to the state row.
// - Callbacks only ever redirect to fixed in-app paths (no user-controlled redirect targets).

import express, { type Request, type Response } from 'express';
import { randomBytes } from 'node:crypto';
import { audit, sha256 } from '../audit.ts';
import { authenticate, HttpError, loadSession, rateLimit, requireAdmin, type AuthedRequest } from '../auth.ts';
import { config } from '../config.ts';
import { db, Prisma } from '../db.ts';
import { enqueueJob } from '../jobs.ts';
import {
  ALL_INBOX_MAX_BACKFILL_DAYS,
  exchangeGmailCode,
  getProfile,
  gmailAccessToken,
  gmailAuthorizeUrl,
  gmailConfigured,
  gmailTokenData,
  grantedAllScopes,
  IMPORT_FROM_GRACE_MS,
  ingestionConfigured,
  listLabels,
  pkcePair,
  revokeGoogleToken,
  startWatch,
  stopWatch,
  verifyPushToken,
} from '../integrations/gmail.ts';
import {
  authorizeUrl,
  exchangeCode,
  graphql,
  missingScopes,
  normalizeShopDomain,
  registerWebhooks,
  shopifyConfigured,
  tokenData,
  verifyQueryHmac,
  verifyWebhookHmac,
} from '../integrations/shopify.ts';
import { errorMessage, log } from '../log.ts';
import { decryptSecret, encryptionConfigured, encryptSecret } from '../secrets.ts';

const STATE_TTL_MS = 10 * 60_000;

function done(res: Response, provider: string, error?: string) {
  const q = new URLSearchParams(error ? { provider, error: error.slice(0, 200) } : { connected: provider });
  res.redirect(303, `/app/integrations?${q}`);
}

async function createState(req: AuthedRequest, provider: 'shopify' | 'gmail', extra: { shopDomain?: string; verifier?: string } = {}) {
  if (req.authMethod !== 'session' || !req.session) throw new HttpError(400, 'Connecting an integration requires signing in with a browser');
  const state = randomBytes(32).toString('base64url');
  await db.oAuthState.create({
    data: {
      stateHash: sha256(state),
      provider,
      orgId: req.user!.orgId,
      userId: req.user!.id,
      sessionId: req.session.id,
      shopDomain: extra.shopDomain ?? null,
      encryptedVerifier: extra.verifier ? encryptSecret(extra.verifier, `oauth:${sha256(state)}`) : null,
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    },
  });
  return state;
}

/** Validates and consumes an OAuth state for the current browser session. */
async function consumeState(req: Request, provider: 'shopify' | 'gmail', state: unknown) {
  if (typeof state !== 'string' || state.length < 20 || state.length > 100) throw new Error('Missing or invalid state. Start the connection again from OpsDesk.');
  const session = await loadSession(req);
  if (!session) throw new Error('Your session ended. Sign in and start the connection again.');
  const row = await db.oAuthState.findUnique({ where: { stateHash: sha256(state) } });
  if (!row || row.provider !== provider || row.sessionId !== session.id) throw new Error('This authorization was not started from this browser session. Start the connection again.');
  if (row.usedAt) throw new Error('This authorization link was already used. Start the connection again.');
  if (row.expiresAt < new Date()) throw new Error('The authorization took too long and expired. Start the connection again.');
  const claimed = await db.oAuthState.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
  if (!claimed.count) throw new Error('This authorization link was already used. Start the connection again.');
  const member = await db.user.findFirst({ where: { id: row.userId, orgId: row.orgId, accountId: session.accountId, role: 'ADMIN' } });
  if (!member) throw new Error('Only workspace administrators can connect integrations.');
  const verifier = row.encryptedVerifier ? decryptSecret(row.encryptedVerifier, `oauth:${row.stateHash}`) : null;
  return { ...row, verifier, member };
}

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

/** Status shown on the Integrations page. Distinguishes server config, authorization, sync and health. */
export async function commerceStatus(orgId: string) {
  const [org, store, gmail, events, orders, tickets] = await Promise.all([
    db.organization.findUniqueOrThrow({ where: { id: orgId } }),
    db.shopifyStore.findUnique({ where: { orgId } }),
    db.gmailAccount.findUnique({ where: { orgId } }),
    db.webhookEvent.findMany({ where: { orgId, status: 'FAILED' }, orderBy: { receivedAt: 'desc' }, take: 5, select: { topic: true, error: true, receivedAt: true, provider: true } }),
    db.order.count({ where: { orgId, source: 'SHOPIFY' } }),
    db.supportTicket.count({ where: { orgId, source: 'GMAIL' } }),
  ]);
  const health = (status?: string, syncStatus?: string, lastSyncAt?: Date | null) => {
    if (!status || status === 'DISCONNECTED') return 'not_connected';
    if (status === 'PENDING') return 'authorizing';
    if (status === 'REVOKED' || status === 'UNINSTALLED') return 'disconnected';
    if (status === 'ERROR' || syncStatus === 'FAILED') return 'degraded';
    if (!lastSyncAt) return syncStatus === 'RUNNING' ? 'syncing' : 'awaiting_sync';
    return 'operational';
  };
  return {
    demo: org.isDemo,
    shopify: {
      comingSoon: !config.features.shopify,
      serverConfigured: shopifyConfigured(),
      publicWebhooks: config.appUrl.startsWith('https://'),
      health: health(store?.status, store?.syncStatus, store?.lastSyncAt),
      status: store?.status ?? null,
      shop: store && store.status !== 'DISCONNECTED' ? store.shopDomain : null,
      shopName: store?.shopName ?? null,
      scopes: store?.scopes ? store.scopes.split(',') : [],
      canRefund: Boolean(store?.scopes.split(',').includes('write_orders')),
      syncStatus: store?.syncStatus ?? null,
      syncProgress: store?.syncProgress ?? {},
      lastSyncAt: iso(store?.lastSyncAt),
      webhooksRegisteredAt: iso(store?.webhooksRegisteredAt),
      webhookError: store?.webhookError ?? null,
      webhookCheckedAt: iso(store?.webhookCheckedAt),
      lastError: store?.lastError ?? null,
      lastErrorAt: iso(store?.lastErrorAt),
      connectedAt: iso(store?.connectedAt),
      importedOrders: orders,
    },
    gmail: {
      serverConfigured: gmailConfigured(),
      pushConfigured: Boolean(config.google.pubsubTopic),
      health: health(gmail?.status, gmail?.syncStatus, ingestionConfigured(gmail) ? gmail!.lastSyncAt : null),
      status: gmail?.status ?? null,
      mailbox: gmail && gmail.status !== 'DISCONNECTED' ? gmail.emailAddress : null,
      ingestionMode: gmail?.ingestionMode ?? 'LABEL',
      /** True once something will be imported: a label is chosen, or all-incoming mode was confirmed. */
      ingestionConfigured: ingestionConfigured(gmail),
      ingestionConfirmedAt: iso(gmail?.ingestionConfirmedAt),
      importFrom: iso(gmail?.importFrom),
      allInboxMaxBackfillDays: ALL_INBOX_MAX_BACKFILL_DAYS,
      labelId: gmail?.labelId ?? null,
      labelName: gmail?.labelName ?? null,
      backfillDays: gmail?.backfillDays ?? 2,
      syncStatus: gmail?.syncStatus ?? null,
      lastSyncAt: iso(gmail?.lastSyncAt),
      watchExpiresAt: iso(gmail?.watchExpiresAt),
      watchError: gmail?.watchError ?? null,
      lastError: gmail?.lastError ?? null,
      lastErrorAt: iso(gmail?.lastErrorAt),
      connectedAt: iso(gmail?.connectedAt),
      ingestedTickets: tickets,
      automationEnabled: org.emailAutomationEnabled,
    },
    payments: {
      comingSoon: !config.features.payments,
      // Refunds of Shopify test orders (development stores) move no money and only need Shopify.
      shopifyTestRefunds: config.features.shopify && !org.isDemo,
      livePaymentsServerAllowed: config.payments.allowLivePayments && config.features.payments,
      livePaymentsEnabled: org.livePaymentsEnabled,
    },
    recentErrors: events.map((e) => ({ provider: e.provider, topic: e.topic, error: e.error, at: e.receivedAt })),
  };
}

export const SHOPIFY_COMING_SOON = 'The Shopify integration is not enabled on this server.';

export function integrationsRouter() {
  const r = express.Router();

  // ---- OAuth callbacks (top-level browser navigations; authenticated by state + session) --------
  r.get('/integrations/shopify/callback', async (req, res) => {
    const q = Object.fromEntries(Object.entries(req.query).map(([k, v]) => [k, Array.isArray(v) ? v.map(String) : String(v)]));
    try {
      if (!config.features.shopify) throw new Error(SHOPIFY_COMING_SOON);
      if (!shopifyConfigured()) throw new Error('Shopify is not configured on this server');
      if (!verifyQueryHmac(q)) throw new Error('Shopify signature check failed. Start the connection again.');
      const shop = normalizeShopDomain(q.shop);
      if (!shop) throw new Error('Invalid store domain');
      const ts = Number(q.timestamp);
      if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 15 * 60) throw new Error('The authorization response is too old. Start the connection again.');
      const state = await consumeState(req, 'shopify', q.state);
      if (state.shopDomain !== shop) throw new Error('The store that authorized does not match the store you entered');
      if (typeof q.code !== 'string' || !/^[A-Za-z0-9_-]{8,200}$/.test(q.code)) throw new Error('Missing authorization code');
      const conflict = await db.shopifyStore.findUnique({ where: { activeShopDomain: shop } });
      if (conflict && conflict.orgId !== state.orgId) throw new Error('This store is already connected to another OpsDesk workspace. Disconnect it there first.');

      const tokens = await exchangeCode(shop, q.code);
      const missing = missingScopes(tokens.scope ?? '');
      if (missing.length) throw new Error(`Shopify did not grant the required permissions: ${missing.join(', ')}`);
      const existing = await db.shopifyStore.findUnique({ where: { orgId: state.orgId } });
      const sameShop = existing?.shopDomain === shop;
      const store = await db.shopifyStore.upsert({
        where: { orgId: state.orgId },
        create: { orgId: state.orgId, shopDomain: shop, status: 'PENDING' },
        update: { shopDomain: shop, status: 'PENDING', ...(sameShop ? {} : { syncHighWater: null, syncCursor: null, syncProgress: {}, lastSyncAt: null, webhooksRegisteredAt: null }) },
      });
      try {
        await db.shopifyStore.update({
          where: { id: store.id },
          data: { ...tokenData(store, tokens), activeShopDomain: shop, status: 'CONNECTED', connectedAt: new Date(), disconnectedAt: null, lastError: null, syncStatus: 'IDLE' },
        });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new Error('This store is already connected to another OpsDesk workspace.');
        throw error;
      }
      const shopInfo = await graphql<{ shop: { name: string } }>(store.id, '{ shop { name } }').catch(() => null);
      if (shopInfo) await db.shopifyStore.update({ where: { id: store.id }, data: { shopName: shopInfo.shop.name.slice(0, 200) } });
      await registerWebhooks(store.id).catch((e: unknown) => log.warn('Webhook registration failed', { error: errorMessage(e) }));
      await enqueueJob({ kind: 'shopify-sync', storeId: store.id, full: true });
      await audit({ orgId: state.orgId, actorType: 'USER', actorId: state.userId, action: 'integration.shopify_connected', data: { shop, scopes: tokens.scope } });
      done(res, 'shopify');
    } catch (error) {
      log.warn('Shopify OAuth callback rejected', { error: errorMessage(error) });
      done(res, 'shopify', errorMessage(error));
    }
  });

  /** Installs started from the Shopify admin land here: verify and send the merchant into OpsDesk. */
  r.get('/integrations/shopify/install', (req, res) => {
    const q = Object.fromEntries(Object.entries(req.query).map(([k, v]) => [k, String(v)]));
    const shop = normalizeShopDomain(q.shop);
    if (!config.features.shopify || !shopifyConfigured() || !shop || !verifyQueryHmac(q)) {
      res.status(400).send('Invalid Shopify request');
      return;
    }
    res.redirect(303, `/app/integrations?${new URLSearchParams({ shop })}`);
  });

  r.get('/integrations/gmail/callback', async (req, res) => {
    try {
      if (!gmailConfigured()) throw new Error('Gmail is not configured on this server');
      if (req.query.error) throw new Error(req.query.error === 'access_denied' ? 'Access was not granted in Google' : 'Google returned an error');
      const state = await consumeState(req, 'gmail', req.query.state);
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      if (!code || code.length > 1000) throw new Error('Missing authorization code');
      if (!state.verifier) throw new Error('Missing PKCE verifier');
      const tokens = await exchangeGmailCode(code, state.verifier);
      if (!grantedAllScopes(tokens.scope)) throw new Error('Google did not grant both "read" and "send" Gmail permissions. Reconnect and allow both.');
      const profile = await getProfile('', tokens.access_token);
      const mailbox = profile.emailAddress.toLowerCase();
      const conflict = await db.gmailAccount.findUnique({ where: { activeEmailAddress: mailbox } });
      if (conflict && conflict.orgId !== state.orgId) throw new Error('This mailbox is already connected to another OpsDesk workspace.');
      const existing = await db.gmailAccount.findUnique({ where: { orgId: state.orgId } });
      if (!tokens.refresh_token && !(existing?.encryptedRefreshToken && existing.emailAddress === mailbox)) {
        throw new Error('Google did not return a refresh token. Remove OpsDesk from your Google account permissions and connect again.');
      }
      const same = existing?.emailAddress === mailbox;
      const account = await db.gmailAccount.upsert({
        where: { orgId: state.orgId },
        create: { orgId: state.orgId, emailAddress: mailbox, status: 'PENDING' },
        // A different mailbox starts unconfigured in label mode: all-incoming access is never carried
        // over to a mailbox the administrator did not confirm it for.
        update: {
          emailAddress: mailbox,
          ...(same ? {} : { ingestionMode: 'LABEL', ingestionConfirmedAt: null, ingestionConfirmedBy: null, importFrom: null, labelId: null, labelName: null, historyId: null, lastSyncAt: null, watchExpiresAt: null }),
        },
      });
      try {
        await db.gmailAccount.update({
          where: { id: account.id },
          data: { ...gmailTokenData(account, tokens), activeEmailAddress: mailbox, status: 'CONNECTED', connectedAt: same && account.connectedAt ? account.connectedAt : new Date(), disconnectedAt: null, lastError: null, syncStatus: 'IDLE' },
        });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new Error('This mailbox is already connected to another OpsDesk workspace.');
        throw error;
      }
      if (same && ingestionConfigured(account)) {
        await startWatch(account.id);
        await enqueueJob({ kind: 'gmail-sync', accountId: account.id });
      }
      await audit({ orgId: state.orgId, actorType: 'USER', actorId: state.userId, action: 'integration.gmail_connected', data: { mailbox } });
      done(res, 'gmail');
    } catch (error) {
      log.warn('Gmail OAuth callback rejected', { error: errorMessage(error) });
      done(res, 'gmail', errorMessage(error));
    }
  });

  // ---- Authenticated management API ------------------------------------------------------------
  const api = express.Router();
  api.use(authenticate);

  const notDemo = (req: AuthedRequest) => db.organization.findUniqueOrThrow({ where: { id: req.user!.orgId } }).then((org) => {
    if (org.isDemo) throw new HttpError(403, 'Demo workspaces use sample data only and cannot connect real stores or mailboxes');
    return org;
  });
  const needEncryption = () => {
    if (!encryptionConfigured()) throw new HttpError(503, 'Credential storage is disabled: the server has no ENCRYPTION_KEY configured');
  };

  api.get('/integrations/status', async (req: AuthedRequest, res) => {
    res.json(await commerceStatus(req.user!.orgId));
  });

  api.post('/integrations/shopify/connect', requireAdmin, async (req: AuthedRequest, res) => {
    if (!config.features.shopify) throw new HttpError(403, SHOPIFY_COMING_SOON);
    await notDemo(req);
    if (!shopifyConfigured()) throw new HttpError(503, 'Shopify is not configured on this server (SHOPIFY_API_KEY / SHOPIFY_API_SECRET)');
    needEncryption();
    await rateLimit('oauth-start', req.user!.orgId, 20, 3600);
    const shop = normalizeShopDomain(req.body?.shop);
    if (!shop) throw new HttpError(400, 'Validation failed', ['Enter your store’s myshopify.com address, e.g. my-store.myshopify.com']);
    const state = await createState(req, 'shopify', { shopDomain: shop });
    res.json({ authorizeUrl: authorizeUrl(shop, state) });
  });

  api.post('/integrations/shopify/sync', requireAdmin, async (req: AuthedRequest, res) => {
    const store = await db.shopifyStore.findUnique({ where: { orgId: req.user!.orgId } });
    if (!store || (store.status !== 'CONNECTED' && store.status !== 'ERROR')) throw new HttpError(409, 'Connect a Shopify store first');
    await rateLimit('shopify-manual-sync', store.id, 10, 3600);
    const full = req.body?.full === true;
    if (store.syncStatus === 'RUNNING') throw new HttpError(409, 'A sync is already running');
    const queued = await enqueueJob({ kind: 'shopify-sync', storeId: store.id, full });
    await audit({ orgId: store.orgId, actorType: 'USER', actorId: req.user!.id, action: 'integration.shopify_sync_requested', data: { full } });
    res.status(202).json({ queued });
  });

  /** Re-registers webhooks now (idempotent: only missing topics are created). */
  api.post('/integrations/shopify/webhooks', requireAdmin, async (req: AuthedRequest, res) => {
    if (!config.features.shopify) throw new HttpError(404, SHOPIFY_COMING_SOON);
    const store = await db.shopifyStore.findUnique({ where: { orgId: req.user!.orgId } });
    if (!store || (store.status !== 'CONNECTED' && store.status !== 'ERROR')) throw new HttpError(409, 'Connect a Shopify store first');
    await rateLimit('shopify-webhook-register', store.id, 10, 3600);
    const result = await registerWebhooks(store.id);
    await audit({ orgId: store.orgId, actorType: 'USER', actorId: req.user!.id, action: 'integration.shopify_webhooks_registered', data: { ok: result.ok, registered: result.registered, failed: result.failed } });
    res.json(result);
  });

  api.delete('/integrations/shopify', requireAdmin, async (req: AuthedRequest, res) => {
    const store = await db.shopifyStore.findUnique({ where: { orgId: req.user!.orgId } });
    if (!store) throw new HttpError(404, 'No Shopify store is connected');
    const pending = await db.refund.count({ where: { orgId: store.orgId, provider: 'shopify', status: { in: ['PENDING', 'SUBMITTING', 'PROCESSING', 'UNKNOWN'] } } });
    if (pending) throw new HttpError(409, `${pending} Shopify refund(s) are still being confirmed. Wait until they settle before disconnecting.`);
    await db.shopifyStore.update({
      where: { id: store.id },
      data: { status: 'DISCONNECTED', activeShopDomain: null, encryptedAccessToken: null, encryptedRefreshToken: null, accessTokenExpiresAt: null, disconnectedAt: new Date(), syncStatus: 'IDLE', syncCursor: null },
    });
    await audit({ orgId: store.orgId, actorType: 'USER', actorId: req.user!.id, action: 'integration.shopify_disconnected', data: { shop: store.shopDomain } });
    res.json({ ok: true, note: 'Credentials were deleted from OpsDesk. Uninstall the app in your Shopify admin to revoke access on Shopify’s side. Imported orders are kept.' });
  });

  api.post('/integrations/gmail/connect', requireAdmin, async (req: AuthedRequest, res) => {
    await notDemo(req);
    if (!gmailConfigured()) throw new HttpError(503, 'Gmail is not configured on this server (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET)');
    needEncryption();
    await rateLimit('oauth-start', req.user!.orgId, 20, 3600);
    const { verifier, challenge } = pkcePair();
    const state = await createState(req, 'gmail', { verifier });
    res.json({ authorizeUrl: gmailAuthorizeUrl(state, challenge) });
  });

  api.get('/integrations/gmail/labels', requireAdmin, async (req: AuthedRequest, res) => {
    const account = await db.gmailAccount.findUnique({ where: { orgId: req.user!.orgId } });
    if (!account || (account.status !== 'CONNECTED' && account.status !== 'ERROR')) throw new HttpError(409, 'Connect Gmail first');
    try {
      res.json({ labels: await listLabels(account.id) });
    } catch (error) {
      throw new HttpError(502, `Could not load Gmail labels: ${errorMessage(error)}`);
    }
  });

  /**
   * Ingestion settings. Body: { mode?: 'LABEL' | 'ALL_INBOX', labelId?, backfillDays?, confirmAllInbox? }.
   * - LABEL: `labelId` is required. Omitting `mode` with a `labelId` means LABEL (older clients).
   * - ALL_INBOX: switching into it requires `confirmAllInbox: true` (server-enforced acknowledgement
   *   that the agent reads all incoming mail and may reply automatically). History is limited to
   *   ALL_INBOX_MAX_BACKFILL_DAYS and defaults to none (only mail arriving from activation onward).
   * Changing the scope resets the cursor and sets `importFrom`, so no older mail is processed.
   */
  api.put('/integrations/gmail/settings', requireAdmin, async (req: AuthedRequest, res) => {
    const account = await db.gmailAccount.findUnique({ where: { orgId: req.user!.orgId } });
    if (!account || (account.status !== 'CONNECTED' && account.status !== 'ERROR')) throw new HttpError(409, 'Connect Gmail first');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const errors = Object.keys(body).filter((k) => !['mode', 'labelId', 'backfillDays', 'confirmAllInbox'].includes(k)).map((k) => `unexpected field "${k}"`);
    if (body.mode !== undefined && body.mode !== 'LABEL' && body.mode !== 'ALL_INBOX') errors.push('"mode" must be "LABEL" or "ALL_INBOX"');
    if (body.confirmAllInbox !== undefined && typeof body.confirmAllInbox !== 'boolean') errors.push('"confirmAllInbox" must be a boolean');
    const mode = (body.mode as 'LABEL' | 'ALL_INBOX' | undefined) ?? (body.labelId !== undefined ? 'LABEL' : account.ingestionMode);
    const enteringAllInbox = mode === 'ALL_INBOX' && !(account.ingestionMode === 'ALL_INBOX' && account.ingestionConfirmedAt);

    let labelId: string | null = null;
    if (mode === 'LABEL') {
      labelId = typeof body.labelId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(body.labelId) ? body.labelId : null;
      if (!labelId) errors.push('"labelId" must be a Gmail label id');
    } else if (body.labelId !== undefined) {
      errors.push('"labelId" is only used in label mode');
    }
    const maxDays = mode === 'ALL_INBOX' ? ALL_INBOX_MAX_BACKFILL_DAYS : 30;
    const backfillDays = body.backfillDays !== undefined ? body.backfillDays : enteringAllInbox ? 0 : Math.min(account.backfillDays, maxDays);
    if (typeof backfillDays !== 'number' || !Number.isInteger(backfillDays) || backfillDays < 0 || backfillDays > maxDays) errors.push(`"backfillDays" must be 0-${maxDays}`);
    if (enteringAllInbox && body.confirmAllInbox !== true) {
      errors.push('All incoming emails mode gives the agent access to every incoming email in this mailbox and may send automatic replies. Confirm with "confirmAllInbox": true to activate it.');
    }
    if (errors.length) throw new HttpError(400, 'Validation failed', errors);

    let label: { id: string; name: string } | null = null;
    if (mode === 'LABEL') {
      const labels = await listLabels(account.id).catch((e: unknown) => {
        throw new HttpError(502, `Could not load Gmail labels: ${errorMessage(e)}`);
      });
      label = labels.find((l) => l.id === labelId) ?? null;
      if (!label) throw new HttpError(400, 'Validation failed', ['That label does not exist in the connected mailbox']);
      // Importing the whole inbox goes through the confirmed all-incoming mode (with its stricter
      // filtering). A mailbox already configured with INBOX as its label keeps working unchanged.
      if (label.id === 'INBOX' && !(account.ingestionMode === 'LABEL' && account.labelId === 'INBOX')) {
        throw new HttpError(400, 'Validation failed', ['To import the entire inbox, choose "All incoming emails" instead of a label']);
      }
    }

    const now = new Date();
    const scopeChanged = mode !== account.ingestionMode || enteringAllInbox || (mode === 'LABEL' && label!.id !== account.labelId);
    const days = backfillDays as number;
    await db.gmailAccount.update({
      where: { id: account.id },
      data: {
        ingestionMode: mode,
        backfillDays: days,
        ...(label ? { labelId: label.id, labelName: label.name } : {}),
        ...(mode === 'LABEL' ? { ingestionConfirmedAt: null, ingestionConfirmedBy: null } : {}),
        ...(enteringAllInbox ? { ingestionConfirmedAt: now, ingestionConfirmedBy: req.user!.id } : {}),
        // New scope: fresh cursor and a hard cutoff, so only mail from activation (minus the chosen history) is processed.
        ...(scopeChanged ? { historyId: null, connectedAt: now, importFrom: new Date(now.getTime() - days * 86_400_000 - IMPORT_FROM_GRACE_MS) } : {}),
      },
    });
    if (enteringAllInbox) {
      const org = await db.organization.findUniqueOrThrow({ where: { id: account.orgId } });
      await audit({
        orgId: account.orgId,
        actorType: 'USER',
        actorId: req.user!.id,
        action: 'integration.gmail_all_inbox_confirmed',
        data: { mailbox: account.emailAddress, backfillDays: days, automationEnabled: org.emailAutomationEnabled },
      });
    }
    await audit({ orgId: account.orgId, actorType: 'USER', actorId: req.user!.id, action: 'integration.gmail_settings_updated', data: { mode, label: label?.name ?? null, backfillDays: days, scopeChanged } });
    await startWatch(account.id);
    await enqueueJob({ kind: 'gmail-sync', accountId: account.id });
    res.json(await commerceStatus(account.orgId));
  });

  api.post('/integrations/gmail/sync', requireAdmin, async (req: AuthedRequest, res) => {
    const account = await db.gmailAccount.findUnique({ where: { orgId: req.user!.orgId } });
    if (!account || (account.status !== 'CONNECTED' && account.status !== 'ERROR') || !ingestionConfigured(account)) throw new HttpError(409, 'Connect Gmail and choose which emails to import first');
    await rateLimit('gmail-manual-sync', account.id, 30, 3600);
    res.status(202).json({ queued: await enqueueJob({ kind: 'gmail-sync', accountId: account.id }) });
  });

  api.delete('/integrations/gmail', requireAdmin, async (req: AuthedRequest, res) => {
    const account = await db.gmailAccount.findUnique({ where: { orgId: req.user!.orgId } });
    if (!account) throw new HttpError(404, 'No mailbox is connected');
    if (account.status === 'CONNECTED' || account.status === 'ERROR') {
      await stopWatch(account.id);
      // Revoke at Google so the grant is removed, not just forgotten locally.
      const token = await gmailAccessToken(account.id).catch(() => null);
      if (token) await revokeGoogleToken(token);
    }
    await db.gmailAccount.update({
      where: { id: account.id },
      data: { status: 'DISCONNECTED', activeEmailAddress: null, encryptedAccessToken: null, encryptedRefreshToken: null, accessTokenExpiresAt: null, watchExpiresAt: null, disconnectedAt: new Date(), syncStatus: 'IDLE' },
    });
    // Queued replies can no longer be sent through this mailbox.
    await db.emailMessage.updateMany({ where: { orgId: account.orgId, provider: 'gmail', status: { in: ['QUEUED', 'UNKNOWN'] } }, data: { status: 'FAILED', lastError: 'Mailbox disconnected before sending' } });
    await audit({ orgId: account.orgId, actorType: 'USER', actorId: req.user!.id, action: 'integration.gmail_disconnected', data: { mailbox: account.emailAddress } });
    res.json({ ok: true });
  });

  r.use(api);
  return r;
}

// ---- Public webhook endpoints (mounted BEFORE express.json so the raw body is available) ---------

const SHOPIFY_TOPICS = new Set(['orders/create', 'orders/updated', 'orders/cancelled', 'orders/fulfilled', 'orders/paid', 'refunds/create', 'app/uninstalled', 'customers/data_request', 'customers/redact', 'shop/redact']);

/** Keeps only identifiers needed to process the event (data minimization: no names, addresses, totals). */
function minimalPayload(topic: string, body: Record<string, unknown>) {
  const pick = (o: unknown, keys: string[]) => (o && typeof o === 'object' ? Object.fromEntries(keys.filter((k) => k in (o as object)).map((k) => [k, (o as Record<string, unknown>)[k]])) : undefined);
  if (topic.startsWith('orders/')) return pick(body, ['id', 'admin_graphql_api_id', 'updated_at']);
  if (topic === 'refunds/create') return pick(body, ['id', 'order_id', 'created_at']);
  if (topic.startsWith('customers/')) return { customer: pick(body.customer, ['id']), orders_requested: body.orders_requested, orders_to_redact: body.orders_to_redact, data_request: pick(body.data_request, ['id']) };
  return pick(body, ['shop_id', 'shop_domain', 'id']);
}

export function webhookRouter() {
  const r = express.Router();

  r.post('/webhooks/shopify', express.raw({ type: () => true, limit: '2mb' }), async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!verifyWebhookHmac(raw, req.header('x-shopify-hmac-sha256'))) {
      res.status(401).json({ error: 'Invalid webhook signature' });
      return;
    }
    const topic = String(req.header('x-shopify-topic') ?? '').toLowerCase();
    const shop = normalizeShopDomain(req.header('x-shopify-shop-domain'));
    const webhookId = String(req.header('x-shopify-webhook-id') ?? '').slice(0, 200);
    if (!shop || !webhookId || !SHOPIFY_TOPICS.has(topic)) {
      res.status(200).json({ ignored: true }); // authentic but irrelevant: acknowledge so Shopify stops retrying
      return;
    }
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    } catch {
      res.status(400).json({ error: 'Malformed JSON' });
      return;
    }
    const store = (await db.shopifyStore.findUnique({ where: { activeShopDomain: shop } })) ?? (await db.shopifyStore.findFirst({ where: { shopDomain: shop }, orderBy: { updatedAt: 'desc' } }));
    const triggered = Date.parse(String(req.header('x-shopify-triggered-at') ?? ''));
    try {
      // Dedupe on Shopify's delivery id: a redelivery is acknowledged without being processed twice.
      const event = await db.webhookEvent.create({
        data: {
          provider: 'shopify',
          externalId: webhookId,
          orgId: store?.orgId ?? null,
          topic,
          shopDomain: shop,
          payload: (minimalPayload(topic, body) ?? {}) as object,
          triggeredAt: Number.isFinite(triggered) ? new Date(triggered) : null,
          status: store ? 'RECEIVED' : 'IGNORED',
          error: store ? null : 'No workspace for this shop',
        },
      });
      if (store) await enqueueJob({ kind: 'webhook', eventId: event.id });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
    }
    res.status(200).json({ ok: true });
  });

  r.post('/webhooks/gmail', express.json({ limit: '64kb' }), async (req, res) => {
    if (!config.google.pubsubTopic || !(await verifyPushToken(req.header('authorization')))) {
      res.status(401).json({ error: 'Unauthenticated push' });
      return;
    }
    const message = (req.body as { message?: { data?: string; messageId?: string } })?.message;
    let data: { emailAddress?: string; historyId?: string | number } = {};
    try {
      data = JSON.parse(Buffer.from(String(message?.data ?? ''), 'base64url').toString('utf8')) as typeof data;
    } catch {
      res.status(204).end(); // malformed but authenticated: ack so Pub/Sub does not retry forever
      return;
    }
    const mailbox = typeof data.emailAddress === 'string' ? data.emailAddress.toLowerCase() : '';
    const account = mailbox ? await db.gmailAccount.findUnique({ where: { activeEmailAddress: mailbox } }) : null;
    // Only mailboxes with a configured ingestion scope are synced; the sync itself reads only that scope.
    if (account && ingestionConfigured(account) && message?.messageId) {
      try {
        await db.webhookEvent.create({
          data: { provider: 'gmail', externalId: String(message.messageId).slice(0, 200), orgId: account.orgId, topic: 'gmail/push', payload: { historyId: String(data.historyId ?? '') }, status: 'PROCESSED', processedAt: new Date() },
        });
        await enqueueJob({ kind: 'gmail-sync', accountId: account.id });
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
      }
    }
    res.status(204).end();
  });

  return r;
}
