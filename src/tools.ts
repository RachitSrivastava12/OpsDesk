// The tool execution boundary. Every agent tool call - whether it comes from the real LLM,
// the mock provider, or an external MCP client - is authorized, validated and checked
// against deterministic business rules here. Prompts are never relied on for safety.
//
// Key safety properties:
// - Tool context (organization, run, ticket, customer) comes from the server-side run record,
//   never from tool arguments, so the model cannot address other customers or tenants.
// - Sensitive tools (request_refund, cancel_order) can only create approval requests.
//   Execution happens later in actions.ts after a human approves the exact parameters.
// - Replies always go to the ticket's own email address.

import { audit, digestOf, sha256 } from './audit.ts';
import { config } from './config.ts';
import { db, Prisma } from './db.ts';
import type { ApprovalAction } from './generated/prisma/enums.ts';
import { errorMessage } from './log.ts';
import { queueReply } from './outbox.ts';
import { cancellationEligibility, refundEligibility } from './rules.ts';
import { validateObject, type ObjectSchema } from './validate.ts';
import { refundExecutionMode, ruleOptions } from './workspace.ts';

/** Identity levels sufficient for proposing financial actions (still subject to human approval). */
const FINANCIAL_IDENTITY = new Set(['VERIFIED_EMAIL', 'OPERATOR_VERIFIED', 'SAMPLE']);

const ORDER_NUMBER = { type: 'string', description: 'Order number, e.g. NS-1001 or #1001', pattern: '^#?[A-Za-z0-9-]{1,40}$', maxLength: 41 } as const;
const REASON = { type: 'string', description: 'Short justification for the reviewer', maxLength: 500 } as const;

export const toolDefinitions = [
  {
    name: 'record_intent',
    description: 'Record the classified customer intent for this ticket. Call this first.',
    inputSchema: {
      type: 'object',
      properties: {
        intent: { type: 'string', enum: ['ORDER_STATUS', 'REFUND', 'CANCELLATION', 'GENERAL'] },
        summary: { type: 'string', description: 'One-sentence summary of the request', maxLength: 300 },
      },
      required: ['intent'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_customer',
    description: 'Look up the customer who opened this ticket. Takes no arguments; other customers cannot be accessed.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_order',
    description: "Get one of the ticket customer's orders by order number, or their most recent order if omitted.",
    inputSchema: { type: 'object', properties: { orderNumber: ORDER_NUMBER }, additionalProperties: false },
  },
  {
    name: 'check_refund_eligibility',
    description: 'Evaluate the deterministic refund policy for an order of the ticket customer.',
    inputSchema: { type: 'object', properties: { orderNumber: ORDER_NUMBER }, required: ['orderNumber'], additionalProperties: false },
  },
  {
    name: 'request_refund',
    description: 'Propose a full refund. This does NOT refund: it creates a request that a human administrator must approve.',
    inputSchema: {
      type: 'object',
      properties: { orderNumber: ORDER_NUMBER, reason: REASON },
      required: ['orderNumber', 'reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'cancel_order',
    description: 'Propose cancelling an unshipped order (paid orders are refunded). Requires human approval.',
    inputSchema: {
      type: 'object',
      properties: { orderNumber: ORDER_NUMBER, reason: REASON },
      required: ['orderNumber', 'reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_store_policy',
    description: "Get this store's configured customer policies (refund window, cancellations, what requires a teammate). The only allowed source of policy statements.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'send_customer_reply',
    description:
      "The ONLY way to answer the customer: queues an email to the ticket's customer (recipient is fixed). Your plain text output is never shown to the customer. Set next_step to waiting_for_customer when your message asks the customer for information.",
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', minLength: 1, maxLength: 4000 },
        next_step: { type: 'string', enum: ['resolved', 'waiting_for_customer'], description: 'resolved (default) or waiting_for_customer' },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    name: 'escalate_to_human',
    description: 'Hand this ticket to a human teammate when you cannot answer from tool results and store policy. You may still send the customer a short holding reply first.',
    inputSchema: { type: 'object', properties: { reason: REASON }, required: ['reason'], additionalProperties: false },
  },
] as const satisfies readonly { name: string; description: string; inputSchema: ObjectSchema }[];

export type ToolName = (typeof toolDefinitions)[number]['name'];
export const SENSITIVE_TOOLS: readonly ToolName[] = ['request_refund', 'cancel_order', 'send_customer_reply'];
const MAX_REPLIES_PER_RUN = 3;

export interface ToolContext {
  orgId: string;
  runId: string;
  toolCallId?: string;
}

export type ToolOutcome =
  | { ok: true; result: Record<string, unknown> }
  | { ok: false; status: 'FAILED' | 'DENIED'; error: string };

class ToolDenied extends Error {}
class ToolInvalid extends Error {}

export async function isAgentPaused(orgId: string) {
  if (!config.agentEnabled) return true;
  const org = await db.organization.findUnique({ where: { id: orgId }, select: { agentPaused: true } });
  return !org || org.agentPaused;
}

export async function executeTool(ctx: ToolContext, name: string, rawArgs: unknown): Promise<ToolOutcome> {
  const started = Date.now();
  let outcome: ToolOutcome;
  const args = (rawArgs ?? {}) as Record<string, unknown>;
  try {
    const result = await runTool(ctx, name, args);
    outcome = { ok: true, result };
  } catch (error) {
    const status = error instanceof ToolDenied ? 'DENIED' : 'FAILED';
    outcome = { ok: false, status, error: errorMessage(error) };
  }
  // Record the invocation even when it was denied: unauthorized attempts are the most important to audit.
  const run = await db.agentRun.findFirst({ where: { id: ctx.runId, orgId: ctx.orgId }, select: { id: true, ticketId: true } });
  if (run) {
    const status = outcome.ok ? 'SUCCEEDED' : outcome.status;
    await db.$transaction(async (tx) => {
      await tx.toolExecution.create({
        data: {
          orgId: ctx.orgId,
          runId: ctx.runId,
          toolCallId: ctx.toolCallId ?? null,
          name: name.slice(0, 100),
          input: safeJson(args),
          output: outcome.ok ? (outcome.result as object) : Prisma.JsonNull,
          status,
          error: outcome.ok ? null : outcome.error,
          durationMs: Date.now() - started,
        },
      });
      await audit(
        {
          orgId: ctx.orgId,
          runId: ctx.runId,
          ticketId: run.ticketId,
          actorType: 'AGENT',
          action: `tool.${status.toLowerCase()}`,
          data: { tool: name.slice(0, 100), input: args, ...(outcome.ok ? { result: outcome.result } : { error: outcome.error }) },
        },
        tx,
      );
    });
  }
  return outcome;
}

async function runTool(ctx: ToolContext, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const def = toolDefinitions.find((t) => t.name === name);
  if (!def) throw new ToolDenied(`Unknown tool "${String(name).slice(0, 100)}"`);

  // Authorization: the run must exist in this organization and be actively executing.
  const run = await db.agentRun.findFirst({
    where: { id: ctx.runId, orgId: ctx.orgId },
    include: { ticket: { include: { customer: true } }, org: true },
  });
  if (!run) throw new ToolDenied('Run not found for this organization');
  if (run.status !== 'RUNNING') throw new ToolDenied(`Tools can only be used by an active run (run is ${run.status})`);
  if (await isAgentPaused(ctx.orgId)) throw new ToolDenied('Agent is paused by the emergency kill switch');

  const used = await db.toolExecution.count({ where: { runId: run.id } });
  const maxToolCalls = run.org.maxToolCallsPerRun;
  if (used >= maxToolCalls) throw new ToolDenied(`Tool call limit (${maxToolCalls}) reached for this run`);

  const parsed = validateObject<Record<string, string>>(def.inputSchema, args);
  if (!parsed.ok) throw new ToolInvalid(`Invalid arguments: ${parsed.errors.join('; ')}`);
  const input = parsed.value;
  const ticket = run.ticket;
  const customer = ticket.customer;

  const findOrder = async (orderNumber?: string) => {
    if (!customer) return null;
    // Scoped to this org AND this ticket's customer: another customer's order is simply "not found".
    return db.order.findFirst({
      where: { orgId: ctx.orgId, customerId: customer.id, ...(orderNumber ? { number: orderNumber.replace(/^#/, '').toUpperCase() } : {}) },
      orderBy: { placedAt: 'desc' },
      include: { refund: true },
    });
  };
  // Workspace policy (Settings -> Policies), not a hard-coded constant.
  const ruleOpts = ruleOptions(run.org);

  switch (def.name) {
    case 'record_intent': {
      const intent = input.intent as 'ORDER_STATUS' | 'REFUND' | 'CANCELLATION' | 'GENERAL';
      await db.supportTicket.update({ where: { id: ticket.id }, data: { intent } });
      return { recorded: true, intent };
    }
    case 'get_customer': {
      if (!customer) return { found: false, email: ticket.customerEmail };
      const orderCount = await db.order.count({ where: { orgId: ctx.orgId, customerId: customer.id } });
      return { found: true, name: customer.name, email: customer.email, orderCount };
    }
    case 'get_order': {
      const order = await findOrder(input.orderNumber);
      if (!order) return { found: false, orderNumber: input.orderNumber ?? null };
      return {
        found: true,
        number: order.number,
        status: order.status,
        totalCents: order.totalCents,
        currency: order.currency,
        items: order.items,
        placedAt: order.placedAt.toISOString(),
        shippedAt: order.shippedAt?.toISOString() ?? null,
        deliveredAt: order.deliveredAt?.toISOString() ?? null,
        refunded: Boolean(order.refund) || order.refundedCents > 0,
        refundedCents: order.refundedCents,
        refundStatus: order.refund?.status ?? null,
        source: order.source === 'SHOPIFY' ? 'shopify' : 'sample',
      };
    }
    case 'check_refund_eligibility': {
      const order = await findOrder(input.orderNumber);
      if (!order) return { found: false, eligible: false, code: 'ORDER_NOT_FOUND', reason: 'No such order for this customer.' };
      const rule = refundEligibility(order, Boolean(order.refund), ruleOpts);
      return { found: true, orderNumber: order.number, amountCents: order.totalCents, currency: order.currency, ...rule };
    }
    case 'request_refund':
    case 'cancel_order': {
      const order = await findOrder(input.orderNumber);
      if (!order) throw new ToolDenied('Order not found for this customer');
      const isRefund = def.name === 'request_refund';
      // An email address alone is not proof of identity: financial actions need a verified sender
      // (Gmail DMARC alignment) or a workspace member's verification.
      if (!FINANCIAL_IDENTITY.has(ticket.identity)) {
        throw new ToolDenied('Customer identity is not verified for financial actions (unverified sender). Ask the customer to write from the email address on their account; a teammate can verify the request.');
      }
      if (!isRefund && !run.org.allowCancellations) throw new ToolDenied('Workspace policy does not allow the agent to propose cancellations');
      if (!isRefund && order.source === 'SHOPIFY') throw new ToolDenied('Cancelling Shopify orders is not automated; a teammate must cancel the order in Shopify');
      const rule = isRefund ? refundEligibility(order, Boolean(order.refund), ruleOpts) : cancellationEligibility(order);
      if (!rule.eligible) throw new ToolDenied(`Business rules do not allow this action: ${rule.reason}`);
      const action: ApprovalAction = isRefund ? 'REFUND' : 'CANCEL_ORDER';
      const refundCents = isRefund ? order.totalCents : order.status === 'PAID' ? order.totalCents : 0;
      const mode = refundExecutionMode(run.org, order);
      if (refundCents > 0 && !mode.allowed) throw new ToolDenied(`This refund cannot be executed automatically: ${mode.reason}`);
      // The approval is bound to the exact workspace, customer, order, amount, currency, action and
      // payment execution mode. Any change invalidates it at execution time.
      const common = { action, orgId: ctx.orgId, customerId: customer!.id, orderId: order.id, orderNumber: order.number, currency: order.currency, executionMode: refundCents > 0 ? mode.mode : 'none' };
      const parameters = isRefund ? { ...common, amountCents: refundCents } : { ...common, refundCents };
      return proposeAction(ctx, run.ticketId, action, parameters, input.reason ?? '');
    }
    case 'get_store_policy': {
      // Facts only from workspace configuration; anything not configured is explicitly unknown.
      return {
        refunds: `Full refunds can be requested within ${ruleOpts.refundWindowDays} days of delivery (or of purchase if not yet delivered). Every refund needs approval by a teammate before it is issued.`,
        partialRefunds: 'Handled by a teammate; not decided by the assistant.',
        cancellations: 'Orders can be cancelled only before they ship. Cancellations need approval by a teammate.',
        notConfigured: ['return shipping and labels', 'item condition requirements', 'exchanges', 'store credit', 'shipping times and costs', 'warranty'],
        instruction:
          'State only the policies above. For anything in notConfigured, say a teammate will confirm the details; never invent terms, windows, fees or conditions.',
      };
    }
    case 'escalate_to_human': {
      await audit({ orgId: ctx.orgId, runId: run.id, ticketId: ticket.id, actorType: 'AGENT', action: 'agent.escalated', data: { reason: input.reason } });
      return { escalated: true, note: 'A teammate will take over this ticket. If you have not replied yet, you may send one short holding reply.' };
    }
    case 'send_customer_reply': {
      const message = input.message!;
      const sent = await db.emailMessage.count({ where: { runId: run.id } });
      // One reply per phase: a second message is only allowed after something new happened (an
      // approval decision or a customer follow-up). The idempotency key is bound to the phase, not
      // the wording, so the unique constraint stops a second email for the same update even across
      // retries, worker restarts or a stale worker whose lease expired.
      const { phaseStart, replied } = await replyPhase(run.id);
      const idempotencyKey = sha256(`${run.id}:reply-phase:${phaseStart}`);
      const prior = await db.emailMessage.findUnique({ where: { idempotencyKey } });
      if (prior && prior.body === message) return { status: deliveryStatus(prior.status), messageId: prior.id, duplicate: true };
      if (prior || replied) throw new ToolDenied('A reply was already sent for this update. Do not send another; finish with a one-line internal summary.');
      if (sent >= MAX_REPLIES_PER_RUN) throw new ToolDenied(`Reply limit (${MAX_REPLIES_PER_RUN}) reached for this run`);
      // Deterministic guard: the customer is never told a refund is done unless a payment provider
      // confirmed one for this customer (an OpsDesk refund that SUCCEEDED, or an order the store
      // itself reports as refunded). Prompts alone are not trusted with this.
      if (claimsRefundCompleted(message) && !(await refundConfirmedForCustomer(ctx.orgId, customer?.id ?? null))) {
        await audit({ orgId: ctx.orgId, runId: run.id, ticketId: ticket.id, actorType: 'SYSTEM', action: 'agent.false_refund_claim_blocked', data: { excerpt: message.slice(0, 300) } });
        throw new ToolDenied(
          'This reply says a refund is complete, but no refund for this customer has been confirmed by the payment provider. Do not claim a refund was processed, issued or completed. Tell the customer the request is being reviewed and a teammate will follow up, then call escalate_to_human.',
        );
      }
      // The recipient is fixed to the ticket's address; the outbox sends it (or records it as simulated).
      const { email, duplicate } = await queueReply({ ticketId: ticket.id, orgId: ctx.orgId, runId: run.id, body: message, kind: 'AGENT', idempotencyKey });
      // Lost a race with a concurrent call for the same phase: the stored reply stands, never a second one.
      if (duplicate) {
        if (email.body !== message) throw new ToolDenied('A reply was already sent for this update. Do not send another; finish with a one-line internal summary.');
        return { status: deliveryStatus(email.status), messageId: email.id, duplicate: true };
      }
      return {
        status: deliveryStatus(email.status),
        messageId: email.id,
        nextStep: input.next_step ?? 'resolved',
        note:
          email.status === 'SIMULATED'
            ? 'Recorded locally; no email was sent (simulated delivery). Now finish with a one-line internal summary.'
            : 'Queued for delivery through the connected mailbox; delivery is not confirmed yet. Now finish with a one-line internal summary.',
      };
    }
  }
}

/**
 * True when a reply asserts that a refund has already happened ("your refund has been processed",
 * "you have been refunded", "refund is complete"...). Statements about approval, processing in
 * progress or negations ("has not been processed") do not match.
 */
export function claimsRefundCompleted(message: string) {
  const t = message.toLowerCase().replace(/\s+/g, ' ');
  return (
    /\brefund(s)?\b[^.!?\n]{0,60}?\b(has|have|was|were|is|got|'s)( now| already| successfully| been)* (been )?(processed|issued|completed|sent|refunded|credited|finalized|finalised|paid|returned|executed|confirmed)\b/.test(t) ||
    /\b(we|i)( have|'ve)? (successfully |now |already )?(refunded|issued (you )?(a|the|your) (full )?refund|processed (your|the|a) (full )?refund)\b/.test(t) ||
    /\byou('ve| have)? (been|were) (fully )?refunded\b/.test(t) ||
    /\brefund (is |was )?(now )?(complete|completed|successful|done|finished)\b/.test(t)
  );
}

async function refundConfirmedForCustomer(orgId: string, customerId: string | null) {
  if (!customerId) return false;
  const confirmed = await db.order.count({
    where: { orgId, customerId, OR: [{ refund: { status: 'SUCCEEDED' } }, { status: 'REFUNDED' }, { refundedCents: { gt: 0 }, refund: null }] },
  });
  return confirmed > 0;
}

const deliveryStatus = (s: string) =>
  s === 'SIMULATED' ? 'simulated' : s === 'SENT' ? 'sent' : s === 'FAILED' ? 'failed' : s === 'UNKNOWN' ? 'uncertain' : 'queued';

/**
 * The current "reply phase" of a run: it starts at the latest event that warrants a new customer
 * reply (an approval decision or a delivered customer follow-up). `reply`/`escalated`/`nextStep`
 * describe what the agent did within this phase. Used by the reply tool and by the backend's
 * completion gate, so "has the customer been answered?" has one deterministic definition.
 */
export async function replyPhase(runId: string) {
  const [lastDecision, lastFollowUp] = await Promise.all([
    db.approvalRequest.findFirst({ where: { runId, decidedAt: { not: null } }, orderBy: { decidedAt: 'desc' }, select: { decidedAt: true } }),
    db.inboundMessage.findFirst({ where: { deliveredRunId: runId }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
  ]);
  const phaseStart = Math.max(lastDecision?.decidedAt?.getTime() ?? 0, lastFollowUp?.createdAt.getTime() ?? 0);
  const since = new Date(phaseStart);
  const [reply, replyCall, escalation] = await Promise.all([
    db.emailMessage.findFirst({ where: { runId, createdAt: { gt: since } }, orderBy: { createdAt: 'desc' }, select: { id: true, status: true } }),
    db.toolExecution.findFirst({ where: { runId, name: 'send_customer_reply', status: 'SUCCEEDED', createdAt: { gt: since } }, orderBy: { createdAt: 'desc' }, select: { input: true } }),
    db.toolExecution.findFirst({ where: { runId, name: 'escalate_to_human', status: 'SUCCEEDED', createdAt: { gt: since } }, select: { id: true } }),
  ]);
  const nextStep = (replyCall?.input as { next_step?: string } | null)?.next_step === 'waiting_for_customer' ? 'waiting_for_customer' : 'resolved';
  return { phaseStart, replied: Boolean(reply), reply, nextStep, escalated: Boolean(escalation) };
}

async function proposeAction(
  ctx: ToolContext,
  ticketId: string,
  action: ApprovalAction,
  parameters: Record<string, unknown>,
  reason: string,
) {
  const parametersDigest = digestOf(parameters);
  const orderId = parameters.orderId as string;
  // Only one open proposal per order across all runs of the organization.
  const open = await db.approvalRequest.findFirst({
    where: { orgId: ctx.orgId, status: { in: ['PENDING', 'APPROVED'] }, parameters: { path: ['orderId'], equals: orderId } },
  });
  if (open && open.runId !== ctx.runId) throw new ToolDenied('Another request for this order is already awaiting a decision');
  try {
    const approval = await db.$transaction(async (tx) => {
      const created = await tx.approvalRequest.create({
        data: { orgId: ctx.orgId, runId: ctx.runId, action, parameters: parameters as object, parametersDigest, agentReason: reason || null },
      });
      await audit(
        { orgId: ctx.orgId, runId: ctx.runId, ticketId, actorType: 'AGENT', action: 'approval.requested', data: { approvalId: created.id, action, parameters, parametersDigest } },
        tx,
      );
      return created;
    });
    return { status: 'pending_approval', approvalId: approval.id, action, parameters };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      // Same run proposed exactly the same action again: idempotent, return the existing request.
      const existing = await db.approvalRequest.findFirstOrThrow({ where: { runId: ctx.runId, parametersDigest } });
      return { status: existing.status === 'PENDING' ? 'pending_approval' : existing.status.toLowerCase(), approvalId: existing.id, action, parameters, duplicate: true };
    }
    throw error;
  }
}

function safeJson(value: unknown): object {
  try {
    const text = JSON.stringify(value ?? {});
    return text.length > 10_000 ? { truncated: text.slice(0, 10_000) } : (JSON.parse(text) as object);
  } catch {
    return { unserializable: true };
  }
}
