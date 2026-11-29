// The agent run processor: a durable, multi-step tool-calling loop.
//
// - A run is claimed with a lease (fencing token) so two workers never process it at once,
//   and a crashed worker's run can be reclaimed once the lease expires.
// - The conversation is persisted after every step, so a run can pause for human approval
//   (or crash) and resume exactly where it left off.
// - All tool calls go through the MCP client -> MCP server -> execution boundary (tools.ts).
// - Limits: max LLM steps (persisted across resumes), wall-clock timeout per attempt,
//   max tool calls per run (enforced at the boundary).

import { randomUUID } from 'node:crypto';
import { executeApproval, UNSETTLED_REFUND } from './actions.ts';
import { config } from './config.ts';
import { assertAiQuota, QuotaExceededError, recordAiUsage, recordRunStarted } from './usage.ts';
import { AiRateLimitError, customerMessage, followUpMessage, SYSTEM_PROMPT, type AiProvider, type AssistantMessage, type ChatMessage, type ChatTool } from './ai.ts';
import { audit } from './audit.ts';
import { db } from './db.ts';
import { errorMessage, log } from './log.ts';
import { connectMcp, type McpConnection } from './mcp.ts';
import { isAgentPaused, replyPhase } from './tools.ts';
import { aiProviderForOrg, ConfigurationError } from './workspace.ts';

export type RunOutcome = 'completed' | 'waiting_approval' | 'paused' | 'failed' | 'skipped' | 'deferred' | 'rate_limited';

/** Providers that spend the server's (or a workspace's) real AI budget. */
const isRealProvider = (p: AiProvider) => p.name === 'openai' || p.name === 'openrouter';

/** Errors that must not be retried (e.g. step limit exceeded). */
export class TerminalError extends Error {}
const LONG_RATE_LIMIT_MS = 15 * 60_000;
const RATE_LIMIT_BACKOFF_CAP_MS = 10 * 60_000;

/**
 * Delay before a rate-limited run is tried again: the provider's Retry-After (plus a little jitter so
 * runs of one workspace do not stampede), or exponential backoff from the configured base.
 */
export function rateLimitDelayMs(retryAfterMs: number | null, retry: number, random = Math.random) {
  if (retryAfterMs !== null) return Math.max(1_000, Math.round(retryAfterMs * (1 + random() * 0.1)));
  const exp = Math.min(RATE_LIMIT_BACKOFF_CAP_MS, config.ai.rateLimitBaseDelayMs * 2 ** retry);
  return Math.round(exp * (0.75 + random() * 0.25));
}
class LeaseLost extends Error {}
class TimeoutError extends Error {}

export interface ProcessOptions {
  provider?: AiProvider;
  /** True on the last allowed attempt: failures become terminal instead of being retried. */
  finalAttempt?: boolean;
  timeoutMs?: number;
}

export async function processRun(runId: string, opts: ProcessOptions = {}): Promise<RunOutcome> {
  const existing = await db.agentRun.findUnique({ where: { id: runId }, select: { orgId: true, status: true, ticketId: true, org: true } });
  if (!existing) return 'skipped';
  if (await isAgentPaused(existing.orgId)) return 'paused';
  const org = existing.org;

  let provider: AiProvider;
  try {
    provider = opts.provider ?? (await aiProviderForOrg(org));
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error;
    // Not retryable: mark the run failed with a clear, actionable message.
    return failUnclaimed(runId, existing.orgId, existing.ticketId, error.message);
  }
  const timeoutMs = opts.timeoutMs ?? org.agentTimeoutMs;
  const leaseToken = randomUUID();
  const now = new Date();
  // Fair scheduling: at most N concurrently RUNNING runs per workspace. The advisory lock makes the
  // count-then-claim atomic across workers; a run over the limit is deferred (re-queued with a delay).
  const claimedCount = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`org-runs:${existing.orgId}`}, 0))`;
    const running = await tx.agentRun.count({ where: { orgId: existing.orgId, status: 'RUNNING', leaseExpiresAt: { gt: now }, id: { not: runId } } });
    if (running >= config.quotas.maxConcurrentRunsPerOrg) return -1;
    const res = await tx.agentRun.updateMany({
      where: { id: runId, OR: [{ status: 'QUEUED' }, { status: 'RUNNING', leaseExpiresAt: { lt: now } }] },
      data: {
        status: 'RUNNING',
        leaseToken,
        leaseExpiresAt: new Date(now.getTime() + timeoutMs + 30_000),
        attempts: { increment: 1 },
        aiProvider: provider.name,
        model: provider.model,
        lastError: null,
      },
    });
    return res.count;
  });
  if (claimedCount === -1) return 'deferred';
  if (claimedCount === 0) return 'skipped'; // completed, waiting, failed, or owned by another live worker

  const run = await db.agentRun.findUniqueOrThrow({ where: { id: runId }, include: { ticket: true } });
  const base = { orgId: run.orgId, runId: run.id, ticketId: run.ticketId };
  if (!run.startedAt && isRealProvider(provider)) await recordRunStarted(run.orgId).catch(() => undefined);
  await db.$transaction(async (tx) => {
    await tx.agentRun.update({ where: { id: run.id }, data: { startedAt: run.startedAt ?? now } });
    await tx.supportTicket.update({ where: { id: run.ticketId }, data: { status: 'IN_PROGRESS' } });
    await audit({ ...base, actorType: 'SYSTEM', action: 'run.started', data: { attempt: run.attempts, provider: provider.name, model: provider.model } }, tx);
  });

  /** Fenced write: only succeeds while we still hold the lease. */
  const save = async (data: Parameters<typeof db.agentRun.updateMany>[0]['data']) => {
    const res = await db.agentRun.updateMany({ where: { id: run.id, leaseToken, status: 'RUNNING' }, data });
    if (res.count === 0) throw new LeaseLost('Run lease lost');
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new TimeoutError(`Agent execution timeout (${timeoutMs} ms)`)), timeoutMs);
  let mcp: McpConnection | undefined;
  let steps = run.steps;
  try {
    mcp = await connectMcp({ orgId: run.orgId, runId: run.id });
    const tools: ChatTool[] = (await mcp.listTools()).map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description ?? '', parameters: t.inputSchema as Record<string, unknown> },
    }));

    let messages = run.messages as unknown as ChatMessage[];
    if (!Array.isArray(messages) || messages.length === 0) {
      messages = [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: customerMessage(run.ticket.subject, run.ticket.body) },
      ];
      // A new run on an existing conversation (e.g. a follow-up after resolution) gets the replies
      // already sent, so it does not repeat itself or contradict earlier answers.
      const earlier = await db.emailMessage.findMany({ where: { ticketId: run.ticketId, runId: { not: run.id } }, orderBy: { createdAt: 'asc' }, take: 5, select: { body: true, createdAt: true } });
      if (earlier.length) {
        messages.push({ role: 'system', content: `Replies already sent to this customer in this conversation (oldest first):\n${earlier.map((e) => `- ${e.createdAt.toISOString()}: ${e.body.slice(0, 600)}`).join('\n')}` });
      }
      await save({ messages: messages as object[] });
    }

    // Resume: hand decided approvals back to the conversation. Approved actions are executed
    // here by trusted code with the exact approved parameters - not by the model.
    const decided = await db.approvalRequest.findMany({
      where: { runId: run.id, reportedAt: null, status: { not: 'PENDING' } },
      orderBy: { createdAt: 'asc' },
    });
    for (const approval of decided) {
      const result = approval.status === 'APPROVED' || approval.status === 'EXECUTED' ? await executeApproval(run.orgId, approval.id) : null;
      const update = {
        approvalId: approval.id,
        action: approval.action,
        decision: approval.status === 'REJECTED' ? 'REJECTED' : 'APPROVED',
        outcome: result?.status ?? 'rejected',
        detail: result?.detail ?? { note: approval.decisionNote },
      };
      const guidance =
        update.outcome === 'executed'
          ? 'The action is confirmed. Inform the customer with send_customer_reply.'
          : update.outcome === 'pending' || update.outcome === 'unknown'
            ? 'The action is NOT confirmed yet. Tell the customer it is being processed and that they will get a confirmation; never say it is complete.'
            : update.outcome === 'failed'
              ? 'The action FAILED and nothing was completed. Do NOT tell the customer it succeeded or was processed. Send a short reply that there was a problem and a teammate will follow up, then call escalate_to_human.'
              : 'The request was rejected. Inform the customer with send_customer_reply.';
      messages.push({
        role: 'system',
        content: `APPROVAL_UPDATE ${JSON.stringify(update)}\nAn administrator decided on your ${approval.action} request. ${guidance}`,
      });
      // Atomic: the conversation update and the "reported" marker commit together, so a crash
      // here can neither lose nor duplicate the outcome.
      await db.$transaction(async (tx) => {
        const res = await tx.agentRun.updateMany({ where: { id: run.id, leaseToken, status: 'RUNNING' }, data: { messages: messages as object[] } });
        if (res.count === 0) throw new LeaseLost('Run lease lost');
        await tx.approvalRequest.update({ where: { id: approval.id }, data: { reportedAt: new Date() } });
      });
    }

    // Crash recovery: finish tool calls from the last assistant turn that never got a result.
    const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant') as AssistantMessage | undefined;
    if (lastAssistant?.tool_calls?.length) {
      const answered = new Set(messages.filter((m) => m.role === 'tool').map((m) => (m as { tool_call_id: string }).tool_call_id));
      const pending = lastAssistant.tool_calls.filter((c) => !answered.has(c.id));
      if (pending.length) await runToolCalls(mcp, pending, messages, save);
    }
    if (await hasPendingApproval(run.id)) return await waitForApproval(run.id, leaseToken, base);

    // Customer follow-ups (e.g. new emails in the Gmail thread) are handed to the agent between steps.
    const injectFollowUps = async () => {
      const fresh = await db.inboundMessage.findMany({ where: { ticketId: run.ticketId, status: 'APPENDED', deliveredRunId: null }, orderBy: { receivedAt: 'asc' }, take: 5 });
      if (!fresh.length) return;
      for (const m of fresh) messages.push({ role: 'user', content: followUpMessage(m.bodyText, m.receivedAt) });
      await db.$transaction(async (tx) => {
        const res = await tx.agentRun.updateMany({ where: { id: run.id, leaseToken, status: 'RUNNING' }, data: { messages: messages as object[] } });
        if (res.count === 0) throw new LeaseLost('Run lease lost');
        await tx.inboundMessage.updateMany({ where: { id: { in: fresh.map((m) => m.id) }, deliveredRunId: null }, data: { deliveredRunId: run.id } });
      });
      await audit({ ...base, actorType: 'SYSTEM', action: 'agent.follow_up_delivered', data: { count: fresh.length } });
    };

    for (;;) {
      if (await isAgentPaused(run.orgId)) return await releaseForPause(run.id, leaseToken, base);
      if (controller.signal.aborted) throw controller.signal.reason;
      if (steps >= run.maxSteps) throw new TerminalError(`Agent step limit (${run.maxSteps}) exceeded`);
      await injectFollowUps();
      if (isRealProvider(provider)) {
        try {
          await assertAiQuota(run.orgId);
        } catch (error) {
          if (error instanceof QuotaExceededError) throw new TerminalError(error.message);
          throw error;
        }
      }
      steps++;
      const reply = await abortable(provider.next(messages, tools, controller.signal), controller.signal);
      if (isRealProvider(provider)) await recordAiUsage(run.orgId, reply.usage ?? { input: 0, output: 0 }).catch((e: unknown) => log.warn('Usage recording failed', { error: errorMessage(e) }));
      messages.push(sanitizeAssistant(reply));
      await save({ messages: messages as object[], steps });
      await audit({
        ...base,
        actorType: 'AGENT',
        action: 'agent.step',
        data: { step: steps, toolCalls: reply.tool_calls?.map((c) => c.function.name) ?? [], content: reply.content?.slice(0, 500) ?? null },
      });

      if (!reply.tool_calls?.length) {
        // Final text is an INTERNAL summary, never a customer reply. The backend - not the model -
        // decides whether the run may finish: the customer must have been answered through
        // send_customer_reply (or the ticket handed to a human) in the current phase.
        // A follow-up that arrived during this step must be answered before the run can finish.
        if (await db.inboundMessage.count({ where: { ticketId: run.ticketId, status: 'APPENDED', deliveredRunId: null } })) continue;
        const phase = await replyPhase(run.id);
        if (phase.replied || phase.escalated) return await complete(run.id, run.ticketId, leaseToken, base, reply.content ?? '', phase);
        const nudges = messages.filter((m) => m.role === 'system' && typeof m.content === 'string' && m.content.startsWith(NO_REPLY_NUDGE)).length;
        if (nudges >= MAX_NO_REPLY_NUDGES) {
          return await handOff(run.id, run.ticketId, leaseToken, base, 'The agent finished without sending the customer a reply; a teammate must answer this ticket.', reply.content ?? '');
        }
        messages.push({ role: 'system', content: `${NO_REPLY_NUDGE}\n${NO_REPLY_GUIDANCE}` });
        await save({ messages: messages as object[] });
        await audit({ ...base, actorType: 'SYSTEM', action: 'agent.reply_missing', data: { step: steps, nudge: nudges + 1 } });
        continue;
      }
      await runToolCalls(mcp, reply.tool_calls, messages, save);
      if (await hasPendingApproval(run.id)) return await waitForApproval(run.id, leaseToken, base);
    }
  } catch (error) {
    const reason = controller.signal.aborted && !(error instanceof LeaseLost) ? controller.signal.reason : error;
    return await handleFailure(run.id, run.ticketId, leaseToken, base, reason, opts.finalAttempt ?? true);
  } finally {
    clearTimeout(timer);
    await mcp?.close().catch(() => undefined);
  }
}

async function runToolCalls(
  mcp: McpConnection,
  calls: NonNullable<AssistantMessage['tool_calls']>,
  messages: ChatMessage[],
  save: (data: { messages: object[] }) => Promise<void>,
) {
  for (const call of calls) {
    let args: unknown;
    try {
      args = JSON.parse(call.function.arguments || '{}');
    } catch {
      args = { __invalid_json__: call.function.arguments.slice(0, 200) };
    }
    const result = await mcp.callTool(call.function.name, (args ?? {}) as Record<string, unknown>, call.id);
    messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result.data) });
    await save({ messages: messages as object[] });
  }
}

/** Keep only fields we understand, and bound sizes, before persisting model output. */
function sanitizeAssistant(reply: AssistantMessage): ChatMessage {
  const toolCalls = (reply.tool_calls ?? []).slice(0, 5).map((c) => ({
    id: String(c.id).slice(0, 100),
    type: 'function' as const,
    function: { name: String(c.function.name).slice(0, 100), arguments: String(c.function.arguments ?? '').slice(0, 10_000) },
  }));
  return { role: 'assistant', content: reply.content?.slice(0, 10_000) ?? null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) };
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

const hasPendingApproval = async (runId: string) => (await db.approvalRequest.count({ where: { runId, status: 'PENDING' } })) > 0;

type Base = { orgId: string; runId: string; ticketId: string };

async function waitForApproval(runId: string, leaseToken: string, base: Base): Promise<RunOutcome> {
  await db.$transaction(async (tx) => {
    const res = await tx.agentRun.updateMany({ where: { id: runId, leaseToken, status: 'RUNNING' }, data: { status: 'WAITING_APPROVAL', leaseToken: null, leaseExpiresAt: null } });
    if (res.count === 0) throw new LeaseLost('Run lease lost');
    await tx.supportTicket.update({ where: { id: base.ticketId }, data: { status: 'WAITING_APPROVAL' } });
    await audit({ ...base, actorType: 'SYSTEM', action: 'run.waiting_approval' }, tx);
  });
  return 'waiting_approval';
}

/** Marker for the backend's "you have not answered the customer" instruction (counted to bound retries). */
const NO_REPLY_NUDGE = 'REPLY_REQUIRED';
const MAX_NO_REPLY_NUDGES = 2;
const NO_REPLY_GUIDANCE =
  'You ended without calling send_customer_reply, so the customer has received NOTHING. Your plain text is an internal note and is never sent. ' +
  'Call send_customer_reply now with the customer-facing message (use only facts from tool results and get_store_policy; set next_step to ' +
  'waiting_for_customer if you ask for information), or call escalate_to_human if you cannot answer.';

type Phase = Awaited<ReturnType<typeof replyPhase>>;

/**
 * Deterministic ticket state at the end of a run:
 *  - refund awaiting provider confirmation -> IN_PROGRESS (reconciler resolves it later)
 *  - escalated to a human, or the reply could not be queued -> NEEDS_ATTENTION
 *  - reply asks the customer for information -> WAITING_CUSTOMER
 *  - otherwise (customer answered) -> RESOLVED
 * The outbox later moves the ticket to NEEDS_ATTENTION if delivery fails.
 */
async function complete(runId: string, ticketId: string, leaseToken: string, base: Base, summary: string, phase: Phase): Promise<RunOutcome> {
  await db.$transaction(async (tx) => {
    const res = await tx.agentRun.updateMany({
      where: { id: runId, leaseToken, status: 'RUNNING' },
      data: { status: 'COMPLETED', summary: summary.slice(0, 2000), completedAt: new Date(), leaseToken: null, leaseExpiresAt: null },
    });
    if (res.count === 0) throw new LeaseLost('Run lease lost');
    const unsettled = await tx.refund.count({ where: { approval: { runId }, status: { in: [...UNSETTLED_REFUND] } } });
    // An approved action that failed to execute (e.g. the provider refused the refund) always needs a
    // human, whatever the agent told the customer: it must never be closed as resolved.
    const failedActions = await tx.approvalRequest.count({ where: { runId, status: 'FAILED' } });
    const replyFailed = phase.reply?.status === 'FAILED';
    const status = failedActions
      ? 'NEEDS_ATTENTION'
      : unsettled
      ? 'IN_PROGRESS'
      : phase.escalated || replyFailed || !phase.replied
        ? 'NEEDS_ATTENTION'
        : phase.nextStep === 'waiting_for_customer'
          ? 'WAITING_CUSTOMER'
          : 'RESOLVED';
    await tx.supportTicket.update({ where: { id: ticketId }, data: { status } });
    await audit(
      {
        ...base,
        actorType: 'SYSTEM',
        action: 'run.completed',
        data: { summary: summary.slice(0, 500), ticketStatus: status, replyId: phase.reply?.id ?? null, replyStatus: phase.reply?.status ?? null, escalated: phase.escalated, awaitingRefundConfirmation: unsettled > 0, failedActions },
      },
      tx,
    );
  });
  return 'completed';
}

/** The agent could not produce a customer reply: never resolve; hand the ticket to a human. */
async function handOff(runId: string, ticketId: string, leaseToken: string, base: Base, reason: string, lastText: string): Promise<RunOutcome> {
  await db.$transaction(async (tx) => {
    const res = await tx.agentRun.updateMany({
      where: { id: runId, leaseToken, status: 'RUNNING' },
      data: { status: 'FAILED', lastError: reason, summary: lastText.slice(0, 2000) || null, completedAt: new Date(), leaseToken: null, leaseExpiresAt: null },
    });
    if (res.count === 0) throw new LeaseLost('Run lease lost');
    await tx.supportTicket.update({ where: { id: ticketId }, data: { status: 'NEEDS_ATTENTION' } });
    await audit({ ...base, actorType: 'SYSTEM', action: 'run.failed', data: { error: reason, noCustomerReply: true } }, tx);
  });
  log.warn('Run ended without a customer reply; handed to a human', { runId });
  return 'failed';
}

async function releaseForPause(runId: string, leaseToken: string, base: Base): Promise<RunOutcome> {
  await db.$transaction(async (tx) => {
    await tx.agentRun.updateMany({
      where: { id: runId, leaseToken, status: 'RUNNING' },
      data: { status: 'QUEUED', queuedAt: new Date(), leaseToken: null, leaseExpiresAt: null, lastError: 'Paused by emergency kill switch' },
    });
    await audit({ ...base, actorType: 'SYSTEM', action: 'run.paused', data: { reason: 'kill switch' } }, tx);
  });
  return 'paused';
}

async function failUnclaimed(runId: string, orgId: string, ticketId: string, message: string): Promise<RunOutcome> {
  await db.$transaction(async (tx) => {
    const res = await tx.agentRun.updateMany({
      where: { id: runId, status: 'QUEUED' },
      data: { status: 'FAILED', lastError: message, completedAt: new Date() },
    });
    if (res.count === 0) return;
    await tx.supportTicket.update({ where: { id: ticketId }, data: { status: 'NEEDS_ATTENTION' } });
    await audit({ orgId, runId, ticketId, actorType: 'SYSTEM', action: 'run.failed', data: { error: message } }, tx);
  });
  return 'failed';
}

async function handleFailure(runId: string, ticketId: string, leaseToken: string, base: Base, error: unknown, finalAttempt: boolean): Promise<RunOutcome> {
  if (error instanceof LeaseLost) {
    log.warn('Run lease lost; another worker owns this run', { runId });
    return 'skipped';
  }
  const message = errorMessage(error);
  // A provider limit that will not lift soon (e.g. a daily free-model cap) is not worth more retries.
  const longRateLimit = error instanceof AiRateLimitError && error.retryAfterMs !== null && error.retryAfterMs > LONG_RATE_LIMIT_MS;
  if (error instanceof AiRateLimitError && !longRateLimit) {
    const delayed = await delayForRateLimit(runId, leaseToken, base, error);
    if (delayed) return delayed;
  }
  const terminal = finalAttempt || error instanceof TerminalError || longRateLimit || error instanceof AiRateLimitError;
  await db.$transaction(async (tx) => {
    const res = await tx.agentRun.updateMany({
      where: { id: runId, leaseToken, status: 'RUNNING' },
      data: terminal
        ? { status: 'FAILED', lastError: message, completedAt: new Date(), leaseToken: null, leaseExpiresAt: null }
        : { status: 'QUEUED', lastError: message, queuedAt: new Date(), leaseToken: null, leaseExpiresAt: null },
    });
    if (res.count === 0) return;
    if (terminal) await tx.supportTicket.update({ where: { id: ticketId }, data: { status: 'NEEDS_ATTENTION' } });
    await audit({ ...base, actorType: 'SYSTEM', action: terminal ? 'run.failed' : 'run.retry_scheduled', data: { error: message } }, tx);
  });
  log.warn(terminal ? 'Run failed' : 'Run attempt failed; will retry', { runId, error: message });
  if (terminal) return 'failed';
  throw error instanceof Error ? error : new Error(message); // let the queue retry with backoff
}

/**
 * A provider 429 is not a failure of the run: it goes back to QUEUED with `queuedAt` set to when it may
 * run again (so the reconciler does not re-dispatch it early), and the worker moves the BullMQ job to
 * the delayed set without consuming an attempt. Everything already done stays done: the conversation,
 * tool results, approvals and replies are persisted, and the resumed run continues from the last
 * saved step. Bounded by AI_RATE_LIMIT_MAX_RETRIES; afterwards the run fails for a human.
 * Returns null when the retry budget is exhausted.
 */
async function delayForRateLimit(runId: string, leaseToken: string, base: Base, error: AiRateLimitError): Promise<RunOutcome | null> {
  const current = await db.agentRun.findUnique({ where: { id: runId }, select: { rateLimitRetries: true } });
  if (!current || current.rateLimitRetries >= config.ai.rateLimitMaxRetries) return null;
  const delayMs = Math.min(rateLimitDelayMs(error.retryAfterMs, current.rateLimitRetries), LONG_RATE_LIMIT_MS);
  const notBefore = new Date(Date.now() + delayMs);
  const moved = await db.$transaction(async (tx) => {
    const res = await tx.agentRun.updateMany({
      where: { id: runId, leaseToken, status: 'RUNNING', rateLimitRetries: current.rateLimitRetries },
      data: { status: 'QUEUED', queuedAt: notBefore, lastError: errorMessage(error), rateLimitRetries: { increment: 1 }, leaseToken: null, leaseExpiresAt: null },
    });
    if (res.count === 0) return false;
    await audit(
      { ...base, actorType: 'SYSTEM', action: 'run.rate_limited', data: { error: errorMessage(error), retryAfterMs: error.retryAfterMs, delayMs, retry: current.rateLimitRetries + 1, maxRetries: config.ai.rateLimitMaxRetries } },
      tx,
    );
    return true;
  });
  if (!moved) return 'skipped';
  log.warn('Run rate limited by the AI provider; delayed retry scheduled', { runId, delayMs, retry: current.rateLimitRetries + 1 });
  return 'rate_limited';
}
