// Workspace-scoped operational API: metrics, inbox, runs, approvals, customers, orders, audit.
// Every query is filtered by req.user.orgId (the caller's active workspace).

import express from 'express';
import { randomUUID } from 'node:crypto';
import { retryFailedRefund, RecoveryRefused } from '../actions.ts';
import { audit, digestOf } from '../audit.ts';
import { authenticate, HttpError, requireAdmin, type AuthedRequest } from '../auth.ts';
import { config, describeConfig } from '../config.ts';
import { db, dbSchema, Prisma } from '../db.ts';
import type { ApprovalStatus, OrderStatus, RunStatus, TicketIntent, TicketStatus } from '../generated/prisma/enums.ts';
import { queueReply } from '../outbox.ts';
import { dispatchRun } from '../queue.ts';
import { cancellationEligibility, refundEligibility } from '../rules.ts';
import { createTicket, startRunForTicket, ticketSchema, type TicketInput } from '../tickets.ts';
import { validateObject, type ObjectSchema } from '../validate.ts';
import { refundExecutionMode, ruleOptions } from '../workspace.ts';

/** Approvals older than this must be re-proposed: the facts a reviewer saw may be stale. */
const APPROVAL_MAX_AGE_MS = 72 * 3_600_000;

const ID = /^[a-z0-9]{10,40}$/;
export const id = (value: unknown) => {
  if (typeof value !== 'string' || !ID.test(value)) throw new HttpError(404, 'Not found');
  return value;
};
export function parse<T>(schema: ObjectSchema, body: unknown): T {
  const result = validateObject<T>(schema, body ?? {});
  if (!result.ok) throw new HttpError(400, 'Validation failed', result.errors);
  return result.value;
}
const str = (v: unknown, max = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
function oneOf<T extends string>(v: unknown, allowed: readonly T[]): T | undefined {
  if (v === undefined || v === '') return undefined;
  if (typeof v !== 'string' || !allowed.includes(v as T)) throw new HttpError(400, `Invalid filter value "${String(v).slice(0, 40)}"`);
  return v as T;
}
function paging(q: Record<string, unknown>) {
  const page = Math.min(Math.max(Number(q.page) || 1, 1), 10_000);
  const pageSize = Math.min(Math.max(Number(q.pageSize) || 25, 1), 100);
  return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize };
}

const TICKET_STATUSES = ['OPEN', 'IN_PROGRESS', 'WAITING_APPROVAL', 'WAITING_CUSTOMER', 'RESOLVED', 'NEEDS_ATTENTION'] as const satisfies readonly TicketStatus[];
const INTENTS = ['ORDER_STATUS', 'REFUND', 'CANCELLATION', 'GENERAL'] as const satisfies readonly TicketIntent[];
const RUN_STATUSES = ['QUEUED', 'RUNNING', 'WAITING_APPROVAL', 'COMPLETED', 'FAILED'] as const satisfies readonly RunStatus[];
const APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'EXECUTED', 'FAILED'] as const satisfies readonly ApprovalStatus[];
const ORDER_STATUSES = ['PENDING', 'PAID', 'SHIPPED', 'DELIVERED', 'CANCELLED', 'REFUNDED'] as const satisfies readonly OrderStatus[];
const ACTOR_TYPES = ['SYSTEM', 'AGENT', 'USER', 'CUSTOMER'] as const;
const AUDIT_CATEGORIES = ['ticket', 'run', 'agent', 'tool', 'approval', 'refund', 'order', 'dispatch', 'workspace', 'integration'] as const;

const table = (name: string) => Prisma.raw(`"${dbSchema}"."${name}"`);

export function appRouter() {
  const api = express.Router();
  api.use(authenticate);

  api.get('/me', async (req: AuthedRequest, res) => {
    const user = req.user!;
    const org = await db.organization.findUniqueOrThrow({ where: { id: user.orgId } });
    res.json({
      user: { id: user.id, name: user.name, email: user.email, role: user.role },
      org: { id: org.id, slug: org.slug, name: org.name, agentPaused: org.agentPaused },
      system: describeConfig(),
    });
  });

  // ---- Overview metrics (aggregated over ALL records of the workspace) ----------------------
  api.get('/metrics/overview', async (req: AuthedRequest, res) => {
    const orgId = req.user!.orgId;
    const [ticketsTotal, ticketsByStatus, pendingApprovals, runsByStatus, refundAgg, avgRow, activity, recentTickets, pendingList, failedRuns] = await Promise.all([
      db.supportTicket.count({ where: { orgId } }),
      db.supportTicket.groupBy({ by: ['status'], where: { orgId }, _count: { _all: true } }),
      db.approvalRequest.count({ where: { orgId, status: 'PENDING' } }),
      db.agentRun.groupBy({ by: ['status'], where: { orgId }, _count: { _all: true } }),
      db.refund.aggregate({ where: { orgId, status: 'SUCCEEDED' }, _sum: { amountCents: true }, _count: { _all: true } }),
      db.$queryRaw<{ avg_seconds: number | null; n: bigint }[]>`
        SELECT avg(extract(epoch FROM (r."completedAt" - t."createdAt")))::float8 AS avg_seconds, count(*) AS n
        FROM ${table('agent_runs')} r JOIN ${table('support_tickets')} t ON t.id = r."ticketId"
        WHERE r."orgId" = ${orgId} AND r.status = 'COMPLETED' AND r."completedAt" IS NOT NULL`,
      db.$queryRaw<{ day: string; tickets: number; completed: number; failed: number; tools: number }[]>`
        SELECT to_char(d, 'YYYY-MM-DD') AS day,
          (SELECT count(*) FROM ${table('support_tickets')} t WHERE t."orgId" = ${orgId} AND t."createdAt" >= d AND t."createdAt" < d + interval '1 day')::int AS tickets,
          (SELECT count(*) FROM ${table('agent_runs')} r WHERE r."orgId" = ${orgId} AND r.status = 'COMPLETED' AND r."completedAt" >= d AND r."completedAt" < d + interval '1 day')::int AS completed,
          (SELECT count(*) FROM ${table('agent_runs')} r WHERE r."orgId" = ${orgId} AND r.status = 'FAILED' AND r."completedAt" >= d AND r."completedAt" < d + interval '1 day')::int AS failed,
          (SELECT count(*) FROM ${table('tool_executions')} x WHERE x."orgId" = ${orgId} AND x."createdAt" >= d AND x."createdAt" < d + interval '1 day')::int AS tools
        FROM generate_series(date_trunc('day', now() AT TIME ZONE 'utc') - interval '13 days', date_trunc('day', now() AT TIME ZONE 'utc'), interval '1 day') d
        ORDER BY d`,
      db.supportTicket.findMany({ where: { orgId }, orderBy: { createdAt: 'desc' }, take: 6, include: { customer: { select: { name: true } } } }),
      db.approvalRequest.findMany({ where: { orgId, status: 'PENDING' }, orderBy: { createdAt: 'asc' }, take: 5, include: { run: { select: { ticket: { select: { subject: true, customerEmail: true } } } } } }),
      db.agentRun.findMany({ where: { orgId, status: 'FAILED' }, orderBy: { updatedAt: 'desc' }, take: 5, include: { ticket: { select: { subject: true } } } }),
    ]);
    const byStatus = (rows: { status: string; _count: { _all: number } }[], s: string) => rows.find((r) => r.status === s)?._count._all ?? 0;
    res.json({
      tickets: {
        total: ticketsTotal,
        resolved: byStatus(ticketsByStatus, 'RESOLVED'),
        needsAttention: byStatus(ticketsByStatus, 'NEEDS_ATTENTION'),
        byStatus: Object.fromEntries(ticketsByStatus.map((r) => [r.status, r._count._all])),
      },
      approvals: { pending: pendingApprovals },
      runs: {
        active: byStatus(runsByStatus, 'QUEUED') + byStatus(runsByStatus, 'RUNNING'),
        waitingApproval: byStatus(runsByStatus, 'WAITING_APPROVAL'),
        failed: byStatus(runsByStatus, 'FAILED'),
        completed: byStatus(runsByStatus, 'COMPLETED'),
      },
      resolution: { averageSeconds: avgRow[0]?.avg_seconds ?? null, sampleSize: Number(avgRow[0]?.n ?? 0) },
      refunds: { totalCents: refundAgg._sum.amountCents ?? 0, count: refundAgg._count._all },
      activity,
      recentTickets,
      attention: { pendingApprovals: pendingList, failedRuns },
    });
  });

  // ---- Tickets -------------------------------------------------------------------------------
  api.get('/tickets', async (req: AuthedRequest, res) => {
    const orgId = req.user!.orgId;
    const { page, pageSize, skip, take } = paging(req.query);
    const q = str(req.query.q);
    const status = oneOf(req.query.status, TICKET_STATUSES);
    const intent = oneOf(req.query.intent, INTENTS);
    const where: Prisma.SupportTicketWhereInput = {
      orgId,
      ...(status ? { status } : {}),
      ...(intent ? { intent } : {}),
      ...(q
        ? { OR: [{ subject: { contains: q, mode: 'insensitive' } }, { body: { contains: q, mode: 'insensitive' } }, { customerEmail: { contains: q, mode: 'insensitive' } }, { customer: { name: { contains: q, mode: 'insensitive' } } }] }
        : {}),
    };
    const [items, total, facets] = await Promise.all([
      db.supportTicket.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        include: { customer: { select: { name: true } }, runs: { orderBy: { createdAt: 'desc' }, take: 1, select: { id: true, status: true, aiProvider: true, steps: true } } },
      }),
      db.supportTicket.count({ where }),
      db.supportTicket.groupBy({ by: ['status'], where: { orgId }, _count: { _all: true } }),
    ]);
    res.json({ items, total, page, pageSize, statusCounts: Object.fromEntries(facets.map((f) => [f.status, f._count._all])) });
  });

  api.post('/tickets', async (req: AuthedRequest, res) => {
    const input = parse<TicketInput>(ticketSchema, req.body);
    const org = await db.organization.findUniqueOrThrow({ where: { id: req.user!.orgId } });
    res.status(202).json(await createTicket(org, input, { type: 'USER', id: req.user!.id }));
  });

  api.get('/tickets/:id', async (req: AuthedRequest, res) => {
    const orgId = req.user!.orgId;
    const ticket = await db.supportTicket.findFirst({
      where: { id: id(req.params.id), orgId },
      include: {
        customer: true,
        runs: { orderBy: { createdAt: 'desc' }, include: { approvals: { orderBy: { createdAt: 'asc' } } } },
        emails: { orderBy: { createdAt: 'asc' } },
        inbound: { where: { status: { not: 'IGNORED' } }, orderBy: { receivedAt: 'asc' }, take: 100, select: { id: true, fromEmail: true, fromName: true, subject: true, bodyText: true, receivedAt: true, status: true, authResult: true, attachmentCount: true } },
      },
    });
    if (!ticket) throw new HttpError(404, 'Not found');
    const orders = ticket.customerId
      ? await db.order.findMany({ where: { orgId, customerId: ticket.customerId }, orderBy: { placedAt: 'desc' }, take: 10, include: { refund: { select: { status: true, amountCents: true } } } })
      : [];
    res.json({
      ...ticket,
      runs: ticket.runs.map(({ leaseToken: _l, messages: _m, ...r }) => r),
      emails: ticket.emails.map(({ idempotencyKey: _k, ...e }) => e),
      customerOrders: orders.map(({ paymentIntentId: _p, ...o }) => o),
    });
  });

  /** A workspace member confirms the customer's identity (e.g. after checking order details by phone). */
  api.post('/tickets/:id/verify-identity', requireAdmin, async (req: AuthedRequest, res) => {
    const user = req.user!;
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 300) : '';
    if (note.length < 5) throw new HttpError(400, 'Validation failed', ['Describe how the identity was verified (at least 5 characters)']);
    const ticket = await db.supportTicket.findFirst({ where: { id: id(req.params.id), orgId: user.orgId } });
    if (!ticket) throw new HttpError(404, 'Not found');
    await db.$transaction(async (tx) => {
      await tx.supportTicket.update({ where: { id: ticket.id }, data: { identity: 'OPERATOR_VERIFIED', identityNote: `Verified by ${user.name}: ${note}` } });
      await audit({ orgId: user.orgId, ticketId: ticket.id, actorType: 'USER', actorId: user.id, action: 'ticket.identity_verified', data: { from: ticket.identity, note } }, tx);
    });
    res.json({ identity: 'OPERATOR_VERIFIED' });
  });

  /** Start (or restart) the agent on a ticket, e.g. an ingested email when automation is off. */
  api.post('/tickets/:id/run', requireAdmin, async (req: AuthedRequest, res) => {
    const org = await db.organization.findUniqueOrThrow({ where: { id: req.user!.orgId } });
    const ticket = await db.supportTicket.findFirst({ where: { id: id(req.params.id), orgId: org.id } });
    if (!ticket) throw new HttpError(404, 'Not found');
    res.status(202).json(await startRunForTicket(org, ticket.id, { type: 'USER', id: req.user!.id }));
  });

  api.post('/tickets/:id/replies', async (req: AuthedRequest, res) => {
    const user = req.user!;
    const input = parse<{ message: string }>({ type: 'object', properties: { message: { type: 'string', minLength: 1, maxLength: 4000 } }, required: ['message'], additionalProperties: false }, req.body);
    const ticket = await db.supportTicket.findFirst({ where: { id: id(req.params.id), orgId: user.orgId } });
    if (!ticket) throw new HttpError(404, 'Not found');
    // Through the durable outbox: sent via the connected mailbox, or recorded as simulated.
    const { email } = await queueReply({ ticketId: ticket.id, orgId: user.orgId, body: input.message, kind: 'OPERATOR', idempotencyKey: `manual_${randomUUID()}` });
    await audit({ orgId: user.orgId, ticketId: ticket.id, actorType: 'USER', actorId: user.id, action: 'ticket.reply_queued', data: { emailId: email.id, status: email.status } });
    const { idempotencyKey: _k, ...view } = email;
    res.status(201).json(view);
  });

  api.post('/tickets/:id/status', async (req: AuthedRequest, res) => {
    const user = req.user!;
    const status = oneOf(req.body?.status, ['OPEN', 'RESOLVED'] as const);
    if (!status) throw new HttpError(400, 'Validation failed', ['"status" must be OPEN or RESOLVED']);
    const ticket = await db.supportTicket.findFirst({ where: { id: id(req.params.id), orgId: user.orgId } });
    if (!ticket) throw new HttpError(404, 'Not found');
    await db.$transaction(async (tx) => {
      await tx.supportTicket.update({ where: { id: ticket.id }, data: { status } });
      await audit({ orgId: user.orgId, ticketId: ticket.id, actorType: 'USER', actorId: user.id, action: 'ticket.status_changed', data: { from: ticket.status, to: status } }, tx);
    });
    res.json({ status });
  });

  // ---- Agent runs ----------------------------------------------------------------------------
  api.get('/runs', async (req: AuthedRequest, res) => {
    const orgId = req.user!.orgId;
    const { page, pageSize, skip, take } = paging(req.query);
    const status = oneOf(req.query.status, RUN_STATUSES);
    const q = str(req.query.q);
    const where: Prisma.AgentRunWhereInput = {
      orgId,
      ...(status ? { status } : {}),
      ...(q ? { OR: [{ id: q }, { ticket: { subject: { contains: q, mode: 'insensitive' } } }, { ticket: { customerEmail: { contains: q, mode: 'insensitive' } } }] } : {}),
    };
    const [rows, total, facets] = await Promise.all([
      db.agentRun.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        select: {
          id: true, status: true, aiProvider: true, model: true, steps: true, maxSteps: true, attempts: true, lastError: true, summary: true,
          createdAt: true, startedAt: true, completedAt: true,
          ticket: { select: { id: true, subject: true, customerEmail: true, intent: true } },
          _count: { select: { tools: true, approvals: true } },
        },
      }),
      db.agentRun.count({ where }),
      db.agentRun.groupBy({ by: ['status'], where: { orgId }, _count: { _all: true } }),
    ]);
    const items = rows.map((r) => ({ ...r, durationMs: r.completedAt ? r.completedAt.getTime() - r.createdAt.getTime() : null }));
    res.json({ items, total, page, pageSize, statusCounts: Object.fromEntries(facets.map((f) => [f.status, f._count._all])) });
  });

  api.get('/runs/:id', async (req: AuthedRequest, res) => {
    const orgId = req.user!.orgId;
    const run = await db.agentRun.findFirst({
      where: { id: id(req.params.id), orgId },
      include: {
        ticket: { include: { customer: { select: { id: true, name: true, email: true } } } },
        tools: { orderBy: { createdAt: 'asc' } },
        approvals: { orderBy: { createdAt: 'asc' }, include: { decidedBy: { select: { name: true } } } },
        emails: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!run) throw new HttpError(404, 'Not found');
    const events = await db.auditEvent.findMany({ where: { orgId, runId: run.id }, orderBy: { createdAt: 'asc' }, take: 500 });
    // The raw model conversation is not returned: the UI shows recorded actions and summaries only.
    const { leaseToken: _l, messages: _m, ...rest } = run;
    res.json({ ...rest, durationMs: run.completedAt ? run.completedAt.getTime() - run.createdAt.getTime() : null, events });
  });

  api.post('/runs/:id/retry', requireAdmin, async (req: AuthedRequest, res) => {
    const user = req.user!;
    const run = await db.agentRun.findFirst({ where: { id: id(req.params.id), orgId: user.orgId } });
    if (!run) throw new HttpError(404, 'Not found');
    const moved = await db.$transaction(async (tx) => {
      const r = await tx.agentRun.updateMany({ where: { id: run.id, status: 'FAILED' }, data: { status: 'QUEUED', queuedAt: new Date(), completedAt: null } });
      if (r.count === 0) return false;
      await tx.supportTicket.update({ where: { id: run.ticketId }, data: { status: 'IN_PROGRESS' } });
      await audit({ orgId: user.orgId, runId: run.id, ticketId: run.ticketId, actorType: 'USER', actorId: user.id, action: 'run.retry_requested' }, tx);
      return true;
    });
    if (!moved) throw new HttpError(409, 'Only failed runs can be retried');
    await dispatchRun(user.orgId, run.id);
    res.json({ status: 'QUEUED' });
  });

  // ---- Approvals -----------------------------------------------------------------------------
  api.get('/approvals', async (req: AuthedRequest, res) => {
    const orgId = req.user!.orgId;
    const status = oneOf(req.query.status, APPROVAL_STATUSES);
    const { page, pageSize, skip, take } = paging(req.query);
    const where = { orgId, ...(status ? { status } : {}) };
    const [rows, total, facets, org] = await Promise.all([
      db.approvalRequest.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        include: {
          run: { select: { id: true, ticket: { select: { id: true, subject: true, body: true, customerEmail: true, source: true, identity: true, identityNote: true, customer: { select: { id: true, name: true } } } } } },
          refund: { select: { status: true, executionMode: true, providerRefundId: true, error: true, provider: true } },
          decidedBy: { select: { name: true } },
        },
      }),
      db.approvalRequest.count({ where }),
      db.approvalRequest.groupBy({ by: ['status'], where: { orgId }, _count: { _all: true } }),
      db.organization.findUniqueOrThrow({ where: { id: orgId } }),
    ]);
    const orderIds = [...new Set(rows.map((a) => (a.parameters as { orderId?: string }).orderId).filter(Boolean))] as string[];
    const orders = await db.order.findMany({ where: { orgId, id: { in: orderIds } }, include: { refund: true } });
    // What the policy check returned when the agent requested the action.
    const checks = await db.toolExecution.findMany({
      where: { orgId, runId: { in: rows.map((a) => a.runId) }, name: 'check_refund_eligibility', status: 'SUCCEEDED' },
      orderBy: { createdAt: 'desc' },
    });
    const items = rows.map((a) => {
      const params = a.parameters as { orderId?: string; orderNumber?: string };
      const order = orders.find((o) => o.id === params.orderId);
      const recorded = checks.find((c) => c.runId === a.runId && (c.output as { orderNumber?: string } | null)?.orderNumber === params.orderNumber);
      let policyNow = null;
      if (order && a.status === 'PENDING') {
        policyNow = a.action === 'REFUND' ? refundEligibility(order, Boolean(order.refund), ruleOptions(org)) : cancellationEligibility(order);
        if (a.action === 'CANCEL_ORDER' && !org.allowCancellations) policyNow = { eligible: false, code: 'POLICY_DISABLED', reason: 'Cancellations are disabled in workspace policy.' };
      }
      return {
        ...a,
        order: order
          ? { id: order.id, number: order.number, status: order.status, totalCents: order.totalCents, currency: order.currency, items: order.items, placedAt: order.placedAt, deliveredAt: order.deliveredAt, source: order.source, test: order.test, externalName: order.externalName }
          : null,
        execution: order ? refundExecutionMode(org, order) : null,
        expired: a.status === 'PENDING' && Date.now() - a.createdAt.getTime() > APPROVAL_MAX_AGE_MS,
        policyAtRequest: recorded?.output ?? null,
        policyNow,
      };
    });
    res.json({ items, total, page, pageSize, statusCounts: Object.fromEntries(facets.map((f) => [f.status, f._count._all])) });
  });

  const decisionSchema: ObjectSchema = {
    type: 'object',
    properties: {
      decision: { type: 'string', enum: ['APPROVE', 'REJECT'] },
      parametersDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      note: { type: 'string', maxLength: 1000 },
    },
    required: ['decision', 'parametersDigest'],
    additionalProperties: false,
  };

  api.post('/approvals/:id/decision', requireAdmin, async (req: AuthedRequest, res) => {
    const user = req.user!;
    const input = parse<{ decision: 'APPROVE' | 'REJECT'; parametersDigest: string; note?: string }>(decisionSchema, req.body);
    const approval = await db.approvalRequest.findFirst({ where: { id: id(req.params.id), orgId: user.orgId }, include: { run: true } });
    if (!approval) throw new HttpError(404, 'Not found');
    if (approval.status !== 'PENDING') throw new HttpError(409, `Approval already ${approval.status.toLowerCase()}`);
    // The reviewer must approve exactly the parameters they were shown.
    if (input.parametersDigest !== approval.parametersDigest) throw new HttpError(409, 'Approval parameters do not match what was reviewed');
    if (digestOf(approval.parameters) !== approval.parametersDigest) {
      await audit({ orgId: user.orgId, runId: approval.runId, actorType: 'SYSTEM', action: 'approval.tamper_detected', data: { approvalId: approval.id } });
      throw new HttpError(409, 'Stored approval parameters have been modified; refusing decision');
    }
    if (input.decision === 'APPROVE') {
      if (Date.now() - approval.createdAt.getTime() > APPROVAL_MAX_AGE_MS) throw new HttpError(409, 'This request is older than 72 hours. Reject it and ask the agent to re-check the order.');
      // Re-validate against current facts before accepting an approval.
      const params = approval.parameters as { orderId?: string; executionMode?: string };
      const org = await db.organization.findUniqueOrThrow({ where: { id: user.orgId } });
      const order = params.orderId ? await db.order.findFirst({ where: { id: params.orderId, orgId: user.orgId }, include: { refund: true } }) : null;
      if (!order) throw new HttpError(409, 'The order no longer exists');
      const rule = approval.action === 'REFUND' ? refundEligibility(order, Boolean(order.refund), ruleOptions(org)) : cancellationEligibility(order);
      if (!rule.eligible) throw new HttpError(409, `Policy no longer allows this action: ${rule.reason}`);
      const mode = refundExecutionMode(org, order);
      if (params.executionMode && params.executionMode !== 'none' && (params.executionMode !== mode.mode || !mode.allowed)) {
        throw new HttpError(409, mode.allowed ? 'The payment mode for this order changed since the request' : `Cannot execute: ${mode.reason}`);
      }
    }
    const status = input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    const resumed = await db.$transaction(async (tx) => {
      const moved = await tx.approvalRequest.updateMany({
        where: { id: approval.id, status: 'PENDING', parametersDigest: input.parametersDigest },
        data: { status, decidedById: user.id, decidedAt: new Date(), decisionNote: input.note ?? null },
      });
      if (moved.count === 0) throw new HttpError(409, 'Approval was decided concurrently');
      await audit(
        {
          orgId: user.orgId,
          runId: approval.runId,
          ticketId: approval.run.ticketId,
          actorType: 'USER',
          actorId: user.id,
          action: status === 'APPROVED' ? 'approval.approved' : 'approval.rejected',
          data: { approvalId: approval.id, action: approval.action, parameters: approval.parameters, parametersDigest: approval.parametersDigest, note: input.note ?? null },
        },
        tx,
      );
      const stillPending = await tx.approvalRequest.count({ where: { runId: approval.runId, status: 'PENDING' } });
      if (stillPending > 0) return false;
      const r = await tx.agentRun.updateMany({ where: { id: approval.runId, status: 'WAITING_APPROVAL' }, data: { status: 'QUEUED', queuedAt: new Date() } });
      if (r.count) await audit({ orgId: user.orgId, runId: approval.runId, ticketId: approval.run.ticketId, actorType: 'SYSTEM', action: 'run.resumed' }, tx);
      return r.count > 0;
    });
    if (resumed) await dispatchRun(user.orgId, approval.runId);
    res.json({ status, resumed });
  });

  const retrySchema: ObjectSchema = {
    type: 'object',
    properties: { parametersDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' }, note: { type: 'string', maxLength: 1000 } },
    required: ['parametersDigest'],
    additionalProperties: false,
  };

  /**
   * Retry a FAILED refund approval. The administrator re-confirms the exact approved parameters; the
   * provider is reconciled (read-only) first, so a refund that actually went through is recorded
   * instead of being sent again. See retryFailedRefund for the full protocol.
   */
  api.post('/approvals/:id/retry', requireAdmin, async (req: AuthedRequest, res) => {
    const user = req.user!;
    const input = parse<{ parametersDigest: string; note?: string }>(retrySchema, req.body);
    try {
      const outcome = await retryFailedRefund(user.orgId, id(req.params.id), { userId: user.id, parametersDigest: input.parametersDigest, note: input.note });
      res.json(outcome);
    } catch (error) {
      if (error instanceof RecoveryRefused) throw new HttpError(error.status, error.message);
      throw error;
    }
  });

  // ---- Customers & orders --------------------------------------------------------------------
  api.get('/customers', async (req: AuthedRequest, res) => {
    const orgId = req.user!.orgId;
    const { page, pageSize, skip, take } = paging(req.query);
    const q = str(req.query.q);
    const where: Prisma.CustomerWhereInput = { orgId, ...(q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { email: { contains: q, mode: 'insensitive' } }] } : {}) };
    const [rows, total] = await Promise.all([
      db.customer.findMany({ where, orderBy: { name: 'asc' }, skip, take, include: { _count: { select: { orders: true, tickets: true } } } }),
      db.customer.count({ where }),
    ]);
    const spend = await db.order.groupBy({ by: ['customerId'], where: { orgId, customerId: { in: rows.map((c) => c.id) }, status: { notIn: ['CANCELLED', 'PENDING'] } }, _sum: { totalCents: true } });
    const items = rows.map((c) => ({ ...c, lifetimeValueCents: spend.find((s) => s.customerId === c.id)?._sum.totalCents ?? 0 }));
    res.json({ items, total, page, pageSize });
  });

  api.get('/customers/:id', async (req: AuthedRequest, res) => {
    const orgId = req.user!.orgId;
    const customer = await db.customer.findFirst({
      where: { id: id(req.params.id), orgId },
      include: {
        orders: { orderBy: { placedAt: 'desc' }, include: { refund: true } },
        tickets: { orderBy: { createdAt: 'desc' }, take: 50, select: { id: true, subject: true, status: true, intent: true, createdAt: true } },
      },
    });
    if (!customer) throw new HttpError(404, 'Not found');
    const refunds = customer.orders.flatMap((o) => (o.refund ? [{ ...o.refund, orderNumber: o.number }] : []));
    res.json({
      ...customer,
      orders: customer.orders.map(({ paymentIntentId: _p, ...o }) => o),
      refunds,
      refundedCents: refunds.filter((r) => r.status === 'SUCCEEDED').reduce((s, r) => s + r.amountCents, 0),
    });
  });

  api.get('/orders', async (req: AuthedRequest, res) => {
    const orgId = req.user!.orgId;
    const { page, pageSize, skip, take } = paging(req.query);
    const q = str(req.query.q);
    const status = oneOf(req.query.status, ORDER_STATUSES);
    const where: Prisma.OrderWhereInput = {
      orgId,
      ...(status ? { status } : {}),
      ...(q ? { OR: [{ number: { contains: q, mode: 'insensitive' } }, { customer: { name: { contains: q, mode: 'insensitive' } } }, { customer: { email: { contains: q, mode: 'insensitive' } } }] } : {}),
    };
    const [rows, total, facets] = await Promise.all([
      db.order.findMany({
        where,
        orderBy: { placedAt: 'desc' },
        skip,
        take,
        include: { customer: { select: { id: true, name: true, email: true } }, refund: { select: { status: true, amountCents: true, provider: true, providerRefundId: true } } },
      }),
      db.order.count({ where }),
      db.order.groupBy({ by: ['status'], where: { orgId }, _count: { _all: true } }),
    ]);
    res.json({
      items: rows.map(({ paymentIntentId, ...o }) => ({ ...o, hasPaymentIntent: Boolean(paymentIntentId) })),
      total,
      page,
      pageSize,
      statusCounts: Object.fromEntries(facets.map((f) => [f.status, f._count._all])),
    });
  });

  api.get('/orders/:id', async (req: AuthedRequest, res) => {
    const orgId = req.user!.orgId;
    const order = await db.order.findFirst({ where: { id: id(req.params.id), orgId }, include: { customer: true, refund: true } });
    if (!order) throw new HttpError(404, 'Not found');
    const approvals = await db.approvalRequest.findMany({
      where: { orgId, parameters: { path: ['orderId'], equals: order.id } },
      orderBy: { createdAt: 'desc' },
      include: { decidedBy: { select: { name: true } }, run: { select: { id: true, ticketId: true } } },
    });
    const { paymentIntentId, ...rest } = order;
    res.json({ ...rest, hasPaymentIntent: Boolean(paymentIntentId), approvals });
  });

  // ---- Audit log -----------------------------------------------------------------------------
  api.get('/audit-events', async (req: AuthedRequest, res) => {
    const orgId = req.user!.orgId;
    const { page, pageSize, skip, take } = paging(req.query);
    const runId = typeof req.query.runId === 'string' && req.query.runId ? id(req.query.runId) : undefined;
    const actorType = oneOf(req.query.actorType, ACTOR_TYPES);
    const category = oneOf(req.query.category, AUDIT_CATEGORIES);
    const q = str(req.query.q, 100);
    const where: Prisma.AuditEventWhereInput = {
      orgId,
      ...(runId ? { runId } : {}),
      ...(actorType ? { actorType } : {}),
      ...(category ? { action: { startsWith: `${category}.` } } : {}),
      ...(q ? { OR: [{ action: { contains: q, mode: 'insensitive' } }, { runId: q }, { ticketId: q }, { actorId: q }] } : {}),
    };
    const [items, total] = await Promise.all([db.auditEvent.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }), db.auditEvent.count({ where })]);
    // Resolve user actor ids to names for display (same workspace only).
    const userIds = [...new Set(items.filter((e) => e.actorType === 'USER' && e.actorId).map((e) => e.actorId!))];
    const users = await db.user.findMany({ where: { orgId, id: { in: userIds } }, select: { id: true, name: true } });
    res.json({ items: items.map((e) => ({ ...e, actorName: users.find((u) => u.id === e.actorId)?.name ?? null })), total, page, pageSize });
  });

  return api;
}
