import {
  ArrowLeft,
  Bot,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleX,
  Clock,
  Flag,
  Hand,
  Play,
  RefreshCw,
  Repeat,
  ShieldCheck,
  Sparkles,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { useState } from 'react';
import { api, errorText, type AuditEvent, type Page, type RunDetail, type RunListItem, type ToolExecution } from '../lib/api.ts';
import { dateTime, duration, humanize, money, relative, timeWithSeconds, toolAction, toolLabel } from '../lib/format.ts';
import { useDebounced, useQuery } from '../lib/hooks.ts';
import { Link, navigate, setQuery, useLocation } from '../lib/router.tsx';
import { useSession } from '../lib/session.tsx';
import {
  Badge,
  Button,
  Callout,
  Card,
  ConfirmDialog,
  cx,
  DefinitionList,
  EmptyState,
  ErrorState,
  JsonView,
  PageHeader,
  Pagination,
  SearchInput,
  Segmented,
  Skeleton,
  SkeletonRows,
  StatusBadge,
  useToast,
} from '../lib/ui.tsx';

const FILTERS = [
  ['', 'All'],
  ['RUNNING', 'Running'],
  ['QUEUED', 'Queued'],
  ['WAITING_APPROVAL', 'Awaiting approval'],
  ['COMPLETED', 'Completed'],
  ['FAILED', 'Failed'],
] as const;

export function ProviderBadge({ provider, model }: { provider: string; model: string }) {
  return provider === 'mock' ? <Badge>Simulated AI</Badge> : <Badge tone="accent">{`${provider === 'openrouter' ? 'OpenRouter' : 'OpenAI'} · ${model}`}</Badge>;
}

export function RunsPage() {
  const { search } = useLocation();
  const status = search.get('status') ?? '';
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const dq = useDebounced(q);
  const params = new URLSearchParams({ page: String(page), ...(status && { status }), ...(dq && { q: dq }) });
  const { data, error, loading, reload } = useQuery<Page<RunListItem>>(`/api/runs?${params}`, { poll: 5000 });
  const total = data ? Object.values(data.statusCounts ?? {}).reduce((a, b) => a + b, 0) : undefined;

  return (
    <div className="page">
      <PageHeader title="Agent runs" description="Every execution of the agent, with the tools it called and where it paused for a human." />
      <div className="toolbar">
        <Segmented
          label="Filter by status"
          value={status}
          onChange={(v) => {
            setPage(1);
            setQuery({ status: v || undefined });
          }}
          options={FILTERS.map(([v, l]) => ({ value: v, label: l, count: v ? (data?.statusCounts?.[v] ?? 0) : total }))}
        />
        <SearchInput value={q} onChange={(v) => { setQ(v); setPage(1); }} placeholder="Search ticket, email or run id" label="Search runs" />
      </div>
      <Card padded={false}>
        {error && <ErrorState message={error} onRetry={reload} />}
        {loading && <SkeletonRows />}
        {data?.items.length === 0 && <EmptyState icon={Bot} title={status || dq ? 'No runs match' : 'No agent runs yet'} description={status || dq ? 'Try another filter.' : 'Runs start automatically when a ticket arrives.'} />}
        {data && data.items.length > 0 && (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Ticket</th>
                    <th>Status</th>
                    <th className="hide-sm">Engine</th>
                    <th className="num hide-sm">Steps</th>
                    <th className="num hide-sm">Tools</th>
                    <th className="num hide-sm">Attempts</th>
                    <th className="num">Duration</th>
                    <th className="hide-sm">Started</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((r) => (
                    <tr key={r.id} className="clickable" tabIndex={0} onClick={() => navigate(`/app/runs/${r.id}`)} onKeyDown={(e) => e.key === 'Enter' && navigate(`/app/runs/${r.id}`)}>
                      <td style={{ maxWidth: 320 }}>
                        <div className="cell-primary truncate">{r.ticket.subject}</div>
                        <div className="cell-secondary truncate">{r.ticket.customerEmail}</div>
                      </td>
                      <td>
                        <StatusBadge status={r.status} />
                      </td>
                      <td className="hide-sm">
                        <ProviderBadge provider={r.aiProvider} model={r.model} />
                      </td>
                      <td className="num hide-sm">
                        {r.steps}/{r.maxSteps}
                      </td>
                      <td className="num hide-sm">{r._count.tools}</td>
                      <td className="num hide-sm">{r.attempts}</td>
                      <td className="num">{r.durationMs === null ? <span className="subtle">—</span> : duration(r.durationMs)}</td>
                      <td className="hide-sm subtle nowrap">{relative(r.createdAt)}</td>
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

// ---- Run detail ----------------------------------------------------------------------------

type TimelineItem =
  | { kind: 'tool'; at: string; tool: ToolExecution }
  | { kind: 'event'; at: string; event: AuditEvent }
  | { kind: 'approval'; at: string; approval: RunDetail['approvals'][number] };

const EVENT_META: Record<string, { icon: LucideIcon; tone?: string; title: (e: AuditEvent) => string }> = {
  'run.queued': { icon: Clock, title: () => 'Run queued' },
  'run.started': { icon: Play, title: (e) => `Execution started (attempt ${(e.data as { attempt?: number }).attempt ?? 1})` },
  'run.waiting_approval': { icon: Hand, tone: 'warn', title: () => 'Paused for human approval' },
  'run.resumed': { icon: Play, title: () => 'Resumed after decision' },
  'run.completed': { icon: CircleCheck, tone: 'good', title: () => 'Run completed' },
  'run.failed': { icon: CircleX, tone: 'bad', title: () => 'Run failed' },
  'run.retry_scheduled': { icon: Repeat, tone: 'warn', title: () => 'Attempt failed — retry scheduled' },
  'run.retry_requested': { icon: RefreshCw, title: () => 'Retry requested by an administrator' },
  'run.recovered': { icon: RefreshCw, tone: 'warn', title: () => 'Recovered after a worker stopped responding' },
  'run.redispatched': { icon: RefreshCw, title: () => 'Re-dispatched to the queue' },
  'run.paused': { icon: Hand, tone: 'bad', title: () => 'Stopped by emergency stop' },
  'refund.executed': { icon: CircleCheck, tone: 'good', title: () => 'Refund executed by OpsDesk' },
  'order.cancelled': { icon: CircleCheck, tone: 'good', title: () => 'Order cancelled by OpsDesk' },
  'approval.approved': { icon: ShieldCheck, tone: 'good', title: () => 'Approved by administrator' },
  'approval.rejected': { icon: ShieldCheck, tone: 'bad', title: () => 'Rejected by administrator' },
  'approval.tamper_detected': { icon: CircleX, tone: 'bad', title: () => 'Parameter tampering detected — execution refused' },
  'approval.execution_failed': { icon: CircleX, tone: 'bad', title: () => 'Approved action could not be executed' },
  'dispatch.failed': { icon: CircleX, tone: 'warn', title: () => 'Queue dispatch failed (will be recovered)' },
};

function ToolItem({ tool }: { tool: ToolExecution }) {
  const [open, setOpen] = useState(tool.status !== 'SUCCEEDED');
  const tone = tool.status === 'SUCCEEDED' ? 'tool' : 'bad';
  return (
    <li className="tl-item">
      <span className={cx('tl-icon', tone)} aria-hidden>
        <Wrench size={13} />
      </span>
      <div className="tl-content">
        <div className="tl-head">
          <span className="tl-title">{toolLabel[tool.name] ?? 'Unknown tool'}</span>
          <code className="subtle">{tool.name}</code>
          {tool.status !== 'SUCCEEDED' && <StatusBadge status={tool.status} />}
          <span className="tl-time">
            {timeWithSeconds(tool.createdAt)} · {tool.durationMs} ms
          </span>
        </div>
        {tool.error && <div className="small" style={{ color: 'var(--bad)', marginTop: 2 }}>{tool.error}</div>}
        <button type="button" className="tl-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />} MCP input and output
        </button>
        {open && (
          <div className="tl-detail">
            <JsonView label="Input" value={tool.input} />
            {tool.error ? <JsonView label="Error" value={{ status: tool.status, error: tool.error }} /> : <JsonView label="Output" value={tool.output} />}
          </div>
        )}
      </div>
    </li>
  );
}

function EventItem({ event }: { event: AuditEvent }) {
  const [open, setOpen] = useState(false);
  if (event.action === 'agent.step') {
    // Structured decision record: which tools the model chose (not its hidden reasoning).
    const d = event.data as { step?: number; toolCalls?: string[]; content?: string | null };
    const final = !d.toolCalls?.length;
    return (
      <li className="tl-item">
        <span className="tl-icon" aria-hidden>
          <Sparkles size={13} />
        </span>
        <div className="tl-content">
          <div className="tl-head">
            <span className="tl-title">
              Step {d.step}: {final ? 'Finished' : `Decided to ${d.toolCalls!.map((t) => toolAction[t] ?? `call ${t}`).join(', then ')}`}
            </span>
            <span className="tl-time">{timeWithSeconds(event.createdAt)}</span>
          </div>
          {final && d.content && <div className="small muted">{d.content}</div>}
        </div>
      </li>
    );
  }
  const meta = EVENT_META[event.action] ?? { icon: Flag, title: () => humanize(event.action.replace('.', ' ')) };
  const Icon = meta.icon;
  const hasData = Object.keys(event.data ?? {}).length > 0;
  const err = (event.data as { error?: string }).error;
  return (
    <li className="tl-item">
      <span className={cx('tl-icon', meta.tone)} aria-hidden>
        <Icon size={13} />
      </span>
      <div className="tl-content">
        <div className="tl-head">
          <span className="tl-title">{meta.title(event)}</span>
          {event.actorType === 'USER' && event.actorName && <span className="subtle small">by {event.actorName}</span>}
          <span className="tl-time">{timeWithSeconds(event.createdAt)}</span>
        </div>
        {err && <div className="small" style={{ color: 'var(--bad)' }}>{err}</div>}
        {hasData && (
          <>
            <button type="button" className="tl-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Details
            </button>
            {open && <JsonView value={event.data} />}
          </>
        )}
      </div>
    </li>
  );
}

function Checkpoint({ approval: a }: { approval: RunDetail['approvals'][number] }) {
  const amount = a.parameters.amountCents ?? a.parameters.refundCents ?? 0;
  return (
    <li className="checkpoint">
      <div className="row-between wrap">
        <div className="row">
          <ShieldCheck size={15} style={{ color: 'var(--warn)' }} aria-hidden />
          <strong>
            Approval checkpoint: {a.action === 'REFUND' ? 'refund' : 'cancel'} {a.parameters.orderNumber}
            {amount > 0 && ` · ${money(amount, a.parameters.currency)}`}
          </strong>
        </div>
        <StatusBadge status={a.status} />
      </div>
      {a.agentReason && <p className="small muted" style={{ marginTop: 6 }}>Agent: “{a.agentReason}”</p>}
      <p className="xs subtle" style={{ marginTop: 6 }}>
        Bound to parameter digest <span className="mono">{a.parametersDigest.slice(0, 16)}…</span>
        {a.decidedBy && ` · decided by ${a.decidedBy.name}`}
        {a.decisionNote && ` · “${a.decisionNote}”`}
      </p>
      {a.error && <p className="small" style={{ color: 'var(--bad)', marginTop: 4 }}>{a.error}</p>}
      {a.status === 'PENDING' && (
        <Link to="/app/approvals" className="link small" style={{ display: 'inline-block', marginTop: 6 }}>
          Review in approval center →
        </Link>
      )}
    </li>
  );
}

export function RunDetailPage({ id }: { id: string }) {
  const { session } = useSession();
  const toast = useToast();
  const { data: run, error, loading, reload } = useQuery<RunDetail>(`/api/runs/${id}`, { poll: 3000 });
  const [confirmRetry, setConfirmRetry] = useState(false);
  const [busy, setBusy] = useState(false);
  const isAdmin = session!.activeWorkspace!.role === 'ADMIN';

  if (error) return <div className="page"><ErrorState message={error} onRetry={reload} /></div>;
  if (loading || !run)
    return (
      <div className="page stack">
        <Skeleton width="30%" height={22} />
        <Skeleton height={120} />
      </div>
    );

  const items: TimelineItem[] = [
    ...run.tools.map((t) => ({ kind: 'tool' as const, at: t.createdAt, tool: t })),
    ...run.events.filter((e) => !e.action.startsWith('tool.') && e.action !== 'approval.requested').map((e) => ({ kind: 'event' as const, at: e.createdAt, event: e })),
    ...run.approvals.map((a) => ({ kind: 'approval' as const, at: a.createdAt, approval: a })),
  ].sort((a, b) => a.at.localeCompare(b.at) || (a.kind === 'event' && (a as { event: AuditEvent }).event.action === 'run.queued' ? -1 : 0));
  const failedTools = run.tools.filter((t) => t.status !== 'SUCCEEDED').length;
  const approvalWaitMs = run.approvals.reduce((s, a) => s + (a.decidedAt ? new Date(a.decidedAt).getTime() - new Date(a.createdAt).getTime() : 0), 0);

  const retry = async () => {
    setBusy(true);
    try {
      await api(`/api/runs/${run.id}/retry`, { method: 'POST' });
      toast({ tone: 'good', title: 'Run re-queued' });
      setConfirmRetry(false);
      void reload();
    } catch (e) {
      toast({ tone: 'bad', title: 'Could not retry', description: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page">
      <Link to="/app/runs" className="back-link">
        <ArrowLeft size={14} /> Agent runs
      </Link>
      <PageHeader
        title={run.ticket.subject}
        description={
          <span className="row wrap" style={{ gap: 8 }}>
            <StatusBadge status={run.status} />
            <ProviderBadge provider={run.aiProvider} model={run.model} />
            <span className="mono xs subtle">{run.id}</span>
          </span>
        }
        actions={
          <>
            <Link to={`/app/inbox/${run.ticket.id}`}>
              <Button>Open conversation</Button>
            </Link>
            {run.status === 'FAILED' && isAdmin && (
              <Button variant="primary" icon={RefreshCw} onClick={() => setConfirmRetry(true)}>
                Retry run
              </Button>
            )}
          </>
        }
      />
      <ConfirmDialog
        open={confirmRetry}
        onClose={() => setConfirmRetry(false)}
        onConfirm={retry}
        busy={busy}
        title="Retry this run?"
        description="The agent resumes from where it stopped. Tools that already ran are not repeated, and any refund already executed will not be issued again."
        confirmLabel="Retry run"
      />
      <div className="metrics">
        <div className="metric">
          <div className="metric-label">Total duration</div>
          <div className="metric-value">{run.durationMs === null ? (run.status === 'FAILED' ? '—' : 'In progress') : duration(run.durationMs)}</div>
          <div className="metric-sub">{approvalWaitMs ? `Includes ${duration(approvalWaitMs)} waiting for approval` : `Created ${dateTime(run.createdAt)}`}</div>
        </div>
        <div className="metric">
          <div className="metric-label">Steps</div>
          <div className="metric-value">
            {run.steps}
            <span className="subtle" style={{ fontSize: 15 }}> / {run.maxSteps}</span>
          </div>
          <div className="metric-sub">Model decisions used</div>
        </div>
        <div className="metric">
          <div className="metric-label">Tool calls</div>
          <div className="metric-value">{run.tools.length}</div>
          <div className="metric-sub">{failedTools ? `${failedTools} denied or failed` : 'All succeeded'}</div>
        </div>
        <div className="metric">
          <div className="metric-label">Attempts</div>
          <div className="metric-value">{run.attempts}</div>
          <div className="metric-sub">{run.attempts > 1 ? 'Includes resumes and retries' : 'Single attempt'}</div>
        </div>
      </div>
      {run.lastError && (
        <div style={{ marginBottom: 16 }}>
          <Callout tone={run.status === 'FAILED' ? 'bad' : 'warn'} title={run.status === 'FAILED' ? 'Failure details' : 'Last error (recovered)'}>
            {run.lastError}
          </Callout>
        </div>
      )}
      <div className="grid-3">
        <Card title="Execution timeline">
          <ol className="timeline">
            {items.map((it) =>
              it.kind === 'tool' ? <ToolItem key={it.tool.id} tool={it.tool} /> : it.kind === 'approval' ? <Checkpoint key={it.approval.id} approval={it.approval} /> : <EventItem key={it.event.id} event={it.event} />,
            )}
          </ol>
          <p className="xs subtle" style={{ marginTop: 12 }}>
            Shows recorded tool calls, decisions and state changes. The model&apos;s private reasoning is not stored or displayed.
          </p>
        </Card>
        <div className="stack">
          <Card title="Internal summary">
            {run.summary ? <p className="small">{run.summary}</p> : <p className="small muted">{run.status === 'COMPLETED' ? 'No summary recorded.' : 'Available when the run finishes.'}</p>}
            <p className="xs subtle" style={{ marginTop: 8 }}>Written by the agent for your team. Customers only receive the replies listed under Details.</p>
          </Card>
          <Card title="Details">
            <DefinitionList
              items={[
                ['Customer', run.ticket.customer ? <Link className="link" to={`/app/customers/${run.ticket.customer.id}`}>{run.ticket.customer.name}</Link> : run.ticket.customerEmail],
                ['Intent', run.ticket.intent ? humanize(run.ticket.intent) : '—'],
                ['Started', run.startedAt ? dateTime(run.startedAt) : '—'],
                ['Finished', run.completedAt ? dateTime(run.completedAt) : '—'],
                ['Replies', run.emails.length === 0 ? 'None' : run.emails.map((e) => (e.status === 'SENT' ? 'sent via Gmail' : e.status === 'SIMULATED' || e.provider === 'mock' ? 'simulated (not sent)' : e.status === 'FAILED' ? 'not sent' : e.status === 'UNKNOWN' ? 'checking delivery' : 'queued')).join(', ')],
              ]}
            />
          </Card>
          <Card title="Customer message">
            <div className="quote">{run.ticket.body}</div>
          </Card>
        </div>
      </div>
    </div>
  );
}
