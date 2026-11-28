// Durable outbox for customer email. Every reply (agent or operator) is persisted first, then sent
// by the worker:
//
//   QUEUED -> SENDING -> SENT        (Gmail accepted it; acceptance is not proof of delivery)
//                     -> FAILED      (definitive rejection, or retries exhausted)
//                     -> UNKNOWN     (timeout / 5xx: may have been sent) -> reconciled by searching the
//                                    mailbox for our Message-ID before any resend
//   SIMULATED                        (demo / no mailbox connected: recorded locally, never sent)
//
// Each email carries a deterministic RFC 5322 Message-ID, so a retry after a crash can always find
// out whether the earlier attempt went out. Agent replies are held while the emergency stop is on.

import { randomUUID } from 'node:crypto';
import { audit, sha256 } from './audit.ts';
import { config } from './config.ts';
import { db, Prisma } from './db.ts';
import { enqueueJob } from './jobs.ts';
import { gmailApi } from './integrations/gmail.ts';
import { ProviderError } from './integrations/http.ts';
import { errorMessage, log } from './log.ts';

const MAX_ATTEMPTS = 6;

export interface ReplyInput {
  ticketId: string;
  orgId: string;
  body: string;
  kind: 'AGENT' | 'OPERATOR' | 'SYSTEM';
  runId?: string | null;
  idempotencyKey: string;
}

/** Persists a reply in the outbox. Returns the existing row for a repeated idempotency key. */
export async function queueReply(input: ReplyInput) {
  const existing = await db.emailMessage.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
  if (existing) return { email: existing, duplicate: true };
  const [ticket, org, mailbox] = await Promise.all([
    db.supportTicket.findFirstOrThrow({ where: { id: input.ticketId, orgId: input.orgId } }),
    db.organization.findUniqueOrThrow({ where: { id: input.orgId } }),
    db.gmailAccount.findUnique({ where: { orgId: input.orgId } }),
  ]);
  const real = !org.isDemo && mailbox && (mailbox.status === 'CONNECTED' || mailbox.status === 'ERROR');
  const lastInbound = ticket.gmailThreadId
    ? await db.inboundMessage.findFirst({ where: { ticketId: ticket.id, rfcMessageId: { not: null } }, orderBy: { receivedAt: 'desc' } })
    : null;
  const subject = (/^re:/i.test(ticket.subject) ? ticket.subject : `Re: ${ticket.subject}`).slice(0, 200);
  const id = randomUUID().replace(/-/g, '').slice(0, 24);
  const domain = real ? mailbox.emailAddress.split('@')[1] : 'opsdesk.local';
  try {
    const email = await db.$transaction(async (tx) => {
      const email = await tx.emailMessage.create({
        data: {
          orgId: input.orgId,
          ticketId: ticket.id,
          runId: input.runId ?? null,
          to: ticket.customerEmail,
          from: real ? mailbox.emailAddress : config.email.from,
          subject,
          body: input.body,
          kind: input.kind,
          provider: real ? 'gmail' : 'mock',
          status: real ? 'QUEUED' : 'SIMULATED',
          idempotencyKey: input.idempotencyKey,
          rfcMessageId: `<opsdesk.${id}@${domain}>`,
          gmailThreadId: real ? ticket.gmailThreadId : null,
          inReplyTo: real ? lastInbound?.rfcMessageId ?? null : null,
          references: real ? lastInbound?.rfcMessageId ?? null : null,
        },
      });
      await audit(
        { orgId: input.orgId, ticketId: ticket.id, runId: input.runId ?? null, actorType: input.kind === 'AGENT' ? 'AGENT' : input.kind === 'OPERATOR' ? 'USER' : 'SYSTEM', action: real ? 'email.queued' : 'email.simulated', data: { emailId: email.id, kind: input.kind } },
        tx,
      );
      return email;
    });
    if (email.status === 'QUEUED') await enqueueJob({ kind: 'email-send', emailId: email.id });
    return { email, duplicate: false };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return { email: await db.emailMessage.findUniqueOrThrow({ where: { idempotencyKey: input.idempotencyKey } }), duplicate: true };
    }
    throw error;
  }
}

/** A templated system message to the customer (e.g. refund confirmed by the provider). */
export function queueSystemReply(ticketId: string, body: string, key: string) {
  return db.supportTicket.findUniqueOrThrow({ where: { id: ticketId } }).then((t) => queueReply({ ticketId, orgId: t.orgId, body, kind: 'SYSTEM', idempotencyKey: sha256(`system:${key}`) }));
}

// ---- MIME ----------------------------------------------------------------------------------------

/** Header values can never contain CR/LF (prevents header injection from model or customer text). */
const clean = (v: string) => v.replace(/[\r\n]+/g, ' ').trim();
const encodeWord = (v: string) => (/^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, 'utf8').toString('base64')}?=`);
const ADDRESS = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

export function buildMime(e: { from: string; to: string; subject: string; body: string; rfcMessageId: string; inReplyTo?: string | null; references?: string | null; kind: string; emailId: string }) {
  if (!ADDRESS.test(e.to) || !ADDRESS.test(e.from)) throw new ProviderError('Invalid sender or recipient address');
  const headers = [
    `From: ${clean(e.from)}`,
    `To: ${clean(e.to)}`,
    `Subject: ${encodeWord(clean(e.subject))}`,
    `Message-ID: ${clean(e.rfcMessageId)}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    `X-OpsDesk-Message: ${clean(e.emailId)}`,
    // RFC 3834: tells other auto-responders not to answer automatic replies (prevents loops).
    ...(e.kind !== 'OPERATOR' ? ['Auto-Submitted: auto-replied'] : []),
    ...(e.inReplyTo ? [`In-Reply-To: ${clean(e.inReplyTo)}`] : []),
    ...(e.references ? [`References: ${clean(e.references)}`] : []),
  ];
  const body = Buffer.from(e.body, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
  return Buffer.from(`${headers.join('\r\n')}\r\n\r\n${body}`).toString('base64url');
}

// ---- Sender ----------------------------------------------------------------------------------------

async function findInMailbox(accountId: string, rfcMessageId: string) {
  const q = new URLSearchParams({ q: `rfc822msgid:${rfcMessageId.replace(/[<>]/g, '')}`, includeSpamTrash: 'true', maxResults: '5' });
  const r = await gmailApi<{ messages?: { id: string; threadId: string }[] }>(accountId, `/messages?${q}`);
  return r.messages?.[0] ?? null;
}

/** Sends one outbox email. Safe to call repeatedly and concurrently. */
export async function processEmail(emailId: string): Promise<string> {
  const email = await db.emailMessage.findUnique({ where: { id: emailId } });
  if (!email || !['QUEUED', 'UNKNOWN', 'SENDING'].includes(email.status)) return 'noop';
  if (email.nextAttemptAt && email.nextAttemptAt > new Date() && email.status === 'QUEUED') return 'deferred';
  const [org, mailbox] = await Promise.all([db.organization.findUniqueOrThrow({ where: { id: email.orgId } }), db.gmailAccount.findUnique({ where: { orgId: email.orgId } })]);
  if (email.kind === 'AGENT' && (org.agentPaused || !config.agentEnabled)) {
    await db.emailMessage.update({ where: { id: email.id }, data: { nextAttemptAt: new Date(Date.now() + 60_000), lastError: 'Held: emergency stop is active' } });
    return 'held';
  }
  if (!mailbox || (mailbox.status !== 'CONNECTED' && mailbox.status !== 'ERROR') || mailbox.emailAddress !== email.from) {
    await db.emailMessage.update({ where: { id: email.id }, data: { status: 'FAILED', lastError: 'The support mailbox is no longer connected; reconnect Gmail and resend' } });
    await markTicketAttention(email.ticketId);
    return 'failed';
  }

  // Ambiguous earlier attempt (or a crash mid-send): look for our Message-ID before resending.
  if (email.status === 'UNKNOWN' || (email.status === 'SENDING' && email.updatedAt.getTime() < Date.now() - 2 * 60_000)) {
    try {
      const found = await findInMailbox(mailbox.id, email.rfcMessageId!);
      if (found) {
        await db.emailMessage.update({ where: { id: email.id }, data: { status: 'SENT', providerMessageId: found.id, gmailThreadId: found.threadId, sentAt: new Date(), lastError: null } });
        await audit({ orgId: email.orgId, ticketId: email.ticketId, actorType: 'SYSTEM', action: 'email.sent', data: { emailId: email.id, reconciled: true } });
        return 'sent';
      }
    } catch (error) {
      await db.emailMessage.update({ where: { id: email.id }, data: { status: 'UNKNOWN', lastError: `Could not verify earlier attempt: ${errorMessage(error)}`, nextAttemptAt: new Date(Date.now() + 60_000) } });
      return 'unknown';
    }
  } else if (email.status === 'SENDING') {
    return 'in_flight';
  }

  if (email.attempts >= MAX_ATTEMPTS) {
    await db.emailMessage.update({ where: { id: email.id }, data: { status: 'FAILED', lastError: `Not sent after ${email.attempts} attempts: ${email.lastError ?? ''}`.slice(0, 1000) } });
    await markTicketAttention(email.ticketId);
    return 'failed';
  }
  // Claim: persisted before the provider call; only one sender wins.
  const claimed = await db.emailMessage.updateMany({
    where: { id: email.id, status: { in: ['QUEUED', 'UNKNOWN', 'SENDING'] }, attempts: email.attempts },
    data: { status: 'SENDING', attempts: { increment: 1 } },
  });
  if (!claimed.count) return 'in_flight';
  try {
    const raw = buildMime({ ...email, from: email.from!, rfcMessageId: email.rfcMessageId!, emailId: email.id });
    const sent = await gmailApi<{ id: string; threadId: string }>(mailbox.id, '/messages/send', {
      method: 'POST',
      body: { raw, ...(email.gmailThreadId ? { threadId: email.gmailThreadId } : {}) },
      write: true,
    });
    await db.emailMessage.update({ where: { id: email.id }, data: { status: 'SENT', providerMessageId: sent.id, gmailThreadId: sent.threadId, sentAt: new Date(), lastError: null } });
    await audit({ orgId: email.orgId, ticketId: email.ticketId, actorType: 'SYSTEM', action: 'email.sent', data: { emailId: email.id, provider: 'gmail' } });
    return 'sent';
  } catch (error) {
    const message = errorMessage(error);
    const pe = error instanceof ProviderError ? error : null;
    if (!pe || pe.opts.ambiguous) {
      await db.emailMessage.update({ where: { id: email.id }, data: { status: 'UNKNOWN', lastError: message, nextAttemptAt: new Date(Date.now() + 30_000) } });
      log.warn('Email send outcome unknown; will reconcile', { emailId: email.id, error: message });
      await enqueueJob({ kind: 'email-send', emailId: email.id }, { delayMs: 30_000 });
      return 'unknown';
    }
    if (pe.opts.retryable) {
      const delay = pe.opts.retryAfterMs ?? Math.min(60_000 * 2 ** email.attempts, 3_600_000);
      await db.emailMessage.update({ where: { id: email.id }, data: { status: 'QUEUED', lastError: message, nextAttemptAt: new Date(Date.now() + delay) } });
      await enqueueJob({ kind: 'email-send', emailId: email.id }, { delayMs: delay });
      return 'retry';
    }
    await db.emailMessage.update({ where: { id: email.id }, data: { status: 'FAILED', lastError: message } });
    await audit({ orgId: email.orgId, ticketId: email.ticketId, actorType: 'SYSTEM', action: 'email.failed', data: { emailId: email.id, error: message } });
    await markTicketAttention(email.ticketId);
    return 'failed';
  }
}

async function markTicketAttention(ticketId: string) {
  await db.supportTicket.update({ where: { id: ticketId }, data: { status: 'NEEDS_ATTENTION' } });
}
