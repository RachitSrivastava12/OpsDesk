// Gmail: Google OAuth (authorization code + PKCE, offline access), Gmail API client with automatic
// token refresh, bounded initial sync, incremental sync with history ids (with recovery from expired
// cursors), optional Pub/Sub push, and message parsing.
//
// Two ingestion modes, chosen per workspace:
// - LABEL (default; every pre-existing mailbox): only messages carrying the chosen Gmail label.
// - ALL_INBOX: every incoming inbox message, for dedicated support mailboxes. Only active after an
//   administrator confirmed the mailbox-wide access warning. Applies stricter filtering (Gmail
//   promotions/social/forums categories, bulk-mail headers, notification senders) because nobody
//   pre-filtered the mail.
// Both modes honour `importFrom`: mail Gmail received before ingestion was activated is never
// turned into a ticket, so enabling a mode cannot flood the agent with historical email.
//
// Email content is untrusted: it is parsed defensively, size-bounded, HTML is reduced to text, and
// attachments are never downloaded. Automated mail (auto-replies, bounces, lists) and OpsDesk's own
// outgoing messages are never turned into tickets, preventing reply loops.

import { createHash, createPublicKey, createVerify, randomBytes } from 'node:crypto';
import { audit } from '../audit.ts';
import { config } from '../config.ts';
import { db, type GmailAccount, type Prisma } from '../db.ts';
import type { GmailIngestionMode } from '../generated/prisma/enums.ts';
import { errorMessage, log } from '../log.ts';
import { decryptSecret, encryptSecret } from '../secrets.ts';
import { backoffMs, ProviderError, providerRequest, sleep } from './http.ts';

export const GMAIL_SCOPES = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'];

const o = () => config.google.apiOverride.replace(/\/+$/, '');
const AUTH_URL = () => (o() ? `${o()}/o/oauth2/v2/auth` : 'https://accounts.google.com/o/oauth2/v2/auth');
const TOKEN_URL = () => (o() ? `${o()}/token` : 'https://oauth2.googleapis.com/token');
const REVOKE_URL = () => (o() ? `${o()}/revoke` : 'https://oauth2.googleapis.com/revoke');
const GMAIL = () => (o() ? `${o()}/gmail/v1/users/me` : 'https://gmail.googleapis.com/gmail/v1/users/me');

export const gmailConfigured = () => Boolean(config.google.clientId && config.google.clientSecret);
export const gmailCallbackUrl = () => `${config.appUrl}/api/integrations/gmail/callback`;

// ---- OAuth -------------------------------------------------------------------------------------

export function pkcePair() {
  const verifier = randomBytes(48).toString('base64url'); // 64 chars, within 43-128
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function gmailAuthorizeUrl(state: string, codeChallenge: string) {
  const params = new URLSearchParams({
    client_id: config.google.clientId,
    redirect_uri: gmailCallbackUrl(),
    response_type: 'code',
    scope: GMAIL_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent', // ensures a refresh token is issued on reconnect
    include_granted_scopes: 'false',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  return `${AUTH_URL()}?${params}`;
}

interface GoogleToken {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

async function tokenCall(body: Record<string, string>, label: string): Promise<GoogleToken> {
  const res = await providerRequest(TOKEN_URL(), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(body).toString(),
    label,
    retries: 2, // token requests are safe to retry
    timeoutMs: 15_000,
  });
  const json = (() => {
    try {
      return JSON.parse(res.text) as GoogleToken;
    } catch {
      return {} as GoogleToken;
    }
  })();
  if (res.status >= 400) {
    if (json.error === 'invalid_grant' || res.status === 401) throw new ProviderError(`${label}: Google rejected the grant (${json.error ?? res.status})`, { status: res.status, auth: true });
    throw new ProviderError(`${label} failed (${res.status}${json.error ? `: ${json.error}` : ''})`, { status: res.status, retryable: res.status >= 500 || res.status === 429 });
  }
  if (!json.access_token) throw new ProviderError(`${label}: Google returned no access token`);
  return json;
}

export function exchangeGmailCode(code: string, verifier: string) {
  return tokenCall(
    { code, client_id: config.google.clientId, client_secret: config.google.clientSecret, redirect_uri: gmailCallbackUrl(), grant_type: 'authorization_code', code_verifier: verifier },
    'Google token exchange',
  );
}

export const grantedAllScopes = (scope: string | undefined) => {
  const granted = new Set((scope ?? '').split(' '));
  return GMAIL_SCOPES.every((s) => granted.has(s));
};

const ctx = (a: Pick<GmailAccount, 'id'>, f: 'access' | 'refresh') => `gmail:${a.id}:${f}`;

export function gmailTokenData(account: Pick<GmailAccount, 'id'>, t: GoogleToken) {
  return {
    encryptedAccessToken: encryptSecret(t.access_token!, ctx(account, 'access')),
    accessTokenExpiresAt: new Date(Date.now() + (t.expires_in ?? 3600) * 1000),
    ...(t.refresh_token ? { encryptedRefreshToken: encryptSecret(t.refresh_token, ctx(account, 'refresh')) } : {}),
    ...(t.scope ? { scopes: t.scope } : {}),
  };
}

async function markRevoked(accountId: string, reason: string) {
  const a = await db.gmailAccount.update({
    where: { id: accountId },
    data: { status: 'REVOKED', encryptedAccessToken: null, encryptedRefreshToken: null, lastError: reason, lastErrorAt: new Date(), syncStatus: 'FAILED' },
  });
  await audit({ orgId: a.orgId, actorType: 'SYSTEM', action: 'integration.gmail_revoked', data: { mailbox: a.emailAddress, reason } });
}

export async function gmailAccessToken(accountId: string, force = false): Promise<string> {
  const a = await db.gmailAccount.findUniqueOrThrow({ where: { id: accountId } });
  if (a.status !== 'CONNECTED' && a.status !== 'ERROR') throw new ProviderError(`Gmail is ${a.status.toLowerCase()}; reconnect it in Integrations`, { auth: true });
  if (!force && a.encryptedAccessToken && a.accessTokenExpiresAt && a.accessTokenExpiresAt.getTime() - Date.now() > 120_000) {
    return decryptSecret(a.encryptedAccessToken, ctx(a, 'access'));
  }
  if (!a.encryptedRefreshToken) throw new ProviderError('No Gmail refresh token stored; reconnect the mailbox', { auth: true });
  try {
    const t = await tokenCall(
      { client_id: config.google.clientId, client_secret: config.google.clientSecret, grant_type: 'refresh_token', refresh_token: decryptSecret(a.encryptedRefreshToken, ctx(a, 'refresh')) },
      'Google token refresh',
    );
    await db.gmailAccount.update({ where: { id: a.id }, data: gmailTokenData(a, t) });
    return t.access_token!;
  } catch (error) {
    if (error instanceof ProviderError && error.opts.auth) await markRevoked(a.id, 'Google rejected the refresh token (access revoked or expired); reconnect the mailbox');
    throw error;
  }
}

export async function revokeGoogleToken(token: string) {
  await providerRequest(`${REVOKE_URL()}?token=${encodeURIComponent(token)}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, label: 'Google revoke', timeoutMs: 10_000 }).catch(() => undefined);
}

// ---- API client --------------------------------------------------------------------------------

/** Gmail API call. GETs are retried on 429/5xx/rate-limit 403s; writes are not (caller decides). */
export async function gmailApi<T>(accountId: string, path: string, opts: { method?: string; body?: unknown; write?: boolean; tokenOverride?: string } = {}): Promise<T> {
  const attempts = opts.write ? 1 : 5;
  let refreshed = false;
  for (let attempt = 0; ; attempt++) {
    const token = opts.tokenOverride ?? (await gmailAccessToken(accountId, refreshed));
    const res = await providerRequest(`${GMAIL()}${path}`, {
      method: opts.method ?? 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(opts.body ? { 'content-type': 'application/json' } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      label: 'Gmail API',
      timeoutMs: 20_000,
    }).catch((error: unknown) => {
      if (!opts.write && attempt + 1 < attempts) return null;
      throw error;
    });
    if (!res) {
      await sleep(backoffMs(attempt, 1000));
      continue;
    }
    if (res.status >= 200 && res.status < 300) return (res.text ? res.json<T>() : ({} as T));
    let reason = '';
    try {
      reason = (JSON.parse(res.text) as { error?: { errors?: { reason?: string }[]; status?: string } }).error?.errors?.[0]?.reason ?? '';
    } catch {
      /* non-JSON error */
    }
    if (res.status === 401 && !opts.tokenOverride) {
      if (!refreshed) {
        refreshed = true;
        continue;
      }
      await markRevoked(accountId, 'Gmail rejected the access token (401); reconnect the mailbox');
      throw new ProviderError('Gmail rejected the credentials; reconnect the mailbox', { status: 401, auth: true });
    }
    const rateLimited = res.status === 429 || (res.status === 403 && /rateLimitExceeded|userRateLimitExceeded|dailyLimitExceeded/.test(reason));
    const retryable = rateLimited || res.status >= 500;
    if (retryable && attempt + 1 < attempts) {
      await sleep(backoffMs(attempt, 1000, 32_000));
      continue;
    }
    throw new ProviderError(`Gmail API ${res.status}${reason ? ` (${reason})` : ''}`, {
      status: res.status,
      retryable,
      ambiguous: Boolean(opts.write) && res.status >= 500,
      code: reason,
      retryAfterMs: reason === 'dailyLimitExceeded' ? 3_600_000 : undefined,
    });
  }
}

export const getProfile = (accountId: string, tokenOverride?: string) =>
  gmailApi<{ emailAddress: string; historyId: string }>(accountId, '/profile', { tokenOverride });

export async function listLabels(accountId: string) {
  const r = await gmailApi<{ labels?: { id: string; name: string; type: string }[] }>(accountId, '/labels');
  return (r.labels ?? [])
    .filter((l) => l.type === 'user' || ['INBOX', 'IMPORTANT', 'CATEGORY_PERSONAL', 'CATEGORY_UPDATES'].includes(l.id))
    .map((l) => ({ id: l.id, name: l.name, type: l.type }))
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'user' ? -1 : 1));
}

// ---- Ingestion mode ----------------------------------------------------------------------------

/** All-incoming mode may import at most this much history (default: none, only new mail). */
export const ALL_INBOX_MAX_BACKFILL_DAYS = 7;
/** Tolerates clock skew between Gmail's receipt time and this server when activating "from now on". */
export const IMPORT_FROM_GRACE_MS = 2 * 60_000;

type IngestionFields = Pick<GmailAccount, 'ingestionMode' | 'labelId' | 'ingestionConfirmedAt'>;

/** Prisma filter for mailboxes whose ingestion is fully configured (label chosen, or all-incoming confirmed). */
export const ingestionConfiguredWhere = {
  OR: [
    { ingestionMode: 'LABEL', labelId: { not: null } },
    { ingestionMode: 'ALL_INBOX', ingestionConfirmedAt: { not: null } },
  ],
} satisfies Prisma.GmailAccountWhereInput;

export function ingestionConfigured(a: IngestionFields | null | undefined): boolean {
  if (!a) return false;
  return a.ingestionMode === 'ALL_INBOX' ? Boolean(a.ingestionConfirmedAt) : Boolean(a.labelId);
}

/** The Gmail label id that scopes list/history/watch calls, or null when nothing may be imported. */
export function ingestionLabelId(a: IngestionFields): string | null {
  if (!ingestionConfigured(a)) return null;
  return a.ingestionMode === 'ALL_INBOX' ? 'INBOX' : a.labelId;
}

/** Search terms that keep the all-incoming scan to genuine incoming mail (defence in depth: every message is filtered again after fetching). */
const ALL_INBOX_QUERY = '-in:spam -in:trash -in:drafts -in:sent -in:chats -from:me -category:promotions -category:social -category:forums -category:updates';

// ---- Message parsing ---------------------------------------------------------------------------

export interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { attachmentId?: string; size?: number; data?: string };
  parts?: GmailPart[];
}

export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  internalDate?: string;
  payload?: GmailPart;
}

const MAX_BODY = 20_000;

export function decodeEntities(s: string) {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d{1,6});/g, (_, n: string) => safeChar(Number(n)))
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, n: string) => safeChar(parseInt(n, 16)))
    .replace(/&amp;/gi, '&');
}
const safeChar = (code: number) => (code > 0 && code < 0x110000 && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '');

/** Reduces HTML to plain text. Output is only ever rendered as text (never as HTML). */
export function htmlToText(html: string) {
  return decodeEntities(
    html
      .slice(0, 400_000)
      .replace(/<(script|style|head|title|template|svg)[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)\s*>/gi, '\n')
      .replace(/<li[^>]*>/gi, '• ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeBody(data: string | undefined, charset: string) {
  if (!data) return '';
  const buf = Buffer.from(data, 'base64url');
  const cs = charset.toLowerCase();
  return cs === 'iso-8859-1' || cs === 'latin1' || cs === 'windows-1252' || cs === 'us-ascii' ? buf.toString('latin1') : buf.toString('utf8');
}

const header = (part: GmailPart | undefined, name: string) => part?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;
const headersAll = (part: GmailPart | undefined, name: string) => (part?.headers ?? []).filter((h) => h.name.toLowerCase() === name.toLowerCase()).map((h) => h.value);

function collect(part: GmailPart, out: { plain: string[]; html: string[]; attachments: number }, depth = 0) {
  if (depth > 10) return;
  const mime = (part.mimeType ?? '').toLowerCase();
  const charset = /charset="?([\w-]+)/i.exec(header(part, 'Content-Type') ?? '')?.[1] ?? 'utf-8';
  if (part.filename || part.body?.attachmentId) {
    out.attachments++;
    return; // attachments are untrusted and never downloaded or parsed
  }
  if (mime === 'text/plain') out.plain.push(decodeBody(part.body?.data, charset));
  else if (mime === 'text/html') out.html.push(decodeBody(part.body?.data, charset));
  for (const p of part.parts ?? []) collect(p, out, depth + 1);
}

/** Removes quoted history from replies so follow-ups contain only the new text. */
export function stripQuoted(text: string) {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    if (/^\s*On .{3,200}wrote:\s*$/i.test(line) || /^-{2,}\s*(Original Message|Forwarded message)\s*-{2,}/i.test(line) || /^\s*From: .+<.+@.+>/.test(line)) break;
    if (/^\s*>/.test(line)) continue;
    out.push(line);
  }
  const stripped = out.join('\n').trim();
  return stripped.length >= 2 ? stripped : text.trim();
}

export function parseAddress(value: string | undefined): { email: string; name: string | null } | null {
  if (!value) return null;
  const m = /^\s*(?:"?([^"<]*?)"?\s*)?<([^<>\s]+@[^<>\s]+)>\s*$/.exec(value) ?? /^\s*()([^\s<>]+@[^\s<>]+)\s*$/.exec(value);
  if (!m) return null;
  const email = m[2]!.toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return { email, name: m[1]?.trim().slice(0, 100) || null };
}

/**
 * Identity: Gmail's own Authentication-Results header (the topmost one, added by mx.google.com)
 * must report dmarc=pass for a domain aligned with the From address. Headers lower in the list can be
 * forged by the sender and are ignored.
 */
export function senderVerification(part: GmailPart | undefined, fromEmail: string): { verified: boolean; result: string } {
  const first = headersAll(part, 'Authentication-Results')[0] ?? '';
  if (!/^\s*mx\.google\.com\s*;/i.test(first)) return { verified: false, result: 'no gmail authentication result' };
  const dmarc = /\bdmarc=(\w+)/i.exec(first)?.[1]?.toLowerCase() ?? 'none';
  const headerFrom = /\bheader\.from=([\w.-]+)/i.exec(first)?.[1]?.toLowerCase();
  const domain = fromEmail.split('@')[1] ?? '';
  const verified = dmarc === 'pass' && Boolean(headerFrom) && headerFrom === domain;
  return { verified, result: `dmarc=${dmarc}${headerFrom ? ` header.from=${headerFrom}` : ''}`.slice(0, 200) };
}

export interface ParsedEmail {
  from: { email: string; name: string | null } | null;
  subject: string;
  rfcMessageId: string | null;
  inReplyTo: string | null;
  references: string | null;
  bodyText: string;
  attachments: number;
  receivedAt: Date;
  auth: { verified: boolean; result: string };
  /** Non-null when this message must not become a ticket. */
  ignoreReason: string | null;
}

const AUTO_REPLY_SUBJECT = /^\s*(auto(matic)?[ -]?(reply|response|answer)|out of (the )?office|ooo\b|away from (the )?office|abwesenheit|r[ée]ponse automatique|respuesta autom[aá]tica)/i;
const BOUNCE_SUBJECT = /^\s*(undeliverable|undelivered mail|delivery status notification|delivery (has )?failed|mail delivery (failed|subsystem)|returned mail|failure notice|non-?delivery)/i;
const NO_REPLY_SENDER = /^(no-?reply|do-?not-?reply|donotreply|notifications?|bounces?|mailer)([+._-][^@]*)?@/;
/** Additional automated senders filtered in all-incoming mode (nobody pre-selected this mail). */
const AUTOMATED_SENDER = /^(alerts?|news(letters?)?|marketing|promo(tions?)?|updates?|notify|digest|info-?mail|security|accounts?|verify|verification|auth|login|signin|careers|jobs|recruiting|talent|hiring|welcome)([+._-][^@]*)?@/;
const BULK_HEADERS = ['Feedback-ID', 'X-Campaign', 'X-CampaignID', 'X-Mailchimp-Campaign', 'X-MC-User', 'X-Newsletter', 'X-SG-EID', 'X-Mailgun-Tag', 'List-Post', 'List-Help', 'X-SES-Outgoing', 'X-PM-Message-Id', 'X-Mandrill-User', 'X-SFMC-Stack'];
// CATEGORY_UPDATES is Gmail's tab for notifications, sign-in links, receipts and job-platform mail.
const NEWSLETTER_CATEGORIES = ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS', 'CATEGORY_UPDATES'];

export function parseGmailMessage(msg: GmailMessage, mailbox: string, ownMessageIds: Set<string> = new Set(), opts: { mode?: GmailIngestionMode } = {}): ParsedEmail {
  const allInbox = opts.mode === 'ALL_INBOX';
  const p = msg.payload;
  const from = parseAddress(header(p, 'From'));
  const subject = (header(p, 'Subject') ?? '(no subject)').replace(/[\r\n]+/g, ' ').trim().slice(0, 200) || '(no subject)';
  const rfcMessageId = header(p, 'Message-ID')?.trim().slice(0, 500) ?? null;
  const out = { plain: [] as string[], html: [] as string[], attachments: 0 };
  if (p) collect(p, out);
  const raw = out.plain.join('\n').trim() || htmlToText(out.html.join('\n'));
  const bodyText = raw.replace(/\u0000/g, '').slice(0, MAX_BODY);
  const labels = new Set(msg.labelIds ?? []);
  const lower = (n: string) => (header(p, n) ?? '').toLowerCase();

  const self = new Set([mailbox.toLowerCase(), config.email.from.toLowerCase()].filter(Boolean));
  const sender = parseAddress(header(p, 'Sender'));

  let ignoreReason: string | null = null;
  if (!from) ignoreReason = 'unparseable sender';
  else if (labels.has('SPAM') || labels.has('TRASH')) ignoreReason = 'spam or trash';
  else if (labels.has('DRAFT')) ignoreReason = 'draft';
  else if (labels.has('SENT')) ignoreReason = 'sent by this mailbox';
  else if (self.has(from.email) || (sender && self.has(sender.email))) ignoreReason = 'sent by this mailbox';
  else if (header(p, 'X-OpsDesk-Message') || (rfcMessageId && ownMessageIds.has(rfcMessageId))) ignoreReason = 'OpsDesk outgoing message';
  else if (allInbox && !labels.has('INBOX')) ignoreReason = 'not in the inbox';
  else if (lower('Auto-Submitted') && lower('Auto-Submitted') !== 'no') ignoreReason = 'automated message (Auto-Submitted)';
  else if (/^(bulk|junk|list|auto_reply)$/.test(lower('Precedence'))) ignoreReason = 'bulk or automated message';
  else if (header(p, 'X-Autoreply') || header(p, 'X-Autorespond') || /^(oof|autoreply)/.test(lower('X-Auto-Response-Suppress')) || AUTO_REPLY_SUBJECT.test(subject)) ignoreReason = 'auto-reply';
  else if (header(p, 'List-Id') || header(p, 'List-Unsubscribe')) ignoreReason = 'mailing list or newsletter';
  else if (
    /multipart\/report/.test(lower('Content-Type')) ||
    /^(mailer-daemon|postmaster)@/.test(from.email) ||
    header(p, 'Return-Path')?.trim() === '<>' ||
    header(p, 'X-Failed-Recipients') ||
    BOUNCE_SUBJECT.test(subject)
  )
    ignoreReason = 'delivery notification';
  else if (NO_REPLY_SENDER.test(from.email)) ignoreReason = 'no-reply sender';
  else if (allInbox && NEWSLETTER_CATEGORIES.some((c) => labels.has(c))) ignoreReason = 'newsletter or promotion (Gmail category)';
  else if (allInbox && BULK_HEADERS.some((h) => header(p, h))) ignoreReason = 'bulk or marketing email';
  else if (allInbox && AUTOMATED_SENDER.test(from.email)) ignoreReason = 'automated notification sender';
  else if (!bodyText) ignoreReason = 'empty message';

  return {
    from,
    subject,
    rfcMessageId,
    inReplyTo: header(p, 'In-Reply-To')?.trim().slice(0, 500) ?? null,
    references: header(p, 'References')?.trim().slice(0, 2000) ?? null,
    bodyText,
    attachments: out.attachments,
    receivedAt: msg.internalDate ? new Date(Number(msg.internalDate)) : new Date(),
    auth: from ? senderVerification(p, from.email) : { verified: false, result: 'no sender' },
    ignoreReason,
  };
}

// ---- Sync --------------------------------------------------------------------------------------

type Ingest = (account: GmailAccount, message: GmailMessage) => Promise<'created' | 'appended' | 'ignored' | 'duplicate'>;

/**
 * Initial bounded sync (only the configured scope: the chosen label, or the inbox in all-incoming
 * mode; only since `importFrom` / the last N days; at most M messages) followed by incremental sync
 * from the stored history id. An expired/invalid history id (404) triggers a bounded rescan from the
 * last successful sync; ingestion is idempotent so overlap is harmless.
 */
export async function syncGmailAccount(accountId: string, ingest: Ingest) {
  const now = new Date();
  const claimed = await db.gmailAccount.updateMany({
    where: {
      id: accountId,
      status: { in: ['CONNECTED', 'ERROR'] },
      AND: [ingestionConfiguredWhere, { OR: [{ syncStatus: { not: 'RUNNING' } }, { updatedAt: { lt: new Date(now.getTime() - 10 * 60_000) } }] }],
    },
    data: { syncStatus: 'RUNNING' },
  });
  if (!claimed.count) return { skipped: true as const };
  let account = await db.gmailAccount.findUniqueOrThrow({ where: { id: accountId } });
  const scopeLabel = ingestionLabelId(account)!;
  const allInbox = account.ingestionMode === 'ALL_INBOX';
  const notBefore = (d: Date) => (account.importFrom && d < account.importFrom ? account.importFrom : d);
  const counts = { created: 0, appended: 0, ignored: 0, duplicate: 0 };
  const take = async (ids: string[]) => {
    for (const id of ids) {
      const msg = await gmailApi<GmailMessage>(accountId, `/messages/${encodeURIComponent(id)}?format=full`).catch((error: unknown) => {
        if (error instanceof ProviderError && error.status === 404) return null; // deleted since
        throw error;
      });
      if (!msg) continue;
      counts[await ingest(account, msg)]++;
    }
  };
  const scanSince = async (since: Date) => {
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const after = `after:${Math.floor(notBefore(since).getTime() / 1000)}`;
      const q = new URLSearchParams({ labelIds: scopeLabel, q: allInbox ? `${after} ${ALL_INBOX_QUERY}` : after, maxResults: '100', ...(pageToken ? { pageToken } : {}) });
      const r = await gmailApi<{ messages?: { id: string }[]; nextPageToken?: string }>(accountId, `/messages?${q}`);
      ids.push(...(r.messages ?? []).map((m) => m.id));
      pageToken = r.nextPageToken;
    } while (pageToken && ids.length < config.google.maxBackfillMessages);
    await take(ids.slice(0, config.google.maxBackfillMessages).reverse()); // oldest first
  };
  try {
    if (!account.historyId) {
      // Record the cursor BEFORE scanning so nothing that arrives during the scan is missed.
      const profile = await getProfile(accountId);
      const since = new Date(Math.max((account.connectedAt ?? now).getTime() - account.backfillDays * 86_400_000, now.getTime() - 30 * 86_400_000));
      await scanSince(since);
      account = await db.gmailAccount.update({ where: { id: accountId }, data: { historyId: profile.historyId } });
    } else {
      let pageToken: string | undefined;
      let latest = account.historyId;
      try {
        do {
          const q = new URLSearchParams({ startHistoryId: account.historyId, historyTypes: 'messageAdded', labelId: scopeLabel, maxResults: '200', ...(pageToken ? { pageToken } : {}) });
          const r = await gmailApi<{ history?: { messagesAdded?: { message: { id: string } }[] }[]; historyId?: string; nextPageToken?: string }>(accountId, `/history?${q}`);
          const ids = [...new Set((r.history ?? []).flatMap((h) => (h.messagesAdded ?? []).map((m) => m.message.id)))];
          await take(ids);
          if (r.historyId) latest = r.historyId;
          pageToken = r.nextPageToken;
        } while (pageToken);
        account = await db.gmailAccount.update({ where: { id: accountId }, data: { historyId: latest } });
      } catch (error) {
        if (!(error instanceof ProviderError && error.status === 404)) throw error;
        // History id expired or invalid: take a fresh cursor and rescan the recent window.
        const profile = await getProfile(accountId);
        const since = new Date((account.lastSyncAt ?? now).getTime() - 60 * 60_000);
        await scanSince(since);
        account = await db.gmailAccount.update({ where: { id: accountId }, data: { historyId: profile.historyId } });
        await audit({ orgId: account.orgId, actorType: 'SYSTEM', action: 'integration.gmail_history_reset', data: { mailbox: account.emailAddress, rescannedSince: since.toISOString() } });
      }
    }
    await db.gmailAccount.update({
      where: { id: accountId },
      data: { syncStatus: 'SUCCEEDED', lastSyncAt: new Date(), lastError: null, status: 'CONNECTED', ingestedCount: { increment: counts.created + counts.appended } },
    });
    return { skipped: false as const, ...counts };
  } catch (error) {
    const message = errorMessage(error);
    const auth = error instanceof ProviderError && error.opts.auth;
    await db.gmailAccount.update({ where: { id: accountId }, data: { syncStatus: 'FAILED', lastError: message, lastErrorAt: new Date(), ...(auth ? {} : { status: 'ERROR' }) } });
    log.warn('Gmail sync failed', { accountId, error: message });
    throw error;
  }
}

// ---- Push (Pub/Sub) ----------------------------------------------------------------------------

export async function startWatch(accountId: string) {
  const account = await db.gmailAccount.findUniqueOrThrow({ where: { id: accountId } });
  const label = ingestionLabelId(account);
  if (!config.google.pubsubTopic || !label) return null;
  try {
    // Scoped to the same label the sync reads (INBOX in all-incoming mode). A new watch replaces the previous one.
    const r = await gmailApi<{ historyId: string; expiration: string }>(accountId, '/watch', {
      method: 'POST',
      body: { topicName: config.google.pubsubTopic, labelIds: [label], labelFilterBehavior: 'INCLUDE' },
    });
    await db.gmailAccount.update({ where: { id: accountId }, data: { watchExpiresAt: new Date(Number(r.expiration)), watchError: null } });
    return r;
  } catch (error) {
    await db.gmailAccount.update({ where: { id: accountId }, data: { watchError: `Push notifications unavailable (polling instead): ${errorMessage(error)}`.slice(0, 500) } });
    return null;
  }
}

export async function stopWatch(accountId: string) {
  await gmailApi(accountId, '/stop', { method: 'POST', write: true }).catch(() => undefined);
}

let jwks: { at: number; keys: Record<string, JsonWebKey & { kid: string }> } | null = null;
let jwksFetch: (() => Promise<{ keys: (JsonWebKey & { kid: string })[] }>) | null = null;
/** Test hook. */
export function setGoogleJwks(fn: (() => Promise<{ keys: (JsonWebKey & { kid: string })[] }>) | null) {
  jwksFetch = fn;
  jwks = null;
}

async function googleKeys() {
  if (jwks && Date.now() - jwks.at < 3_600_000) return jwks.keys;
  const data = jwksFetch
    ? await jwksFetch()
    : (await providerRequest('https://www.googleapis.com/oauth2/v3/certs', { label: 'Google certs', retries: 2 })).json<{ keys: (JsonWebKey & { kid: string })[] }>();
  jwks = { at: Date.now(), keys: Object.fromEntries(data.keys.map((k) => [k.kid, k])) };
  return jwks.keys;
}

/** Verifies the OIDC token Pub/Sub attaches to authenticated push requests (RS256, iss, aud, email, exp). */
export async function verifyPushToken(authorization: string | undefined): Promise<boolean> {
  const token = /^Bearer\s+([\w-]+\.[\w-]+\.[\w-]+)$/.exec(authorization ?? '')?.[1];
  if (!token || !config.google.pushAudience || !config.google.pushServiceAccount) return false;
  const [h, p, s] = token.split('.') as [string, string, string];
  try {
    const head = JSON.parse(Buffer.from(h, 'base64url').toString()) as { alg?: string; kid?: string };
    if (head.alg !== 'RS256' || !head.kid) return false;
    const jwk = (await googleKeys())[head.kid];
    if (!jwk) return false;
    const ok = createVerify('RSA-SHA256').update(`${h}.${p}`).verify(createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s, 'base64url'));
    if (!ok) return false;
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString()) as { iss?: string; aud?: string; email?: string; email_verified?: boolean | string; exp?: number };
    const now = Date.now() / 1000;
    return (
      (claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com') &&
      claims.aud === config.google.pushAudience &&
      claims.email === config.google.pushServiceAccount &&
      (claims.email_verified === true || claims.email_verified === 'true') &&
      typeof claims.exp === 'number' &&
      claims.exp > now - 60
    );
  } catch {
    return false;
  }
}
