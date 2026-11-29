import { AlertTriangle, Bot, CircleCheck, CircleDollarSign, Clock, Inbox, Plus, ShieldCheck, XCircle, type LucideIcon } from 'lucide-react';
import { useState } from 'react';
import type { Overview } from '../lib/api.ts';
import { duration, money, num, relative } from '../lib/format.ts';
import { useQuery } from '../lib/hooks.ts';
import { Link } from '../lib/router.tsx';
import { useSession } from '../lib/session.tsx';
import { Avatar, Badge, Button, Card, EmptyState, ErrorState, PageHeader, Skeleton, StatusBadge } from '../lib/ui.tsx';
import { ActivityChart } from './ActivityChart.tsx';
import { NewTicketDialog } from './Inbox.tsx';

function Metric({ label, value, sub, icon: Icon, to }: { label: string; value: string; sub?: string; icon: LucideIcon; to?: string }) {
  const body = (
    <>
      <div className="metric-label">
        <Icon size={14} aria-hidden /> {label}
      </div>
      <div className="metric-value">{value}</div>
      {sub && <div className="metric-sub">{sub}</div>}
    </>
  );
  return to ? (
    <Link to={to} className="metric">
      {body}
    </Link>
  ) : (
    <div className="metric">{body}</div>
  );
}

interface SetupStatus {
  demo: boolean;
  shopify: { comingSoon?: boolean; serverConfigured: boolean; status: string | null; health: string };
  gmail: { serverConfigured: boolean; status: string | null; ingestionConfigured: boolean; health: string; automationEnabled: boolean };
}

/** Guides a new workspace toward connecting real integrations. Hidden once everything is connected. */
function SetupChecklist() {
  const { data } = useQuery<SetupStatus>('/api/integrations/status');
  if (!data || data.demo) return null;
  const items = [
    ...(data.shopify.comingSoon ? [] : [{ done: data.shopify.status === 'CONNECTED', label: 'Connect your Shopify store', hint: data.shopify.serverConfigured ? 'Imports orders and customers automatically.' : 'Not configured on this server yet (see README).' }]),
    { done: data.gmail.status === 'CONNECTED' && data.gmail.ingestionConfigured, label: 'Connect your support Gmail and choose which emails to import', hint: data.gmail.serverConfigured ? 'Customer emails become tickets; replies go out from your address.' : 'Not configured on this server yet (see README).' },
    { done: data.gmail.automationEnabled, label: 'Activate automation', hint: 'Let the agent answer new emails automatically. Refunds still need your approval.' },
  ];
  if (items.every((i) => i.done)) return null;
  return (
    <Card title="Finish setting up" actions={<Link to="/app/integrations" className="link small">Open Integrations</Link>}>
      <ul className="stack" style={{ gap: 10 }}>
        {items.map((i) => (
          <li key={i.label} className="row" style={{ alignItems: 'flex-start', gap: 10 }}>
            <Badge tone={i.done ? 'good' : 'neutral'} dot>{i.done ? 'Done' : 'To do'}</Badge>
            <div>
              <div style={{ fontWeight: 500 }}>{i.label}</div>
              <div className="xs muted">{i.hint}</div>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function OverviewPage() {
  const { session } = useSession();
  const { data, error, loading, reload } = useQuery<Overview>('/api/metrics/overview', { poll: 8000 });
  const [creating, setCreating] = useState(false);
  const firstName = session!.account.name.split(' ')[0];

  return (
    <div className="page">
      <PageHeader
        title={session!.account.isDemo ? 'Overview' : `Welcome back, ${firstName}`}
        description="Live totals for this workspace. Metrics cover all records, not just recent ones."
        actions={
          <Button variant="primary" icon={Plus} onClick={() => setCreating(true)}>
            New ticket
          </Button>
        }
      />
      <NewTicketDialog open={creating} onClose={() => setCreating(false)} />
      <div style={{ marginBottom: 16 }}>
        <SetupChecklist />
      </div>
      {error && <ErrorState message={error} onRetry={reload} />}
      {loading && (
        <div className="metrics">
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="metric">
              <Skeleton width="50%" />
              <Skeleton width="35%" height={24} className="mt" />
            </div>
          ))}
        </div>
      )}
      {data && (
        <>
          <div className="metrics">
            <Metric icon={Inbox} label="Support tickets" value={num(data.tickets.total)} sub={`${num(data.tickets.total - data.tickets.resolved)} not resolved`} to="/app/inbox" />
            <Metric icon={CircleCheck} label="Resolved" value={num(data.tickets.resolved)} sub={data.tickets.total ? `${Math.round((data.tickets.resolved / data.tickets.total) * 100)}% of all tickets` : 'No tickets yet'} to="/app/inbox?status=RESOLVED" />
            <Metric icon={ShieldCheck} label="Pending approvals" value={num(data.approvals.pending)} sub={data.approvals.pending ? 'Waiting for an administrator' : 'Nothing waiting'} to="/app/approvals" />
            <Metric icon={Bot} label="Active agent runs" value={num(data.runs.active)} sub={`${num(data.runs.waitingApproval)} paused at approval`} to="/app/runs?status=RUNNING" />
            <Metric icon={XCircle} label="Failed runs" value={num(data.runs.failed)} sub={data.runs.failed ? 'Need review or retry' : 'None'} to="/app/runs?status=FAILED" />
            <Metric
              icon={Clock}
              label="Avg. time to resolution"
              value={data.resolution.averageSeconds === null ? '—' : duration(data.resolution.averageSeconds * 1000)}
              sub={data.resolution.sampleSize ? `Across ${num(data.resolution.sampleSize)} completed run${data.resolution.sampleSize === 1 ? '' : 's'}, incl. approval wait` : 'No completed runs yet'}
            />
            <Metric icon={CircleDollarSign} label="Refunded" value={money(data.refunds.totalCents)} sub={`${num(data.refunds.count)} successful refund${data.refunds.count === 1 ? '' : 's'}`} to="/app/orders?status=REFUNDED" />
            <Metric icon={AlertTriangle} label="Needs attention" value={num(data.tickets.needsAttention)} sub="Tickets the agent could not finish" to="/app/inbox?status=NEEDS_ATTENTION" />
          </div>

          <div className="grid-3" style={{ marginBottom: 16 }}>
            <Card title="Agent activity · last 14 days">
              <ActivityChart data={data.activity} />
            </Card>
            <Card title="Requires attention" padded={false}>
              {data.attention.pendingApprovals.length === 0 && data.attention.failedRuns.length === 0 ? (
                <EmptyState icon={CircleCheck} title="All clear" description="No pending approvals or failed runs." />
              ) : (
                <div>
                  {data.attention.pendingApprovals.map((a) => {
                    const amount = a.parameters.amountCents ?? a.parameters.refundCents ?? 0;
                    return (
                      <Link key={a.id} to="/app/approvals" className="list-item">
                        <ShieldCheck size={16} style={{ color: 'var(--warn)' }} aria-hidden />
                        <div className="grow">
                          <div className="truncate" style={{ fontWeight: 500 }}>
                            {a.action === 'REFUND' ? 'Refund' : 'Cancel'} {a.parameters.orderNumber}
                            {amount > 0 && ` · ${money(amount, a.parameters.currency)}`}
                          </div>
                          <div className="cell-secondary truncate">{a.run.ticket.customerEmail}</div>
                        </div>
                        <span className="xs subtle nowrap">{relative(a.createdAt)}</span>
                      </Link>
                    );
                  })}
                  {data.attention.failedRuns.map((r) => (
                    <Link key={r.id} to={`/app/runs/${r.id}`} className="list-item">
                      <XCircle size={16} style={{ color: 'var(--bad)' }} aria-hidden />
                      <div className="grow">
                        <div className="truncate" style={{ fontWeight: 500 }}>
                          Run failed: {r.ticket.subject}
                        </div>
                        <div className="cell-secondary truncate">{r.lastError}</div>
                      </div>
                    </Link>
                  ))}
                </div>
              )}
            </Card>
          </div>

          <Card
            title="Recent tickets"
            padded={false}
            actions={
              <Link to="/app/inbox" className="link small">
                Open inbox
              </Link>
            }
          >
            {data.recentTickets.length === 0 ? (
              <EmptyState
                icon={Inbox}
                title="No tickets yet"
                description="Connect your support Gmail in Integrations so customer emails arrive here automatically, or create a ticket to watch the agent work."
                action={
                  <Button variant="primary" icon={Plus} onClick={() => setCreating(true)}>
                    Create a ticket
                  </Button>
                }
              />
            ) : (
              data.recentTickets.map((t) => (
                <Link key={t.id} to={`/app/inbox/${t.id}`} className="list-item">
                  <Avatar name={t.customer?.name ?? t.customerEmail} />
                  <div className="grow">
                    <div className="truncate" style={{ fontWeight: 500 }}>
                      {t.subject}
                    </div>
                    <div className="cell-secondary truncate">
                      {t.customer?.name ?? t.customerEmail}
                      {t.intent && ` · ${t.intent.replace('_', ' ').toLowerCase()}`}
                    </div>
                  </div>
                  <StatusBadge status={t.status} />
                  <span className="xs subtle nowrap hide-sm" style={{ width: 64, textAlign: 'right' }}>
                    {relative(t.createdAt)}
                  </span>
                </Link>
              ))
            )}
          </Card>
          {session?.activeWorkspace?.isDemo && data.tickets.total > 0 && data.refunds.count === 0 && data.approvals.pending === 0 && (
            <p className="muted small" style={{ marginTop: 12 }}>
              <Badge tone="info">Tip</Badge> Ask for a refund on a delivered order (for example NS-1002) to see the approval workflow.
            </p>
          )}
        </>
      )}
    </div>
  );
}
