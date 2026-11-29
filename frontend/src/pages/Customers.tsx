import { ArrowLeft, Database, Users } from 'lucide-react';
import { useState } from 'react';
import { api, errorText, type Customer, type OrderLite, type Page } from '../lib/api.ts';
import { dateOnly, money, num, relative } from '../lib/format.ts';
import { useDebounced, useQuery } from '../lib/hooks.ts';
import { Link, navigate } from '../lib/router.tsx';
import { useSession } from '../lib/session.tsx';
import { Avatar, Button, Card, EmptyState, ErrorState, PageHeader, Pagination, SearchInput, Skeleton, SkeletonRows, StatusBadge, useToast } from '../lib/ui.tsx';

export function SampleDataButton({ onDone }: { onDone: () => void }) {
  const { session } = useSession();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  // Fictional data belongs only to demo workspaces; the API refuses it elsewhere.
  if (session!.activeWorkspace!.role !== 'ADMIN' || !session!.activeWorkspace!.isDemo) return null;
  return (
    <Button
      icon={Database}
      loading={busy}
      onClick={async () => {
        setBusy(true);
        try {
          const r = await api<{ ordersCreated: number }>('/api/workspace/sample-data', { method: 'POST' });
          toast({ tone: 'good', title: 'Sample catalog added', description: `${r.ordersCreated} sample orders created.` });
          onDone();
        } catch (e) {
          toast({ tone: 'bad', title: 'Could not add sample data', description: errorText(e) });
        } finally {
          setBusy(false);
        }
      }}
    >
      Add sample catalog
    </Button>
  );
}

export function CustomersPage() {
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const dq = useDebounced(q);
  const { data, error, loading, reload } = useQuery<Page<Customer>>(`/api/customers?page=${page}${dq ? `&q=${encodeURIComponent(dq)}` : ''}`);
  return (
    <div className="page">
      <PageHeader title="Customers" description="People who have ordered from this workspace. Lifetime value excludes cancelled and unpaid orders." />
      <div className="toolbar">
        <SearchInput value={q} onChange={(v) => { setQ(v); setPage(1); }} placeholder="Search name or email" label="Search customers" />
      </div>
      <Card padded={false}>
        {error && <ErrorState message={error} onRetry={reload} />}
        {loading && <SkeletonRows />}
        {data?.items.length === 0 &&
          (dq ? (
            <EmptyState icon={Users} title="No customers match" description={`Nothing found for “${dq}”.`} />
          ) : (
            <EmptyState icon={Users} title="No customers yet" description="Customers are imported from your connected Shopify store, together with their orders. Connect a store in Integrations." action={<SampleDataButton onDone={reload} />} />
          ))}
        {data && data.items.length > 0 && (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Customer</th>
                    <th className="num">Orders</th>
                    <th className="num hide-sm">Tickets</th>
                    <th className="num">Lifetime value</th>
                    <th className="hide-sm">Customer since</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((c) => (
                    <tr key={c.id} className="clickable" tabIndex={0} onClick={() => navigate(`/app/customers/${c.id}`)} onKeyDown={(e) => e.key === 'Enter' && navigate(`/app/customers/${c.id}`)}>
                      <td>
                        <div className="row">
                          <Avatar name={c.name} />
                          <div style={{ minWidth: 0 }}>
                            <div className="cell-primary truncate">{c.name}</div>
                            <div className="cell-secondary truncate">{c.email}</div>
                          </div>
                        </div>
                      </td>
                      <td className="num">{num(c._count.orders)}</td>
                      <td className="num hide-sm">{num(c._count.tickets)}</td>
                      <td className="num">{money(c.lifetimeValueCents)}</td>
                      <td className="hide-sm subtle">{dateOnly(c.createdAt)}</td>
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

interface CustomerDetail {
  id: string;
  name: string;
  email: string;
  createdAt: string;
  orders: OrderLite[];
  tickets: { id: string; subject: string; status: string; intent: string | null; createdAt: string }[];
  refunds: { id: string; orderNumber: string; amountCents: number; currency: string; status: string; provider: string; providerRefundId: string | null; createdAt: string }[];
  refundedCents: number;
}

export function CustomerDetailPage({ id }: { id: string }) {
  const { data: c, error, loading, reload } = useQuery<CustomerDetail>(`/api/customers/${id}`);
  if (error) return <div className="page"><ErrorState message={error} onRetry={reload} /></div>;
  if (loading || !c) return <div className="page stack"><Skeleton width="30%" height={22} /><Skeleton height={160} /></div>;
  const spent = c.orders.filter((o) => !['CANCELLED', 'PENDING'].includes(o.status)).reduce((s, o) => s + o.totalCents, 0);
  return (
    <div className="page">
      <Link to="/app/customers" className="back-link">
        <ArrowLeft size={14} /> Customers
      </Link>
      <div className="row" style={{ gap: 14, marginBottom: 20 }}>
        <Avatar name={c.name} size={44} />
        <div>
          <h1 className="page-title">{c.name}</h1>
          <p className="muted small">
            {c.email} · customer since {dateOnly(c.createdAt)}
          </p>
        </div>
      </div>
      <div className="metrics">
        <div className="metric"><div className="metric-label">Orders</div><div className="metric-value">{c.orders.length}</div></div>
        <div className="metric"><div className="metric-label">Lifetime value</div><div className="metric-value">{money(spent)}</div></div>
        <div className="metric"><div className="metric-label">Refunded</div><div className="metric-value">{money(c.refundedCents)}</div><div className="metric-sub">{c.refunds.length} refund{c.refunds.length === 1 ? '' : 's'}</div></div>
        <div className="metric"><div className="metric-label">Support tickets</div><div className="metric-value">{c.tickets.length}</div></div>
      </div>
      <div className="grid-2">
        <Card title="Orders" padded={false}>
          {c.orders.length === 0 ? (
            <EmptyState icon={Users} title="No orders" />
          ) : (
            <table className="table">
              <tbody>
                {c.orders.map((o) => (
                  <tr key={o.id} className="clickable" tabIndex={0} onClick={() => navigate(`/app/orders/${o.id}`)} onKeyDown={(e) => e.key === 'Enter' && navigate(`/app/orders/${o.id}`)}>
                    <td>
                      <div className="cell-primary mono">{o.number}</div>
                      <div className="cell-secondary truncate" style={{ maxWidth: 220 }}>{o.items.map((i) => i.name).join(', ')}</div>
                    </td>
                    <td><StatusBadge status={o.status} /></td>
                    <td className="num">{money(o.totalCents, o.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <div className="stack">
          <Card title="Support tickets" padded={false}>
            {c.tickets.length === 0 ? (
              <p className="muted small" style={{ padding: 16 }}>No tickets from this customer.</p>
            ) : (
              c.tickets.map((t) => (
                <Link key={t.id} to={`/app/inbox/${t.id}`} className="list-item">
                  <div className="grow">
                    <div className="truncate" style={{ fontWeight: 500 }}>{t.subject}</div>
                    <div className="cell-secondary">{relative(t.createdAt)}</div>
                  </div>
                  <StatusBadge status={t.status} />
                </Link>
              ))
            )}
          </Card>
          <Card title="Refund history" padded={false}>
            {c.refunds.length === 0 ? (
              <p className="muted small" style={{ padding: 16 }}>No refunds.</p>
            ) : (
              <table className="table">
                <tbody>
                  {c.refunds.map((r) => (
                    <tr key={r.id}>
                      <td><span className="mono">{r.orderNumber}</span><div className="cell-secondary">{dateOnly(r.createdAt)} · {r.provider === 'mock' ? 'simulated' : r.provider}</div></td>
                      <td><StatusBadge status={r.status} /></td>
                      <td className="num">{money(r.amountCents, r.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
