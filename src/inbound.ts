// Turns Gmail messages into support tickets. Idempotent by (workspace, Gmail message id), so
// overlapping syncs, push + poll races, history resets and ingestion-mode switches never create
// duplicate tickets.
//
// Loop protection, in layers: automated/bulk/bounce/own mail is filtered by the parser; a sender is
// capped per day; and a thread that keeps receiving mail in quick succession (e.g. two auto-responders
// answering each other through OpsDesk) is handed to a human instead of starting more agent runs.

import { audit } from './audit.ts';
import { db, Prisma, type GmailAccount } from './db.ts';
import type { IdentityStatus } from './generated/prisma/enums.ts';
import { parseGmailMessage, stripQuoted, type GmailMessage } from './integrations/gmail.ts';
import { log } from './log.ts';
import { createTicket, startRunForTicket } from './tickets.ts';

const MAX_TICKETS_PER_SENDER_DAY = 20;
/** Inbound messages in one thread within an hour after which the agent stops replying automatically. */
export const MAX_THREAD_MESSAGES_PER_HOUR = 5;

export async function ingestGmailMessage(account: GmailAccount, msg: GmailMessage): Promise<'created' | 'appended' | 'ignored' | 'duplicate'> {
  const orgId = account.orgId;
  if (await db.inboundMessage.findUnique({ where: { orgId_gmailMessageId: { orgId, gmailMessageId: msg.id } } })) return 'duplicate';
  const own = await db.emailMessage.findMany({ where: { orgId, rfcMessageId: { not: null } }, select: { rfcMessageId: true }, orderBy: { createdAt: 'desc' }, take: 500 });
  const parsed = parseGmailMessage(msg, account.emailAddress, new Set(own.map((e) => e.rfcMessageId!)), { mode: account.ingestionMode });
  // Historical-mail guard: mail received before ingestion was activated is never processed (and not
  // recorded, so a deliberate later backfill is still possible).
  if (account.importFrom && parsed.receivedAt < account.importFrom) return 'ignored';
  const base = {
    orgId,
    gmailMessageId: msg.id,
    gmailThreadId: msg.threadId,
    rfcMessageId: parsed.rfcMessageId,
    fromEmail: parsed.from?.email ?? 'unknown',
    fromName: parsed.from?.name ?? null,
    subject: parsed.subject,
    receivedAt: parsed.receivedAt,
    authResult: parsed.auth.result,
    attachmentCount: parsed.attachments,
  };

  const record = async (data: Prisma.InboundMessageUncheckedCreateInput) => {
    try {
      await db.inboundMessage.create({ data });
      return true;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return false;
      throw error;
    }
  };

  let ignoreReason = parsed.ignoreReason;
  if (!ignoreReason && parsed.from) {
    const recent = await db.inboundMessage.count({ where: { orgId, fromEmail: parsed.from.email, status: { not: 'IGNORED' }, createdAt: { gt: new Date(Date.now() - 86_400_000) } } });
    if (recent >= MAX_TICKETS_PER_SENDER_DAY) ignoreReason = 'sender exceeded daily message limit (possible mail loop)';
  }
  if (ignoreReason) {
    // Recorded (without the body) so it is deduplicated and visible, but never becomes a ticket.
    return (await record({ ...base, bodyText: '', status: 'IGNORED', ignoreReason })) ? 'ignored' : 'duplicate';
  }

  const from = parsed.from!;
  const identity: IdentityStatus = parsed.auth.verified ? 'VERIFIED_EMAIL' : 'UNVERIFIED';
  const org = await db.organization.findUniqueOrThrow({ where: { id: orgId } });
  const existing = await db.supportTicket.findFirst({ where: { orgId, gmailThreadId: msg.threadId, customerEmail: from.email }, orderBy: { createdAt: 'desc' } });

  if (existing) {
    const body = stripQuoted(parsed.bodyText);
    const threadRecent = await db.inboundMessage.count({ where: { orgId, gmailThreadId: msg.threadId, status: { not: 'IGNORED' }, createdAt: { gt: new Date(Date.now() - 3_600_000) } } });
    const loopSuspected = threadRecent >= MAX_THREAD_MESSAGES_PER_HOUR;
    const created = await db.$transaction(async (tx) => {
      try {
        await tx.inboundMessage.create({ data: { ...base, ticketId: existing.id, bodyText: body, status: 'APPENDED' } });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return false;
        throw error;
      }
      // An unverified message in the thread lowers the ticket's identity: a spoofed follow-up
      // cannot ride on an earlier verified message.
      const downgrade = identity === 'UNVERIFIED' && existing.identity === 'VERIFIED_EMAIL';
      await tx.supportTicket.update({
        where: { id: existing.id },
        data: {
          lastInboundAt: parsed.receivedAt,
          ...(loopSuspected ? { status: 'NEEDS_ATTENTION' } : existing.status === 'RESOLVED' || existing.status === 'NEEDS_ATTENTION' || existing.status === 'WAITING_CUSTOMER' ? { status: 'OPEN' } : {}),
          ...(downgrade ? { identity: 'UNVERIFIED', identityNote: 'A follow-up in this thread failed sender verification' } : {}),
        },
      });
      await audit({ orgId, ticketId: existing.id, actorType: 'CUSTOMER', actorId: from.email, action: 'ticket.follow_up_received', data: { gmailMessageId: msg.id, verified: parsed.auth.verified } }, tx);
      if (loopSuspected) {
        await audit({ orgId, ticketId: existing.id, actorType: 'SYSTEM', action: 'ticket.reply_loop_suspected', data: { gmailThreadId: msg.threadId, messagesLastHour: threadRecent + 1 } }, tx);
      }
      return true;
    });
    if (!created) return 'duplicate';
    // Possible auto-reply loop: keep the message for a human, but do not let the agent answer again.
    if (loopSuspected) return 'appended';
    // An active run sees the follow-up at its next step; otherwise start a new run if automation is on.
    if (org.emailAutomationEnabled) {
      await startRunForTicket(org, existing.id, { type: 'SYSTEM', id: 'gmail' }).catch((error: unknown) => {
        log.warn('Follow-up received but agent run not started', { ticketId: existing.id, error: String((error as Error).message) });
      });
    }
    return 'appended';
  }

  let created = false;
  const input = { email: from.email, subject: parsed.subject.slice(0, 200).padEnd(3, '.'), body: parsed.bodyText.slice(0, 5000).padEnd(5, ' ') };
  const options = {
    source: 'GMAIL' as const,
    identity,
    identityNote: parsed.auth.verified ? `Sender verified by Gmail (${parsed.auth.result})` : `Sender not verified (${parsed.auth.result})`,
    gmailThreadId: msg.threadId,
    within: async (tx: Prisma.TransactionClient, ticketId: string) => {
      await tx.inboundMessage.create({ data: { ...base, ticketId, bodyText: parsed.bodyText, status: 'TICKET_CREATED' } });
      created = true;
    },
  };
  try {
    await createTicket(org, input, { type: 'CUSTOMER', id: from.email }, { ...options, enqueue: org.emailAutomationEnabled });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return 'duplicate';
    // Queue or quota limits: keep the ticket, but flag it for a human instead of dropping the email.
    const { ticketId } = await createTicket(org, input, { type: 'CUSTOMER', id: from.email }, { ...options, enqueue: false }).catch((e: unknown) => {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return { ticketId: null };
      throw e;
    });
    if (!ticketId) return 'duplicate';
    await db.supportTicket.update({ where: { id: ticketId }, data: { status: 'NEEDS_ATTENTION' } });
    await audit({ orgId, ticketId, actorType: 'SYSTEM', action: 'run.not_started', data: { reason: String((error as Error).message).slice(0, 300) } });
  }
  return created ? 'created' : 'duplicate';
}
