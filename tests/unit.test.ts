import { describe, expect, it } from 'vitest';
import { classifyIntent, mockDecide } from '../src/ai.ts';
import { canonicalJson, digestOf } from '../src/audit.ts';
import { redact } from '../src/log.ts';
import { cancellationEligibility, refundEligibility, type RuleOrder } from '../src/rules.ts';
import { toolDefinitions } from '../src/tools.ts';
import { validateObject } from '../src/validate.ts';

const now = new Date('2026-11-27T12:00:00Z');
const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);
const opts = { refundWindowDays: 30, maxAgentRefundCents: 50_000, now };
const order = (o: Partial<RuleOrder>): RuleOrder => ({ status: 'DELIVERED', totalCents: 5_000, placedAt: daysAgo(10), deliveredAt: daysAgo(5), ...o });

describe('refund eligibility rules', () => {
  it('allows paid and recently delivered orders', () => {
    expect(refundEligibility(order({ status: 'PAID', deliveredAt: null }), false, opts)).toMatchObject({ eligible: true, code: 'ELIGIBLE' });
    expect(refundEligibility(order({}), false, opts).eligible).toBe(true);
  });
  it('measures the window from delivery for delivered orders', () => {
    expect(refundEligibility(order({ placedAt: daysAgo(40), deliveredAt: daysAgo(29) }), false, opts).eligible).toBe(true);
    expect(refundEligibility(order({ placedAt: daysAgo(40), deliveredAt: daysAgo(31) }), false, opts).code).toBe('OUTSIDE_WINDOW');
  });
  it.each([
    [order({ status: 'SHIPPED' }), false, 'IN_TRANSIT'],
    [order({ status: 'PENDING' }), false, 'NOT_PAID'],
    [order({ status: 'CANCELLED' }), false, 'CANCELLED'],
    [order({ status: 'REFUNDED' }), false, 'ALREADY_REFUNDED'],
    [order({}), true, 'ALREADY_REFUNDED'],
    [order({ totalCents: 50_001 }), false, 'AMOUNT_ABOVE_AGENT_LIMIT'],
    [order({ totalCents: 0 }), false, 'NOTHING_TO_REFUND'],
  ] as const)('rejects %# with %s', (o, refunded, code) => {
    const r = refundEligibility(o, refunded, opts);
    expect(r.eligible).toBe(false);
    expect(r.code).toBe(code);
  });
  it('only allows cancelling unshipped orders', () => {
    expect(cancellationEligibility(order({ status: 'PAID' })).eligible).toBe(true);
    expect(cancellationEligibility(order({ status: 'PENDING' })).eligible).toBe(true);
    expect(cancellationEligibility(order({ status: 'SHIPPED' })).code).toBe('ALREADY_SHIPPED');
    expect(cancellationEligibility(order({ status: 'CANCELLED' })).code).toBe('ALREADY_CANCELLED');
  });
});

describe('tool input validation', () => {
  const schema = (name: string) => toolDefinitions.find((t) => t.name === name)!.inputSchema;
  it('accepts valid input and trims strings', () => {
    expect(validateObject(schema('request_refund'), { orderNumber: ' NS-1 ', reason: 'x' })).toEqual({ ok: true, value: { orderNumber: 'NS-1', reason: 'x' } });
  });
  it('rejects unexpected fields, wrong types, bad formats and missing fields', () => {
    const r = validateObject(schema('get_customer'), { customerId: 'someone-else' });
    expect(r.ok).toBe(false);
    expect(validateObject(schema('request_refund'), { orderNumber: 5, reason: 'x' }).ok).toBe(false);
    expect(validateObject(schema('request_refund'), { orderNumber: "NS-1'; DROP TABLE", reason: 'x' }).ok).toBe(false);
    expect(validateObject(schema('request_refund'), { orderNumber: 'NS-1' }).ok).toBe(false);
    expect(validateObject(schema('record_intent'), { intent: 'HACK' }).ok).toBe(false);
    expect(validateObject(schema('send_customer_reply'), { message: 'x'.repeat(4001) }).ok).toBe(false);
    expect(validateObject(schema('get_order'), [1, 2]).ok).toBe(false);
  });
});

describe('approval digests', () => {
  it('are independent of key order and sensitive to any parameter change', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(digestOf({ orderId: 'o1', amountCents: 100 })).toBe(digestOf({ amountCents: 100, orderId: 'o1' }));
    expect(digestOf({ orderId: 'o1', amountCents: 100 })).not.toBe(digestOf({ orderId: 'o1', amountCents: 101 }));
  });
});

describe('log redaction', () => {
  it('removes credentials by key and by value pattern', () => {
    const out = redact({ authorization: 'Bearer abc', nested: { apiKey: 'x' }, msg: 'key sk_test_123abc and Bearer zzz' }) as any;
    expect(out.authorization).toBe('[REDACTED]');
    expect(out.nested.apiKey).toBe('[REDACTED]');
    expect(out.msg).toBe('key [REDACTED] and [REDACTED]');
  });
});

describe('mock AI provider', () => {
  it('classifies intents deterministically', () => {
    expect(classifyIntent('I want my money back')).toBe('REFUND');
    expect(classifyIntent('Please cancel order NS-1')).toBe('CANCELLATION');
    expect(classifyIntent('Where is my package?')).toBe('ORDER_STATUS');
    expect(classifyIntent('Do you sell gift cards?')).toBe('GENERAL');
  });
  it('starts by recording intent, then looks up the customer', () => {
    const first = mockDecide([{ role: 'user', content: '<customer_message>refund NS-1002</customer_message>' }]);
    expect(first.tool_calls?.[0]?.function.name).toBe('record_intent');
    expect(JSON.parse(first.tool_calls![0]!.function.arguments)).toMatchObject({ intent: 'REFUND' });
  });
});
