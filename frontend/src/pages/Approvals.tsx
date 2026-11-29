import { Check, CircleCheck, CircleX, RotateCcw, ShieldCheck, X } from 'lucide-react';
import { useState } from 'react';
import { api, errorText, type ApprovalListItem, type Page } from '../lib/api.ts';
import { dateOnly, dateTime, money, relative } from '../lib/format.ts';
import { useQuery } from '../lib/hooks.ts';
import { Link } from '../lib/router.tsx';
import { useSession } from '../lib/session.tsx';
import { OrderSourceBadge } from './Orders.tsx';
import { Avatar, Badge, Button, Callout, Card, ConfirmDialog, DefinitionList, EmptyState, ErrorState, Field, JsonView, PageHeader, Pagination, Segmented, SkeletonRows, StatusBadge, Textarea, useToast } from '../lib/ui.tsx';

const FILTERS = [
  ['PENDING', 'Pending'],
  ['EXECUTED', 'Executed'],
  ['REJECTED', 'Rejected'],
  ['FAILED', 'Failed'],
  ['', 'All'],
] as const;

function Policy({ label, result }: { label: string; result: { eligible?: boolean; reason?: string; code?: string } | null }) {
  if (!result) return null;
  const ok = result.eligible === true;
  return (
    <div className={ok ? 'policy policy-ok' : 'policy policy-no'}>
      {ok ? <CircleCheck size={14} aria-hidden style={{ flexShrink: 0, marginTop: 2 }} /> : <CircleX size={14} aria-hidden style={{ flexShrink: 0, marginTop: 2 }} />}
      <div>
        <strong>
          {label}: {ok ? 'passes' : 'does not pass'}
        </strong>
        <p>{result.reason}</p>
      </div>
    </div>
  );
}

const MODE: Record<string, { label: string; tone: 'neutral' | 'info' | 'warn' | 'bad'; text: string }> = {
  simulated: { label: 'Simulated payment', tone: 'neutral', text: 'a simulated refund (no money moves)' },
  stripe_test: { label: 'Stripe test mode', tone: 'info', text: 'Stripe test mode (no real money)' },
  shopify_test: { label: 'Shopify test order', tone: 'info', text: 'Shopify, on a test order (no real money)' },
  shopify_live: { label: 'LIVE · real money', tone: 'bad', text: 'Shopify, moving REAL money back to the customer' },
};

function ApprovalCard({ a, isAdmin, onDecided }: { a: ApprovalListItem; isAdmin: boolean; onDecided: () => void }) {
  const toast = useToast();
  const [decision, setDecision] = useState<'APPROVE' | 'REJECT' | 'RETRY' | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const amount = a.parameters.amountCents ?? a.parameters.refundCents ?? 0;
  const currency = a.parameters.currency;
  const customer = a.run.ticket.customer;
  const actionLabel = a.action === 'REFUND' ? 'Full refund' : amount > 0 ? 'Cancel order and refund payment' : 'Cancel order';

  const RETRY_RESULT: Record<string, { tone: 'good' | 'info'; title: string; description: string }> = {
    already_refunded: { tone: 'good', title: 'Refund found at the provider', description: 'The refund had already gone through. It is now recorded and the customer is notified; nothing was sent again.' },
    provider_pending: { tone: 'info', title: 'Refund is pending at the provider', description: 'The provider already has this refund. OpsDesk will confirm it once it settles; nothing was sent again.' },
    retry_queued: { tone: 'info', title: 'Retry queued', description: 'The provider had no record of this refund. OpsDesk will submit it once, with the same approved parameters.' },
  };

  const decide = async () => {
    if (!decision) return;
    setBusy(true);
    if (decision === 'RETRY') {
      try {
        const r = await api<{ status: string }>(`/api/approvals/${a.id}/retry`, { method: 'POST', body: { parametersDigest: a.parametersDigest, ...(note.trim() && { note: note.trim() }) } });
        toast(RETRY_RESULT[r.status] ?? { tone: 'info', title: 'Retry requested', description: '' });
        setDecision(null);
        setNote('');
        onDecided();
      } catch (e) {
        toast({ tone: 'bad', title: 'Retry refused', description: errorText(e) });
      } finally {
        setBusy(false);
      }
      return;
    }
    try {
      // The digest of the parameters shown here is sent back; the server refuses if anything changed.
      await api(`/api/approvals/${a.id}/decision`, { method: 'POST', body: { decision, parametersDigest: a.parametersDigest, ...(note.trim() && { note: note.trim() }) } });
      toast(
        decision === 'APPROVE'
          ? { tone: 'good', title: 'Approved', description: 'OpsDesk will execute the action and the agent will reply to the customer.' }
          : { tone: 'info', title: 'Rejected', description: 'The agent will let the customer know.' },
      );
      setDecision(null);
      setNote('');
      onDecided();
    } catch (e) {
      toast({ tone: 'bad', title: 'Decision not recorded', description: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="approval-card" aria-labelledby={`appr-${a.id}`}>
      <div className="stack" style={{ gap: 14 }}>
        <div className="row-between wrap">
          <div>
            <p className="xs subtle">{actionLabel}</p>
            <h2 id={`appr-${a.id}`} className="approval-amount">
              {amount > 0 ? money(amount, currency) : 'No payment refund'}{' '}
              <span className="muted" style={{ fontSize: 15, fontWeight: 500 }}>
                · {a.parameters.orderNumber}
              </span>
            </h2>
          </div>
          <div className="row wrap" style={{ gap: 6 }}>
            {a.execution && amount > 0 && <Badge tone={MODE[a.execution.mode]?.tone ?? 'neutral'} dot>{MODE[a.execution.mode]?.label ?? a.execution.mode}</Badge>}
            {a.refund && <Badge tone={a.refund.status === 'SUCCEEDED' ? 'good' : a.refund.status === 'FAILED' ? 'bad' : 'warn'}>Refund {a.refund.status === 'SUCCEEDED' ? 'confirmed' : a.refund.status === 'PROCESSING' ? 'pending at provider' : a.refund.status === 'UNKNOWN' ? 'outcome being checked' : a.refund.status.toLowerCase()}</Badge>}
            <StatusBadge status={a.status} />
          </div>
        </div>
        {a.status === 'PENDING' && a.execution && !a.execution.allowed && <Callout tone="warn" title="This refund cannot be executed">{a.execution.reason}</Callout>}
        {a.status === 'PENDING' && a.expired && <Callout tone="warn" title="This request is more than 72 hours old">Reject it; the agent will re-check the order if the customer writes again.</Callout>}
        <div className="grid-2" style={{ gap: 12 }}>
          <div className="stack" style={{ gap: 8 }}>
            <div className="row">
              <Avatar name={customer?.name ?? a.run.ticket.customerEmail} />
              <div style={{ minWidth: 0 }}>
                {customer ? (
                  <Link to={`/app/customers/${customer.id}`} className="link truncate" style={{ display: 'block', fontWeight: 500 }}>
                    {customer.name}
                  </Link>
                ) : (
                  <span style={{ fontWeight: 500 }}>{a.run.ticket.customerEmail}</span>
                )}
                <div className="xs subtle truncate">{a.run.ticket.customerEmail}</div>
                {a.run.ticket.identity && (
                  <div className="xs" style={{ marginTop: 2, color: a.run.ticket.identity === 'UNVERIFIED' ? 'var(--warn)' : 'var(--good)' }}>
                    {a.run.ticket.identity === 'VERIFIED_EMAIL' ? 'Sender verified by Gmail' : a.run.ticket.identity === 'OPERATOR_VERIFIED' ? 'Verified by your team' : a.run.ticket.identity === 'SAMPLE' ? 'Sample customer' : 'Identity not verified'}
                  </div>
                )}
              </div>
            </div>
            {a.order && (
              <DefinitionList
                items={[
                  ['Order', <span key="o" className="row" style={{ gap: 6 }}><Link className="link mono" to={`/app/orders/${a.order.id}`}>{a.order.externalName ?? a.order.number}</Link><OrderSourceBadge order={a.order} /></span>],
                  ['Items', a.order.items.map((i) => `${i.qty}× ${i.name}`).join(', ')],
                  ['Order status', <StatusBadge key="s" status={a.order.status} />],
                  ['Placed', dateOnly(a.order.placedAt)],
                  ...(a.order.deliveredAt ? [['Delivered', dateOnly(a.order.deliveredAt)] as [string, string]] : []),
                ]}
              />
            )}
          </div>
          <div className="stack" style={{ gap: 8 }}>
            <Policy label="Policy at request time" result={a.policyAtRequest} />
            {a.status === 'PENDING' && <Policy label={a.action === 'REFUND' ? 'Refund policy now' : 'Cancellation policy now'} result={a.policyNow} />}
            {a.agentReason && (
              <div>
                <div className="json-label">Agent&apos;s explanation</div>
                <p className="small">{a.agentReason}</p>
              </div>
            )}
          </div>
        </div>
        <div>
          <div className="json-label">Customer wrote</div>
          <div className="quote">{a.run.ticket.body}</div>
        </div>
      </div>
      <div className="stack" style={{ gap: 10 }}>
        <p className="xs subtle">
          Requested {relative(a.createdAt)} ·{' '}
          <Link to={`/app/runs/${a.runId}`} className="link">
            View run
          </Link>
        </p>
        {a.status === 'PENDING' ? (
          isAdmin ? (
            <>
              <Button variant="primary" icon={Check} onClick={() => setDecision('APPROVE')} disabled={Boolean(a.expired || (a.execution && !a.execution.allowed && amount > 0))}>
                Approve {amount > 0 ? money(amount, currency) : ''}
              </Button>
              <Button variant="danger-soft" icon={X} onClick={() => setDecision('REJECT')}>
                Reject
              </Button>
              {a.policyNow && !a.policyNow.eligible && <Callout tone="warn">The policy check no longer passes. If approved, execution will be refused.</Callout>}
            </>
          ) : (
            <Callout tone="info">Only administrators can approve or reject.</Callout>
          )
        ) : (
          <DefinitionList
            items={[
              ['Decided by', a.decidedBy?.name ?? '—'],
              ['Decided', a.decidedAt ? dateTime(a.decidedAt) : '—'],
              ...(a.executedAt ? [['Executed', dateTime(a.executedAt)] as [string, string]] : []),
            ]}
          />
        )}
        {a.decisionNote && <p className="small muted">Note: “{a.decisionNote}”</p>}
        {a.error && <Callout tone="bad">{a.error}</Callout>}
        {a.status === 'FAILED' && amount > 0 && isAdmin && (
          <Button icon={RotateCcw} onClick={() => setDecision('RETRY')}>
            Check provider and retry
          </Button>
        )}
      </div>
      <ConfirmDialog
        open={decision !== null}
        onClose={() => setDecision(null)}
        onConfirm={decide}
        busy={busy}
        tone={decision === 'REJECT' ? 'danger' : 'primary'}
        title={decision === 'RETRY' ? `Retry the refund of ${a.parameters.orderNumber}?` : decision === 'APPROVE' ? `Approve ${a.action === 'REFUND' ? 'refund' : 'cancellation'} of ${a.parameters.orderNumber}?` : `Reject this ${a.action === 'REFUND' ? 'refund' : 'cancellation'}?`}
        description={
          decision === 'RETRY'
            ? `OpsDesk first asks the payment provider whether this refund already exists. If it does, it is recorded and nothing is sent again. Only if the provider has no record, the refundable balance is unchanged and the policy still passes will OpsDesk submit a refund of exactly ${money(amount, currency)} once.`
            : decision === 'APPROVE'
            ? amount > 0
              ? `OpsDesk will issue a refund of exactly ${money(amount, currency)} through ${a.execution ? MODE[a.execution.mode]?.text ?? 'the payment provider' : 'the payment provider'}. OpsDesk re-checks the policy and the refundable balance first. The customer is only told it succeeded once the provider confirms. This cannot be undone from OpsDesk.`
              : 'OpsDesk will cancel the order.'
            : 'Nothing will be refunded or cancelled. The agent will tell the customer the request was not approved.'
        }
        confirmLabel={decision === 'RETRY' ? 'Check and retry' : decision === 'APPROVE' ? 'Approve and execute' : 'Reject request'}
      >
        <JsonView label="Exact parameters you are deciding on" value={a.parameters} />
        <Field label="Note (optional)" htmlFor={`note-${a.id}`} hint="Saved in the audit log.">
          <Textarea id={`note-${a.id}`} rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} />
        </Field>
      </ConfirmDialog>
    </article>
  );
}

export function ApprovalsPage() {
  const { session } = useSession();
  const isAdmin = session!.activeWorkspace!.role === 'ADMIN';
  const [status, setStatus] = useState<string>('PENDING');
  const [page, setPage] = useState(1);
  const { data, error, loading, reload } = useQuery<Page<ApprovalListItem>>(`/api/approvals?pageSize=10&page=${page}${status ? `&status=${status}` : ''}`, { poll: 5000 });
  const all = data ? Object.values(data.statusCounts ?? {}).reduce((a, b) => a + b, 0) : undefined;
  return (
    <div className="page">
      <PageHeader
        title="Approvals"
        description="Sensitive actions proposed by the agent. Nothing is refunded or cancelled until an administrator approves the exact parameters."
      />
      <div className="toolbar">
        <Segmented
          label="Filter approvals"
          value={status}
          onChange={(v) => {
            setStatus(v);
            setPage(1);
          }}
          options={FILTERS.map(([v, l]) => ({ value: v, label: l, count: v ? (data?.statusCounts?.[v] ?? 0) : all }))}
        />
      </div>
      <Card padded={false}>
        {error && <ErrorState message={error} onRetry={reload} />}
        {loading && <SkeletonRows rows={4} />}
        {data?.items.length === 0 && (
          <EmptyState
            icon={ShieldCheck}
            title={status === 'PENDING' ? 'No approvals waiting' : 'Nothing here'}
            description={status === 'PENDING' ? 'When the agent proposes a refund or cancellation, it will appear here for review.' : 'No approval requests match this filter.'}
          />
        )}
        {data?.items.map((a) => <ApprovalCard key={a.id} a={a} isAdmin={isAdmin} onDecided={reload} />)}
        {data && data.total > data.pageSize && <Pagination page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />}
      </Card>
    </div>
  );
}
