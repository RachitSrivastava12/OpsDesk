import { audit } from './audit.ts';
import { HttpError, rateLimit } from './auth.ts';
import { config } from './config.ts';
import { db, type Organization, type Tx } from './db.ts';
import type { IdentityStatus, TicketSource } from './generated/prisma/enums.ts';
import { dispatchRun } from './queue.ts';
import type { ObjectSchema } from './validate.ts';
import { integrationSecret, runProviderLabel } from './workspace.ts';

export const ticketSchema: ObjectSchema = {
  type: 'object',
  properties: {
    email: { type: 'string', maxLength: 254, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' },
    subject: { type: 'string', minLength: 3, maxLength: 200 },
    body: { type: 'string', minLength: 5, maxLength: 5000 },
  },
  required: ['email', 'subject', 'body'],
  additionalProperties: false,
};

export interface TicketInput {
  email: string;
  subject: string;
  body: string;
}

export interface TicketOptions {
  source?: TicketSource;
  identity?: IdentityStatus;
  identityNote?: string;
  gmailThreadId?: string;
  /** Start the agent immediately (default true). */
  enqueue?: boolean;
  /** Runs inside the ticket transaction (e.g. to link the inbound message). */
  within?: (tx: Tx, ticketId: string) => Promise<void>;
}

/**
 * Admission control before queueing an agent run: per-workspace queue depth and, for the shared
 * server key, the daily run limit. Rejections are explicit (never silently degraded to mock AI).
 */
export async function assertCanQueueRun(org: Organization) {
  const queued = await db.agentRun.count({ where: { orgId: org.id, status: 'QUEUED' } });
  if (queued >= config.quotas.maxQueuedRunsPerOrg) {
    throw new HttpError(429, `This workspace already has ${queued} agent runs waiting. New tickets are saved but will not start until the queue drains.`);
  }
  if (org.aiProvider !== 'MOCK' && !(await integrationSecret(org.id, org.aiProvider))) {
    await rateLimit('shared-ai-org-day', org.id, config.ai.sharedDailyRunLimit, 86400, {
      failClosed: true,
      message: `This workspace reached its daily limit of ${config.ai.sharedDailyRunLimit} AI runs on the shared server key. Try again tomorrow or connect your own key in Integrations.`,
    });
  }
}

/** Ticket + queued agent run + audit events in one transaction, then dispatch to the worker. */
export async function createTicket(org: Organization, input: TicketInput, actor: { type: 'CUSTOMER' | 'USER' | 'SYSTEM'; id: string }, opts: TicketOptions = {}) {
  const enqueue = opts.enqueue ?? true;
  if (enqueue) await assertCanQueueRun(org);
  const email = input.email.toLowerCase();
  // A self-asserted email (public form) is not proof of identity; an operator-created ticket is.
  const source: TicketSource = opts.source ?? (org.isDemo ? 'DEMO' : actor.type === 'USER' ? 'MANUAL' : 'FORM');
  const identity: IdentityStatus = opts.identity ?? (org.isDemo ? 'SAMPLE' : actor.type === 'USER' ? 'OPERATOR_VERIFIED' : 'UNVERIFIED');
  const customer = await db.customer.findUnique({ where: { orgId_email: { orgId: org.id, email } } });
  const { ticket, run } = await db.$transaction(async (tx) => {
    const ticket = await tx.supportTicket.create({
      data: {
        orgId: org.id,
        customerId: customer?.id ?? null,
        customerEmail: email,
        subject: input.subject,
        body: input.body,
        source,
        identity,
        identityNote: opts.identityNote ?? (identity === 'OPERATOR_VERIFIED' ? 'Created by a workspace member' : null),
        gmailThreadId: opts.gmailThreadId ?? null,
        lastInboundAt: new Date(),
      },
    });
    await audit({ orgId: org.id, ticketId: ticket.id, actorType: actor.type, actorId: actor.id, action: 'ticket.created', data: { subject: input.subject, source, identity } }, tx);
    if (opts.within) await opts.within(tx, ticket.id);
    const run = enqueue ? await createRunTx(tx, org, ticket.id) : null;
    return { ticket, run };
  });
  const dispatched = run ? await dispatchRun(org.id, run.id) : false;
  return { ticketId: ticket.id, runId: run?.id ?? null, dispatched };
}

async function createRunTx(tx: Tx, org: Organization, ticketId: string) {
  const run = await tx.agentRun.create({ data: { orgId: org.id, ticketId, ...runProviderLabel(org), maxSteps: org.maxAgentSteps } });
  await audit({ orgId: org.id, ticketId, runId: run.id, actorType: 'SYSTEM', action: 'run.queued' }, tx);
  return run;
}

/** Starts a new agent run for an existing ticket unless one is already active. */
export async function startRunForTicket(org: Organization, ticketId: string, actor: { type: 'USER' | 'SYSTEM'; id: string }) {
  const active = await db.agentRun.findFirst({ where: { orgId: org.id, ticketId, status: { in: ['QUEUED', 'RUNNING', 'WAITING_APPROVAL'] } } });
  if (active) return { runId: active.id, started: false };
  await assertCanQueueRun(org);
  const run = await db.$transaction(async (tx) => {
    const run = await createRunTx(tx, org, ticketId);
    await tx.supportTicket.update({ where: { id: ticketId }, data: { status: 'OPEN' } });
    await audit({ orgId: org.id, ticketId, runId: run.id, actorType: actor.type, actorId: actor.id, action: 'run.started_for_ticket' }, tx);
    return run;
  });
  await dispatchRun(org.id, run.id);
  return { runId: run.id, started: true };
}
