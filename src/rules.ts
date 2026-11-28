// Deterministic business rules. These are the only source of truth for whether a refund or
// cancellation may be proposed or executed; the AI agent cannot override them.

import type { OrderStatus } from './generated/prisma/enums.ts';

export interface RuleOrder {
  status: OrderStatus;
  totalCents: number;
  placedAt: Date;
  deliveredAt: Date | null;
  /** Amount already refunded at the provider (e.g. a partial refund made in Shopify). */
  refundedCents?: number;
}

export interface RuleOptions {
  refundWindowDays: number;
  maxAgentRefundCents: number;
  now?: Date;
}

export interface RuleResult {
  eligible: boolean;
  code: string;
  reason: string;
}

const DAY_MS = 86_400_000;

export function refundEligibility(order: RuleOrder, hasExistingRefund: boolean, opts: RuleOptions): RuleResult {
  const now = opts.now ?? new Date();
  if (hasExistingRefund || order.status === 'REFUNDED') return no('ALREADY_REFUNDED', 'This order has already been refunded.');
  if ((order.refundedCents ?? 0) > 0) return no('PARTIALLY_REFUNDED', 'This order already has a partial refund; partial refunds are handled by a teammate.');
  if (order.status === 'CANCELLED') return no('CANCELLED', 'Cancelled orders are not charged and cannot be refunded.');
  if (order.status === 'PENDING') return no('NOT_PAID', 'The order has not been paid yet.');
  if (order.status === 'SHIPPED') return no('IN_TRANSIT', 'The order is in transit. It can be refunded once delivered.');
  if (order.totalCents <= 0) return no('NOTHING_TO_REFUND', 'The order has no refundable amount.');
  if (order.totalCents > opts.maxAgentRefundCents) {
    return no('AMOUNT_ABOVE_AGENT_LIMIT', 'The refund amount exceeds the automated limit and must be handled by a human.');
  }
  const from = order.status === 'DELIVERED' && order.deliveredAt ? order.deliveredAt : order.placedAt;
  const ageDays = (now.getTime() - from.getTime()) / DAY_MS;
  if (ageDays > opts.refundWindowDays) {
    return no('OUTSIDE_WINDOW', `The ${opts.refundWindowDays}-day refund window has passed.`);
  }
  return { eligible: true, code: 'ELIGIBLE', reason: `Eligible for a full refund (within ${opts.refundWindowDays} days).` };
}

export function cancellationEligibility(order: RuleOrder): RuleResult {
  if (order.status === 'PENDING' || order.status === 'PAID') {
    return { eligible: true, code: 'ELIGIBLE', reason: 'The order has not shipped and can be cancelled.' };
  }
  if (order.status === 'CANCELLED') return no('ALREADY_CANCELLED', 'The order is already cancelled.');
  if (order.status === 'REFUNDED') return no('REFUNDED', 'The order has been refunded.');
  return no('ALREADY_SHIPPED', 'The order has already shipped and can no longer be cancelled.');
}

function no(code: string, reason: string): RuleResult {
  return { eligible: false, code, reason };
}
