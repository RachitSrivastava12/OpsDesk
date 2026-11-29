// Executes human-approved sensitive actions. Called by the worker, never by the LLM.
//
// Guarantees:
// - Only APPROVED requests execute, and only with the exact parameters that were approved (the
//   stored parameters must still hash to the digest the human approved, and still match the
//   workspace, customer, order, amount, currency and execution mode).
// - Business rules and the provider-side refundable balance are re-checked immediately before
//   execution, because state may have changed.
// - Refund state is persisted BEFORE any provider request (PENDING -> SUBMITTING), with one refund
//   row per order (unique constraint) and a stable idempotency key. Ambiguous outcomes (timeouts,
//   network errors, crashes mid-request) become UNKNOWN and are reconciled with the provider before
//   anything is retried, so retries, concurrent executors and worker restarts never double-refund.
// - Customers are never told a refund succeeded until the provider confirmed it.

import { audit, digestOf } from './audit.ts';
import { config } from './config.ts';
import { db, Prisma, type ApprovalRequest, type Order, type Organization, type Refund } from './db.ts';
import { enqueueJob } from './jobs.ts';
import { ProviderError } from './integrations/http.ts';
import { shopifyPayments, type PaymentProvider, type RefundRequest, type RefundResult } from './integrations/payments.ts';
import { errorMessage, log } from './log.ts';
import { cancellationEligibility, refundEligibility } from './rules.ts';
import { paymentProviderForOrder, paymentProviderForOrg, refundExecutionMode, ruleOptions } from './workspace.ts';

export interface ActionResult {
  /** executed = provider confirmed; pending = accepted, awaiting confirmation; unknown = outcome being reconciled. */
  status: 'executed' | 'pending' | 'unknown' | 'failed' | 'rejected';
  detail: Record<string, unknown>;
}

interface Params {
  action: 'REFUND' | 'CANCEL_ORDER';
  orgId?: string;
  customerId?: string;
  orderId: string;
  orderNumber: string;
  amountCents?: number;
  refundCents?: number;
  currency: string;
  executionMode?: string;
}

type ApprovalWithRun = ApprovalRequest & { run: { ticketId: string } };
const MAX_DISPATCH_ATTEMPTS = 5;

/** Refunds still awaiting a provider outcome (reconciled in the background). */
export const UNSETTLED_REFUND = ['PENDING', 'SUBMITTING', 'PROCESSING', 'UNKNOWN'] as const;

export async function executeApproval(orgId: string, approvalId: string): Promise<ActionResult> {
  const approval = await db.approvalRequest.findFirst({ where: { id: approvalId, orgId }, include: { run: true, refund: true } });
  if (!approval) throw new Error('Approval not found');
  if (approval.status === 'EXECUTED') return { status: 'executed', detail: (approval.result ?? {}) as Record<string, unknown> };
  if (approval.status === 'FAILED') return { status: 'failed', detail: { error: approval.error } };
  if (approval.status === 'REJECTED') return { status: 'rejected', detail: { note: approval.decisionNote } };
  if (approval.status !== 'APPROVED') throw new Error(`Approval is ${approval.status}, not APPROVED`);
  if (!config.agentEnabled) throw new Error('Agent disabled globally');
  const org = await db.organization.findUniqueOrThrow({ where: { id: orgId } });
  // Emergency stop is enforced immediately before any sensitive operation.
  if (org.agentPaused) throw new Error('Agent is paused by the emergency kill switch');

  // Tamper check: the stored parameters must still be exactly what the human approved.
  if (digestOf(approval.parameters) !== approval.parametersDigest) {
    return fail(approval, 'Approval parameters were modified after approval; refusing to execute', 'approval.tamper_detected');
  }
  const params = approval.parameters as unknown as Params;
  if (params.action !== approval.action) return fail(approval, 'Approval action does not match parameters', 'approval.tamper_detected');
  if (params.orgId !== undefined && params.orgId !== orgId) return fail(approval, 'Approval belongs to a different workspace', 'approval.tamper_detected');

  const order = await db.order.findFirst({ where: { id: params.orderId, orgId }, include: { refund: true } });
  if (!order || order.number !== params.orderNumber) return fail(approval, 'Order no longer matches the approved parameters');
  if (params.customerId !== undefined && order.customerId !== params.customerId) return fail(approval, 'Order customer changed since approval');
  if (order.currency !== params.currency) return fail(approval, 'Order currency changed since approval');

  const refundCents = approval.action === 'REFUND' ? params.amountCents ?? 0 : params.refundCents ?? 0;
  if (refundCents > 0 && refundCents !== order.totalCents) return fail(approval, 'Order amount changed since approval');

  const ownRefund = order.refund?.approvalId === approval.id ? order.refund : null;
  if (!ownRefund) {
    // Re-check the deterministic rules (skipped only when resuming our own in-flight refund).
    const ruleOpts = ruleOptions(org);
    const rule = approval.action === 'REFUND' ? refundEligibility(order, Boolean(order.refund), ruleOpts) : cancellationEligibility(order);
    if (!rule.eligible) return fail(approval, `Business rules no longer allow this action: ${rule.reason}`);
    if (approval.action === 'CANCEL_ORDER' && order.source === 'SHOPIFY') return fail(approval, 'Cancelling Shopify orders is not automated; cancel it in Shopify');
    if (approval.action === 'CANCEL_ORDER' && refundCents > 0 && order.status !== 'PAID') return fail(approval, 'Order payment state changed since approval');
    if (refundCents > 0) {
      const mode = refundExecutionMode(org, order);
      if (params.executionMode !== undefined && params.executionMode !== mode.mode) return fail(approval, `Payment mode changed since approval (${params.executionMode} → ${mode.mode})`);
    }
  }

  let refundInfo: Record<string, unknown> | undefined;
  if (refundCents > 0) {
    let provider: PaymentProvider;
    try {
      provider = ownRefund ? await providerForExisting(org, order, ownRefund) : await paymentProviderForOrder(org, order);
    } catch (error) {
      return fail(approval, errorMessage(error));
    }
    const outcome = await ensureRefund(approval, order, refundCents, params.currency, provider);
    if (outcome.kind === 'failed') return fail(approval, outcome.error);
    refundInfo = outcome.info;
    if (outcome.kind !== 'succeeded') {
      await audit({
        orgId,
        runId: approval.runId,
        ticketId: approval.run.ticketId,
        actorType: 'SYSTEM',
        action: outcome.kind === 'pending' ? 'refund.pending' : 'refund.outcome_unknown',
        data: { approvalId: approval.id, ...outcome.info },
      });
      await enqueueJob({ kind: 'refund-reconcile', refundId: String(outcome.info.refundId) }, { delayMs: 30_000 });
      return { status: outcome.kind, detail: { action: approval.action, orderNumber: order.number, refund: outcome.info } };
    }
  }
  const detail = await finalize(approval, order, refundInfo);
  return { status: 'executed', detail };
}

/** Moves APPROVED -> EXECUTED and updates the order. Idempotent (conditional update). */
async function finalize(approval: ApprovalWithRun, order: Order, refundInfo?: Record<string, unknown>) {
  const detail = {
    action: approval.action,
    orderNumber: order.number,
    ...(refundInfo ? { refund: refundInfo } : {}),
    orderStatus: approval.action === 'CANCEL_ORDER' ? 'CANCELLED' : 'REFUNDED',
  };
  await db.$transaction(async (tx) => {
    const moved = await tx.approvalRequest.updateMany({ where: { id: approval.id, status: 'APPROVED' }, data: { status: 'EXECUTED', executedAt: new Date(), result: detail as object } });
    if (moved.count === 0) return;
    await tx.order.update({
      where: { id: order.id },
      data:
        approval.action === 'CANCEL_ORDER'
          ? { status: 'CANCELLED', cancelledAt: new Date() }
          : { status: 'REFUNDED', refundedCents: order.totalCents, ...(order.source === 'SHOPIFY' ? { financialStatus: 'REFUNDED' } : {}) },
    });
    await audit(
      { orgId: approval.orgId, runId: approval.runId, ticketId: approval.run.ticketId, actorType: 'SYSTEM', action: approval.action === 'REFUND' ? 'refund.executed' : 'order.cancelled', data: { approvalId: approval.id, ...detail } },
      tx,
    );
  });
  return detail;
}

/** Provider for a refund that already exists: reconciliation never depends on toggles changed after dispatch. */
async function providerForExisting(org: Organization, order: Order, refund: Refund): Promise<PaymentProvider> {
  const { paymentProviderOverride } = await import('./integrations/payments.ts');
  const override = paymentProviderOverride();
  if (override) return override;
  if (refund.provider === 'shopify') {
    const store = await db.shopifyStore.findUnique({ where: { orgId: org.id } });
    if (!store) throw new Error('The Shopify store is no longer connected; the refund must be checked in Shopify');
    return shopifyPayments(store.id, refund.executionMode === 'shopify_live' ? 'shopify_live' : 'shopify_test');
  }
  if (refund.provider === 'stripe') return paymentProviderForOrg({ id: org.id, paymentProvider: 'STRIPE' });
  return paymentProviderForOrder(org, order);
}

const info = (row: Refund) => ({
  refundId: row.id,
  status: row.status,
  providerRefundId: row.providerRefundId,
  amountCents: row.amountCents,
  currency: row.currency,
  provider: row.provider,
  executionMode: row.executionMode,
});

type Outcome = { kind: 'succeeded' | 'pending' | 'unknown'; info: Record<string, unknown> } | { kind: 'failed'; error: string };

async function record(row: Refund, result: RefundResult): Promise<Outcome> {
  const status = result.status === 'succeeded' ? 'SUCCEEDED' : result.status === 'pending' ? 'PROCESSING' : 'FAILED';
  const updated = await db.refund.update({
    where: { id: row.id },
    data: {
      status,
      providerRefundId: result.providerRefundId,
      providerStatus: result.providerStatus?.slice(0, 100) ?? null,
      providerResponse: (result.response ?? {}) as object,
      error: result.status === 'failed' ? result.error ?? `Provider reported the refund as ${result.providerStatus ?? 'failed'}` : null,
      reconciledAt: new Date(),
    },
  });
  if (status === 'FAILED') return { kind: 'failed', error: `Payment provider refund failed: ${updated.error}` };
  return { kind: status === 'SUCCEEDED' ? 'succeeded' : 'pending', info: info(updated) };
}

/** Waits briefly for a refund another executor is dispatching to reach an outcome. */
async function waitForSettle(refundId: string, timeoutMs = 8_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const row = await db.refund.findUniqueOrThrow({ where: { id: refundId } });
    if (row.status !== 'SUBMITTING' && row.status !== 'PENDING') return row;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

/**
 * `allowDispatch: false` (emergency stop / AGENT_ENABLED=false during background reconciliation)
 * still asks the provider what happened to an earlier request, but never sends a new one.
 */
async function ensureRefund(approval: ApprovalWithRun, order: Order & { refund: Refund | null }, amountCents: number, currency: string, provider: PaymentProvider, depth = 0, allowDispatch = true): Promise<Outcome> {
  const duplicate = { kind: 'failed' as const, error: 'A refund already exists for this order (duplicate refund prevented)' };
  let row = order.refund;
  if (row && row.approvalId !== approval.id) return duplicate;
  if (!row) {
    try {
      row = await db.refund.create({
        data: { orgId: approval.orgId, orderId: order.id, approvalId: approval.id, amountCents, currency, provider: provider.name, executionMode: provider.mode, idempotencyKey: `opsdesk_refund_${approval.id}` },
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
      // Lost a race. Continue only if the winner is executing this same approval.
      const winner = await db.refund.findUnique({ where: { orderId: order.id } });
      if (!winner || winner.approvalId !== approval.id) return duplicate;
      row = winner;
    }
  }
  row = await db.refund.findUniqueOrThrow({ where: { id: row.id } });
  const request: RefundRequest = {
    refundId: row.id,
    amountCents: row.amountCents,
    currency: row.currency,
    paymentIntentId: order.paymentIntentId,
    idempotencyKey: row.idempotencyKey,
    externalOrderId: order.externalId,
  };

  switch (row.status) {
    case 'SUCCEEDED':
      return { kind: 'succeeded', info: info(row) };
    case 'FAILED':
      return { kind: 'failed', error: `Payment provider refund failed: ${row.error ?? 'unknown error'}` };
    case 'PROCESSING':
    case 'UNKNOWN':
    case 'SUBMITTING': {
      // Never resend blindly: ask the provider what happened to the earlier request first.
      if (row.status === 'SUBMITTING' && Date.now() - (row.lastAttemptAt?.getTime() ?? 0) < 60_000) {
        // Another executor is mid-request: wait for its outcome rather than dispatching again.
        const settled = depth < 2 ? await waitForSettle(row.id) : null;
        return settled ? ensureRefund(approval, { ...order, refund: settled }, amountCents, currency, provider, depth + 1, allowDispatch) : { kind: 'unknown', info: info(row) };
      }
      const found = await lookup(provider, request);
      if (found === 'ambiguous') {
        await db.refund.update({ where: { id: row.id }, data: { status: 'UNKNOWN' } });
        return { kind: 'unknown', info: info({ ...row, status: 'UNKNOWN' }) };
      }
      if (found) return record(row, found);
      if (row.status === 'PROCESSING') return { kind: 'pending', info: info(row) };
      // Provider has no record of it: the earlier request never landed. Safe to dispatch (same key).
      break;
    }
    case 'PENDING':
      break;
  }

  if (!allowDispatch) return { kind: 'unknown', info: info(row) };
  if (row.attempts >= MAX_DISPATCH_ATTEMPTS) return { kind: 'failed', error: `Refund could not be submitted after ${row.attempts} attempts` };
  if (provider.preflight && row.status === 'PENDING') {
    try {
      await provider.preflight(request);
    } catch (error) {
      if (error instanceof ProviderError && (error.opts.retryable || error.opts.ambiguous)) throw error; // nothing dispatched; let the run retry
      await db.refund.update({ where: { id: row.id }, data: { status: 'FAILED', error: errorMessage(error) } });
      return { kind: 'failed', error: `Refund preflight failed: ${errorMessage(error)}` };
    }
  }
  // Claim the dispatch: persisted BEFORE the external request, and only one executor wins.
  const claimed = await db.refund.updateMany({
    where: { id: row.id, status: { in: ['PENDING', 'UNKNOWN', 'SUBMITTING'] }, attempts: row.attempts },
    data: { status: 'SUBMITTING', attempts: { increment: 1 }, lastAttemptAt: new Date() },
  });
  if (claimed.count === 0) {
    const settled = depth < 2 ? await waitForSettle(row.id) : null;
    return settled ? ensureRefund(approval, { ...order, refund: settled }, amountCents, currency, provider, depth + 1, allowDispatch) : { kind: 'unknown', info: info(row) };
  }
  try {
    return await record(row, await provider.refund(request));
  } catch (error) {
    const message = errorMessage(error);
    if (error instanceof ProviderError && error.opts.ambiguous) {
      await db.refund.update({ where: { id: row.id }, data: { status: 'UNKNOWN', error: message } });
      log.warn('Refund outcome unknown; will reconcile', { refundId: row.id, error: message });
      return { kind: 'unknown', info: info({ ...row, status: 'UNKNOWN' }) };
    }
    if (error instanceof ProviderError && error.opts.retryable) {
      // Rejected before processing (e.g. rate limited): back to PENDING, the run retries with backoff.
      await db.refund.update({ where: { id: row.id }, data: { status: 'PENDING', error: message } });
      throw error;
    }
    await db.refund.update({ where: { id: row.id }, data: { status: 'FAILED', error: message } });
    return { kind: 'failed', error: `Payment provider refund failed: ${message}` };
  }
}

async function lookup(provider: PaymentProvider, request: RefundRequest): Promise<RefundResult | null | 'ambiguous'> {
  if (!provider.lookup) return 'ambiguous';
  try {
    return await provider.lookup(request);
  } catch (error) {
    log.warn('Refund lookup failed', { refundId: request.refundId, error: errorMessage(error) });
    return 'ambiguous';
  }
}

/**
 * Background reconciliation of a refund that is PROCESSING / UNKNOWN / stuck SUBMITTING. Updates the
 * refund, approval, order and ticket once the provider gives a definitive answer, and queues a
 * confirmation to the customer only after the provider confirmed success.
 */
export async function reconcileRefund(refundId: string): Promise<'succeeded' | 'failed' | 'pending' | 'unknown' | 'noop'> {
  const refund = await db.refund.findUnique({ where: { id: refundId }, include: { approval: { include: { run: true } }, order: { include: { refund: true } } } });
  if (!refund || !(UNSETTLED_REFUND as readonly string[]).includes(refund.status)) return 'noop';
  const org = await db.organization.findUniqueOrThrow({ where: { id: refund.orgId } });
  const approval = refund.approval;
  let provider: PaymentProvider;
  try {
    provider = await providerForExisting(org, refund.order, refund);
  } catch (error) {
    await db.refund.update({ where: { id: refund.id }, data: { error: errorMessage(error), reconciledAt: new Date() } });
    return 'unknown';
  }
  // The emergency stop and the global kill switch also hold back re-dispatch from reconciliation.
  const allowDispatch = config.agentEnabled && !org.agentPaused;
  const outcome = await ensureRefund(approval, refund.order, refund.amountCents, refund.currency, provider, 0, allowDispatch).catch((error: unknown) => {
    log.warn('Refund reconciliation attempt failed', { refundId, error: errorMessage(error) });
    return { kind: 'unknown' as const, info: {} };
  });
  const ticketId = approval.run.ticketId;
  if (outcome.kind === 'succeeded') {
    if (approval.status === 'APPROVED') {
      await finalize(approval, refund.order, outcome.info);
      await db.supportTicket.updateMany({ where: { id: ticketId, status: { in: ['IN_PROGRESS', 'NEEDS_ATTENTION', 'OPEN'] } }, data: { status: 'RESOLVED' } });
      const { queueSystemReply } = await import('./outbox.ts');
      await queueSystemReply(ticketId, `Good news: your refund for order ${refund.order.number} has been confirmed by our payment provider. Depending on your bank it can take a few business days to appear.`, `refund-confirmed:${refund.id}`);
    }
    return 'succeeded';
  }
  if (outcome.kind === 'failed') {
    if (approval.status === 'APPROVED') await fail(approval, outcome.error);
    await db.supportTicket.update({ where: { id: ticketId }, data: { status: 'NEEDS_ATTENTION' } });
    return 'failed';
  }
  await enqueueJob({ kind: 'refund-reconcile', refundId }, { delayMs: Math.min(30_000 * 2 ** Math.min(refund.attempts, 5), 15 * 60_000) });
  return outcome.kind;
}

async function fail(approval: ApprovalWithRun, error: string, action = 'approval.execution_failed'): Promise<ActionResult> {
  await db.$transaction(async (tx) => {
    await tx.approvalRequest.updateMany({ where: { id: approval.id, status: 'APPROVED' }, data: { status: 'FAILED', error } });
    await audit({ orgId: approval.orgId, runId: approval.runId, ticketId: approval.run.ticketId, actorType: 'SYSTEM', action, data: { approvalId: approval.id, error } }, tx);
  });
  return { status: 'failed', detail: { error } };
}

// ---- Recovery of failed refunds ------------------------------------------------------------------

/** Human-requested retries per refund after definitive failures. */
export const MAX_REFUND_RECOVERIES = 3;

/** A retry request that was refused; nothing was changed. `status` is the HTTP status to report. */
export class RecoveryRefused extends Error {
  readonly status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.status = status;
  }
}

export type RecoveryOutcome =
  /** The provider already holds a successful refund: recorded, nothing re-sent. */
  | { status: 'already_refunded'; refund: Record<string, unknown> }
  /** The provider holds our refund, not yet settled: reconciliation continues, nothing re-sent. */
  | { status: 'provider_pending'; refund: Record<string, unknown> }
  /** The provider has no record of it: a new attempt is queued with the same approved parameters. */
  | { status: 'retry_queued'; refund: Record<string, unknown> };

/**
 * Safe retry of a FAILED refund approval, requested by an administrator who re-confirms the exact
 * approved parameters (their digest). Order of operations:
 *  1. Tamper and binding checks (digest, workspace, order, customer, amount, currency, payment mode).
 *  2. Reconcile with the provider using a strictly read-only lookup: if our refund exists there, its
 *     real state is recorded (success is finalized and confirmed to the customer) and nothing is
 *     sent again. If the provider cannot be checked, the retry is refused.
 *  3. Provider-side preflight (read-only): e.g. a Shopify order refunded by anyone in the meantime,
 *     or a changed refundable balance, refuses the retry.
 *  4. Business rules are re-checked against current facts.
 *  5. Only then: the approval returns to APPROVED and the refund row to PENDING with a fresh
 *     idempotency key (the old key may be bound to the failed request at the provider), in one
 *     conditional transaction, and the background reconciler dispatches it with the normal
 *     claim-before-dispatch protocol. The unique refund-per-order row still prevents a second refund.
 * Every step is audited, including the previous error and key.
 */
export async function retryFailedRefund(orgId: string, approvalId: string, actor: { userId: string; parametersDigest: string; note?: string }): Promise<RecoveryOutcome> {
  const approval = await db.approvalRequest.findFirst({ where: { id: approvalId, orgId }, include: { run: true, refund: true } });
  if (!approval) throw new RecoveryRefused('Not found', 404);
  if (approval.status !== 'FAILED') throw new RecoveryRefused(`Only failed approvals can be retried (this one is ${approval.status.toLowerCase()})`);
  if (actor.parametersDigest !== approval.parametersDigest) throw new RecoveryRefused('Approval parameters do not match what was reviewed');
  if (digestOf(approval.parameters) !== approval.parametersDigest) {
    await audit({ orgId, runId: approval.runId, ticketId: approval.run.ticketId, actorType: 'SYSTEM', action: 'approval.tamper_detected', data: { approvalId } });
    throw new RecoveryRefused('Stored approval parameters have been modified; refusing to retry');
  }
  const params = approval.parameters as unknown as Params;
  if (params.action !== approval.action || (params.orgId !== undefined && params.orgId !== orgId)) throw new RecoveryRefused('Approval parameters do not match this request');
  const refundCents = approval.action === 'REFUND' ? params.amountCents ?? 0 : params.refundCents ?? 0;
  if (refundCents <= 0) throw new RecoveryRefused('Only refunds can be retried; ask the agent to create a new request');
  if (!config.agentEnabled) throw new RecoveryRefused('Agent disabled globally');
  const org = await db.organization.findUniqueOrThrow({ where: { id: orgId } });
  if (org.agentPaused) throw new RecoveryRefused('Agent is paused by the emergency kill switch');

  const order = await db.order.findFirst({ where: { id: params.orderId, orgId }, include: { refund: true } });
  if (!order || order.number !== params.orderNumber) throw new RecoveryRefused('Order no longer matches the approved parameters');
  if (params.customerId !== undefined && order.customerId !== params.customerId) throw new RecoveryRefused('Order customer changed since approval');
  if (order.currency !== params.currency || refundCents !== order.totalCents) throw new RecoveryRefused('Order amount or currency changed since approval');
  if (order.refund && order.refund.approvalId !== approval.id) throw new RecoveryRefused('Another refund already exists for this order (duplicate refund prevented)');
  const row = approval.refund;
  if (row && row.status !== 'FAILED') throw new RecoveryRefused(`The refund is ${row.status.toLowerCase()}; it is reconciled automatically`);
  if (row && row.recoveries >= MAX_REFUND_RECOVERIES) throw new RecoveryRefused(`This refund was already retried ${row.recoveries} times; issue or investigate it in the payment provider`);
  const mode = row ? { mode: row.executionMode ?? '', allowed: true, reason: '' } : refundExecutionMode(org, order);
  if (params.executionMode !== undefined && params.executionMode !== mode.mode) throw new RecoveryRefused(`Payment mode changed since approval (${params.executionMode} → ${mode.mode})`);
  if (!row && !mode.allowed) throw new RecoveryRefused(`Cannot execute: ${mode.reason}`);

  let provider: PaymentProvider;
  try {
    provider = row ? await providerForExisting(org, order, row) : await paymentProviderForOrder(org, order);
  } catch (error) {
    throw new RecoveryRefused(errorMessage(error));
  }
  const base = { orgId, runId: approval.runId, ticketId: approval.run.ticketId };
  const request: RefundRequest = {
    refundId: row?.id,
    amountCents: refundCents,
    currency: params.currency,
    paymentIntentId: order.paymentIntentId,
    idempotencyKey: row?.idempotencyKey ?? `opsdesk_refund_${approval.id}`,
    externalOrderId: order.externalId,
  };

  // 2. What does the provider actually hold for this refund?
  if (row) {
    if (!provider.inspect) throw new RecoveryRefused('This payment provider cannot be checked automatically; verify the refund in the provider before retrying');
    let found: RefundResult | null;
    try {
      found = await provider.inspect(request);
    } catch (error) {
      throw new RecoveryRefused(`Could not verify the refund with the payment provider, so it was not retried: ${errorMessage(error)}`, 503);
    }
    if (found?.status === 'failed') throw new RecoveryRefused(`The payment provider recorded this refund as failed (${found.providerRefundId}); resolve it in the provider`);
    if (found) {
      const moved = await db.$transaction(async (tx) => {
        const a = await tx.approvalRequest.updateMany({ where: { id: approval.id, status: 'FAILED' }, data: { status: 'APPROVED', error: null } });
        if (a.count === 0) return false;
        await audit({ ...base, actorType: 'USER', actorId: actor.userId, action: 'refund.recovery_reconciled', data: { approvalId, refundId: row.id, previousError: row.error, providerRefundId: found.providerRefundId, providerStatus: found.providerStatus ?? null, note: actor.note ?? null } }, tx);
        return true;
      });
      if (!moved) throw new RecoveryRefused('The approval changed concurrently');
      const outcome = await record({ ...row, status: 'UNKNOWN' }, found);
      const fresh = await db.refund.findUniqueOrThrow({ where: { id: row.id } });
      if (outcome.kind === 'succeeded') {
        await finalize({ ...approval, status: 'APPROVED' }, order, outcome.info);
        await db.supportTicket.updateMany({ where: { id: approval.run.ticketId, status: { in: ['IN_PROGRESS', 'NEEDS_ATTENTION', 'OPEN', 'RESOLVED', 'WAITING_CUSTOMER'] } }, data: { status: 'RESOLVED' } });
        const { queueSystemReply } = await import('./outbox.ts');
        await queueSystemReply(approval.run.ticketId, `Good news: your refund for order ${order.number} has been confirmed by our payment provider. Depending on your bank it can take a few business days to appear.`, `refund-confirmed:${row.id}`);
        return { status: 'already_refunded', refund: info(fresh) };
      }
      await db.supportTicket.update({ where: { id: approval.run.ticketId }, data: { status: 'IN_PROGRESS' } });
      await enqueueJob({ kind: 'refund-reconcile', refundId: row.id }, { delayMs: 30_000 });
      return { status: 'provider_pending', refund: info(fresh) };
    }
  }

  // 3. Provider-side state still allows exactly the approved refund (read-only checks).
  if (provider.preflight) {
    try {
      await provider.preflight(request);
    } catch (error) {
      throw new RecoveryRefused(`The payment provider state does not allow a retry: ${errorMessage(error)}`, error instanceof ProviderError && (error.opts.retryable || error.opts.ambiguous) ? 503 : 409);
    }
  }
  // 4. Business rules against current facts (the failed row itself is not a refund).
  const rule = refundEligibility(order, false, ruleOptions(org));
  if (!rule.eligible) throw new RecoveryRefused(`Business rules no longer allow this refund: ${rule.reason}`);

  // 5. Re-arm atomically; the reconciler dispatches with claim-before-dispatch.
  const refund = await db.$transaction(async (tx) => {
    const a = await tx.approvalRequest.updateMany({ where: { id: approval.id, status: 'FAILED' }, data: { status: 'APPROVED', error: null } });
    if (a.count === 0) throw new RecoveryRefused('The approval changed concurrently');
    let updated: Refund;
    if (row) {
      const recoveries = row.recoveries + 1;
      const r = await tx.refund.updateMany({
        where: { id: row.id, status: 'FAILED', recoveries: row.recoveries },
        data: { status: 'PENDING', attempts: 0, recoveries, error: null, providerStatus: null, providerRefundId: null, idempotencyKey: `opsdesk_refund_${approval.id}_retry${recoveries}`, lastAttemptAt: null },
      });
      if (r.count === 0) throw new RecoveryRefused('The refund changed concurrently');
      updated = await tx.refund.findUniqueOrThrow({ where: { id: row.id } });
    } else {
      updated = await tx.refund.create({
        data: { orgId, orderId: order.id, approvalId: approval.id, amountCents: refundCents, currency: params.currency, provider: provider.name, executionMode: provider.mode, idempotencyKey: request.idempotencyKey, recoveries: 1 },
      });
    }
    await tx.supportTicket.update({ where: { id: approval.run.ticketId }, data: { status: 'IN_PROGRESS' } });
    await audit(
      {
        ...base,
        actorType: 'USER',
        actorId: actor.userId,
        action: 'refund.retry_requested',
        data: { approvalId, refundId: updated.id, previousError: row?.error ?? approval.error, previousIdempotencyKey: row?.idempotencyKey ?? null, idempotencyKey: updated.idempotencyKey, recoveries: updated.recoveries, providerRecord: 'none', parametersDigest: approval.parametersDigest, note: actor.note ?? null },
      },
      tx,
    );
    return updated;
  }).catch((error: unknown) => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new RecoveryRefused('A refund already exists for this order (duplicate refund prevented)');
    throw error;
  });
  await enqueueJob({ kind: 'refund-reconcile', refundId: refund.id });
  return { status: 'retry_queued', refund: info(refund) };
}
