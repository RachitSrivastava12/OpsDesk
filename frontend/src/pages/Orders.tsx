import { ArrowLeft, Package } from 'lucide-react';
import { useState } from 'react';
import type { Approval, Order, Page } from '../lib/api.ts';
import { dateOnly, dateTime, humanize, money, relative } from '../lib/format.ts';
import { useDebounced, useQuery } from '../lib/hooks.ts';
import { Link, navigate, setQuery, useLocation } from '../lib/router.tsx';
import { Avatar, Badge, Button, Card, DefinitionList, EmptyState, ErrorState, PageHeader, Pagination, SearchInput, Segmented, Skeleton, SkeletonRows, StatusBadge } from '../lib/ui.tsx';
import { SampleDataButton } from './Customers.tsx';

const STATUSES = ['', 'PAID', 'SHIPPED', 'DELIVERED', 'REFUNDED', 'CANCELLED'] as const;
const LABEL: Record<string, string> = { '': 'All', PAID: 'Paid', SHIPPED: 'Shipped', DELIVERED: 'Delivered', REFUNDED: 'Refunded', CANCELLED: 'Cancelled' };

/** Where an order lives. Shopify test orders move no money when refunded. */
export function OrderSourceBadge({ order }: { order: { source?: string; test?: boolean } }) {
  if (order.source === 'SHOPIFY') return <Badge tone="info">{order.test ? 'Shopify · test' : 'Shopify'}</Badge>;
  return <Badge>Sample</Badge>;
}

const PROVIDER: Record<string, string> = { mock: 'Simulated', stripe: 'Stripe (test mode)', shopify: 'Shopify' };
const MODE: Record<string, string> = { simulated: 'Simulated: no money moved', stripe_test: 'Stripe test mode: no real money', shopify_test: 'Shopify test order: no real money', shopify_live: 'Live: real money' };

export function OrdersPage() {
  const { search } = useLocation();
  const status = search.get('status') ?? '';
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const dq = useDebounced(q);
  const params = new URLSearchParams({ page: String(page), ...(status && { status }), ...(dq && { q: dq }) });
  const { data, error, loading, reload } = useQuery<Page<Order>>(`/api/orders?${params}`);
  const all = data ? Object.values(data.statusCounts ?? {}).reduce((a, b) => a + b, 0) : undefined;
  return (
    <div className="page">
      <PageHeader title="Orders" description="Orders the agent can look up for the customer who wrote in. Payment identifiers are never shown to the agent." />
      <div className="toolbar">
        <Segmented
          label="Filter by status"
          value={status}
          onChange={(v) => {
            setPage(1);
            setQuery({ status: v || undefined });
          }}
          options={STATUSES.map((s) => ({ value: s, label: LABEL[s]!, count: s ? (data?.statusCounts?.[s] ?? 0) : all }))}
        />
        <SearchInput value={q} onChange={(v) => { setQ(v); setPage(1); }} placeholder="Search order number or customer" label="Search orders" />
      </div>
      <Card padded={false}>
        {error && <ErrorState message={error} onRetry={reload} />}
        {loading && <SkeletonRows />}
        {data?.items.length === 0 &&
          (status || dq ? (
            <EmptyState icon={Package} title="No orders match" description="Try another filter or search." />
          ) : (
            <EmptyState
              icon={Package}
              title="No orders yet"
              description="Orders are imported from your connected Shopify store and kept in sync. Connect a store in Integrations."
              action={<SampleDataButton onDone={reload} />}
            />
          ))}
        {data && data.items.length > 0 && (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Order</th>
                    <th className="hide-sm">Source</th>
                    <th>Customer</th>
                    <th className="hide-sm">Items</th>
                    <th>Status</th>
                    <th className="num">Total</th>
                    <th className="hide-sm">Refund</th>
                    <th className="hide-sm">Placed</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((o) => (
                    <tr key={o.id} className="clickable" tabIndex={0} onClick={() => navigate(`/app/orders/${o.id}`)} onKeyDown={(e) => e.key === 'Enter' && navigate(`/app/orders/${o.id}`)}>
                      <td className="mono cell-primary">{o.externalName ?? o.number}</td>
                      <td className="hide-sm"><OrderSourceBadge order={o} /></td>
                      <td>
                        <div className="truncate" style={{ maxWidth: 200 }}>{o.customer.name}</div>
                        <div className="cell-secondary truncate" style={{ maxWidth: 200 }}>{o.customer.email}</div>
                      </td>
                      <td className="hide-sm muted truncate" style={{ maxWidth: 240 }}>{o.items.map((i) => `${i.qty}× ${i.name}`).join(', ')}</td>
                      <td><StatusBadge status={o.status} /></td>
                      <td className="num">{money(o.totalCents, o.currency)}</td>
                      <td className="hide-sm">{o.refund ? <span className="small">{money(o.refund.amountCents, o.currency)} <span className="subtle">· {o.refund.status.toLowerCase()}</span></span> : <span className="subtle">—</span>}</td>
                      <td className="hide-sm subtle nowrap">{dateOnly(o.placedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
          </>
        )}
      </Card>
    </div>
  );
}

interface OrderDetail extends Omit<Order, 'customer'> {
  customer: { id: string; name: string; email: string };
  shippedAt: string | null;
  cancelledAt: string | null;
  refund: (Order['refund'] & { createdAt: string; idempotencyKey: string; error: string | null; executionMode?: string | null }) | null;
  approvals: (Approval & { run: { id: string; ticketId: string } })[];
}

export function OrderDetailPage({ id }: { id: string }) {
  const { data: o, error, loading, reload } = useQuery<OrderDetail>(`/api/orders/${id}`);
  if (error) return <div className="page"><ErrorState message={error} onRetry={reload} /></div>;
  if (loading || !o) return <div className="page stack"><Skeleton width="30%" height={22} /><Skeleton height={160} /></div>;
  return (
    <div className="page">
      <Link to="/app/orders" className="back-link">
        <ArrowLeft size={14} /> Orders
      </Link>
      <PageHeader title={`Order ${o.number}`} description={<span className="row" style={{ gap: 8 }}><StatusBadge status={o.status} /> placed {dateTime(o.placedAt)}</span>} />
      <div className="grid-3">
        <div className="stack">
          <Card title="Items" padded={false}>
            <table className="table">
              <thead><tr><th>Item</th><th className="hide-sm">SKU</th><th className="num">Qty</th></tr></thead>
              <tbody>
                {o.items.map((i, n) => (
                  <tr key={n}><td>{i.name}</td><td className="mono subtle hide-sm">{i.sku ?? '—'}</td><td className="num">{i.qty}</td></tr>
                ))}
              </tbody>
            </table>
            <div className="row-between" style={{ padding: '12px 14px', borderTop: '1px solid var(--border)' }}>
              <span className="muted">Total</span>
              <strong className="tabular">{money(o.totalCents, o.currency)}</strong>
            </div>
          </Card>
          <Card title="Approval history" padded={false}>
            {o.approvals.length === 0 ? (
              <p className="muted small" style={{ padding: 16 }}>No refund or cancellation has been requested for this order.</p>
            ) : (
              o.approvals.map((a) => (
                <Link key={a.id} to={`/app/runs/${a.run.id}`} className="list-item">
                  <div className="grow">
                    <div style={{ fontWeight: 500 }}>{a.action === 'REFUND' ? 'Refund' : 'Cancellation'} requested by the agent</div>
                    <div className="cell-secondary">{relative(a.createdAt)}{a.decidedBy && ` · decided by ${a.decidedBy.name}`}{a.error && ` · ${a.error}`}</div>
                  </div>
                  <StatusBadge status={a.status} />
                </Link>
              ))
            )}
          </Card>
        </div>
        <div className="stack">
          <Card title="Customer">
            <Link to={`/app/customers/${o.customer.id}`} className="row">
              <Avatar name={o.customer.name} />
              <div style={{ minWidth: 0 }}>
                <div className="link truncate" style={{ fontWeight: 500 }}>{o.customer.name}</div>
                <div className="xs subtle truncate">{o.customer.email}</div>
              </div>
            </Link>
          </Card>
          <Card title="Fulfilment">
            <DefinitionList
              items={[
                ['Placed', dateTime(o.placedAt)],
                ['Shipped', o.shippedAt ? dateTime(o.shippedAt) : '—'],
                ['Delivered', o.deliveredAt ? dateTime(o.deliveredAt) : '—'],
                ...(o.cancelledAt ? [['Cancelled', dateTime(o.cancelledAt)] as [string, string]] : []),
                ['Source', <OrderSourceBadge key="src" order={o} />],
                ...(o.source === 'SHOPIFY'
                  ? ([
                      ['Shopify payment', humanize(o.financialStatus ?? 'unknown')],
                      ['Shopify fulfillment', humanize(o.fulfillmentStatus ?? 'unknown')],
                      ...(o.refundedCents ? [['Refunded in Shopify', money(o.refundedCents, o.currency)]] : []),
                    ] as [string, string][])
                  : ([['Stripe PaymentIntent', o.hasPaymentIntent ? 'Linked' : 'None']] as [string, string][])),
              ]}
            />
          </Card>
          <Card title="Refund">
            {o.refund ? (
              <DefinitionList
                items={[
                  ['Status', <StatusBadge key="s" status={o.refund.status} />],
                  ['Amount', money(o.refund.amountCents, o.currency)],
                  ['Provider', PROVIDER[o.refund.provider] ?? o.refund.provider],
                  ['Mode', MODE[o.refund.executionMode ?? (o.refund.provider === 'mock' ? 'simulated' : 'stripe_test')] ?? '—'],
                  ...(o.refund.error ? [['Last error', o.refund.error] as [string, string]] : []),
                  ['Reference', <span key="r" className="mono xs">{o.refund.providerRefundId ?? '—'}</span>],
                  ['Issued', dateTime(o.refund.createdAt)],
                ]}
              />
            ) : (
              <p className="muted small">Not refunded.</p>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
