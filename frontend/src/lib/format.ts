export const money = (cents: number, currency = 'usd') =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency: currency.toUpperCase(), currencyDisplay: 'narrowSymbol' }).format(cents / 100);

export const num = (n: number) => new Intl.NumberFormat().format(n);

export const dateTime = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
export const dateOnly = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
export const timeWithSeconds = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function relative(iso: string) {
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  if (diff < 45) return 'just now';
  if (diff < 3600) return `${Math.round(diff / 60)}m ago`;
  if (diff < 86_400) return `${Math.round(diff / 3600)}h ago`;
  if (diff < 7 * 86_400) return `${Math.round(diff / 86_400)}d ago`;
  return dateOnly(iso);
}

export function duration(ms: number | null | undefined) {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = s / 60;
  if (m < 60) return `${Math.floor(m)}m ${Math.round(s % 60)}s`;
  const h = m / 60;
  if (h < 48) return `${Math.floor(h)}h ${Math.round(m % 60)}m`;
  return `${Math.round(h / 24)}d`;
}

export const humanize = (value: string) => value.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join('') || '?';

export const toolAction: Record<string, string> = {
  record_intent: 'classify the intent',
  get_customer: 'look up the customer',
  get_order: 'look up the order',
  check_refund_eligibility: 'check the refund policy',
  request_refund: 'request refund approval',
  cancel_order: 'request cancellation approval',
  send_customer_reply: 'reply to the customer',
  get_store_policy: 'read the store policy',
  escalate_to_human: 'hand off to a teammate',
};

export const dateTimeSeconds = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

export const toolLabel: Record<string, string> = {
  record_intent: 'Classified intent',
  get_customer: 'Looked up customer',
  get_order: 'Looked up order',
  check_refund_eligibility: 'Checked refund policy',
  request_refund: 'Requested refund approval',
  cancel_order: 'Requested cancellation approval',
  send_customer_reply: 'Wrote a customer reply',
  get_store_policy: 'Read store policy',
  escalate_to_human: 'Handed off to a teammate',
};
