import { Bot, ChevronDown, ChevronRight, Cog, ScrollText, UserRound, Users, type LucideIcon } from 'lucide-react';
import { Fragment, useState } from 'react';
import type { AuditEvent, Page } from '../lib/api.ts';
import { dateTimeSeconds } from '../lib/format.ts';
import { useDebounced, useQuery } from '../lib/hooks.ts';
import { Link } from '../lib/router.tsx';
import { Badge, Card, EmptyState, ErrorState, JsonView, PageHeader, Pagination, SearchInput, Select, SkeletonRows } from '../lib/ui.tsx';

const CATEGORIES = ['', 'ticket', 'run', 'agent', 'tool', 'approval', 'refund', 'order', 'workspace', 'integration', 'dispatch'];
const ACTORS: [string, string][] = [
  ['', 'All actors'],
  ['USER', 'Team members'],
  ['AGENT', 'AI agent'],
  ['SYSTEM', 'System'],
  ['CUSTOMER', 'Customers'],
];
const ACTOR_ICON: Record<string, LucideIcon> = { USER: UserRound, AGENT: Bot, SYSTEM: Cog, CUSTOMER: Users };

function tone(action: string) {
  if (/denied|failed|tamper/.test(action)) return 'bad' as const;
  if (/approved|executed|completed|succeeded|cancelled/.test(action)) return 'good' as const;
  if (/waiting|requested|paused|retry/.test(action)) return 'warn' as const;
  return 'neutral' as const;
}

export function AuditPage() {
  const [q, setQ] = useState('');
  const [category, setCategory] = useState('');
  const [actorType, setActorType] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const dq = useDebounced(q);
  const params = new URLSearchParams({ page: String(page), pageSize: '50', ...(dq && { q: dq }), ...(category && { category }), ...(actorType && { actorType }) });
  const { data, error, loading, reload } = useQuery<Page<AuditEvent>>(`/api/audit-events?${params}`, { poll: 10_000 });
  const reset = () => setPage(1);
  return (
    <div className="page">
      <PageHeader title="Audit log" description="Append-only record of every tool call, approval, state change and setting update in this workspace." />
      <div className="toolbar">
        <SearchInput value={q} onChange={(v) => { setQ(v); reset(); }} placeholder="Search action, or paste a run / ticket id" label="Search audit log" />
        <Select aria-label="Event category" value={category} onChange={(e) => { setCategory(e.target.value); reset(); }} style={{ width: 170 }}>
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>{c ? `${c[0]!.toUpperCase()}${c.slice(1)} events` : 'All events'}</option>
          ))}
        </Select>
        <Select aria-label="Actor" value={actorType} onChange={(e) => { setActorType(e.target.value); reset(); }} style={{ width: 160 }}>
          {ACTORS.map(([v, l]) => (
            <option key={v} value={v}>{l}</option>
          ))}
        </Select>
        {data && <span className="muted small">{data.total.toLocaleString()} events</span>}
      </div>
      <Card padded={false}>
        {error && <ErrorState message={error} onRetry={reload} />}
        {loading && <SkeletonRows rows={10} />}
        {data?.items.length === 0 && <EmptyState icon={ScrollText} title="No events match" description="Adjust the filters or search." />}
        {data && data.items.length > 0 && (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th style={{ width: 28 }} aria-label="Expand" />
                    <th>Time</th>
                    <th>Actor</th>
                    <th>Event</th>
                    <th className="hide-sm">Reference</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((e) => {
                    const Icon = ACTOR_ICON[e.actorType] ?? Cog;
                    const expanded = open === e.id;
                    const hasData = Object.keys(e.data ?? {}).length > 0;
                    return (
                      <Fragment key={e.id}>
                        <tr className={hasData ? 'clickable' : undefined} onClick={() => hasData && setOpen(expanded ? null : e.id)}>
                          <td>
                            {hasData && (
                              <button type="button" className="icon-btn" style={{ width: 22, height: 22 }} aria-expanded={expanded} aria-label={expanded ? 'Hide details' : 'Show details'} onClick={(ev) => { ev.stopPropagation(); setOpen(expanded ? null : e.id); }}>
                                {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                              </button>
                            )}
                          </td>
                          <td className="nowrap subtle tabular">{dateTimeSeconds(e.createdAt)}</td>
                          <td>
                            <span className="row" style={{ gap: 6 }}>
                              <Icon size={13} aria-hidden className="subtle" />
                              <span className="small">{e.actorType === 'USER' ? (e.actorName ?? 'Team member') : e.actorType === 'CUSTOMER' ? (e.actorId ?? 'Customer') : e.actorType === 'AGENT' ? 'AI agent' : 'System'}</span>
                            </span>
                          </td>
                          <td>
                            <Badge tone={tone(e.action)}>
                              <span className="mono">{e.action}</span>
                            </Badge>
                          </td>
                          <td className="hide-sm small">
                            {e.runId ? (
                              <Link to={`/app/runs/${e.runId}`} className="link mono" onClick={(ev) => ev.stopPropagation()}>run …{e.runId.slice(-8)}</Link>
                            ) : e.ticketId ? (
                              <Link to={`/app/inbox/${e.ticketId}`} className="link mono" onClick={(ev) => ev.stopPropagation()}>ticket …{e.ticketId.slice(-8)}</Link>
                            ) : (
                              <span className="subtle">—</span>
                            )}
                          </td>
                        </tr>
                        {expanded && (
                          <tr>
                            <td />
                            <td colSpan={4} style={{ paddingTop: 0 }}>
                              <JsonView value={e.data} />
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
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
