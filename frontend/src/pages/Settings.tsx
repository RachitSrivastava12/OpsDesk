import { Copy, LogOut, Monitor, OctagonPause, Play, Trash2, UserPlus } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api, errorText, type Session, type WorkspaceSettings } from '../lib/api.ts';
import { dateTime, relative } from '../lib/format.ts';
import { useQuery } from '../lib/hooks.ts';
import { navigate, setQuery, useLocation } from '../lib/router.tsx';
import { useSession } from '../lib/session.tsx';
import { Avatar, Badge, Button, Callout, Card, ConfirmDialog, cx, ErrorState, Field, Input, PageHeader, Select, SkeletonRows, useToast } from '../lib/ui.tsx';
import { AgentFields, agentKeys, pick, PolicyFields, policyKeys, type Draft } from './SettingsForms.tsx';
import { AiStatusPanel, providerName } from './AiStatus.tsx';

const TABS = [
  ['workspace', 'Workspace'],
  ['agent', 'Agent & emergency stop'],
  ['policies', 'Policies'],
  ['account', 'Account'],
] as const;
type Tab = (typeof TABS)[number][0];

export function SettingsPage() {
  const { search } = useLocation();
  const tab = (TABS.some(([t]) => t === search.get('tab')) ? search.get('tab') : 'workspace') as Tab;
  const { data, error, loading, reload } = useQuery<WorkspaceSettings>('/api/workspace');
  return (
    <div className="page page-narrow">
      <PageHeader title="Settings" />
      <div className="tabs" role="tablist" aria-label="Settings sections">
        {TABS.map(([t, label]) => (
          <button key={t} role="tab" aria-selected={tab === t} className={cx('tab', tab === t && 'active')} onClick={() => setQuery({ tab: t })}>
            {label}
          </button>
        ))}
      </div>
      {error && <ErrorState message={error} onRetry={reload} />}
      {loading && <SkeletonRows rows={5} />}
      {data && tab === 'workspace' && <WorkspaceTab ws={data} reload={reload} />}
      {data && tab === 'agent' && <AgentTab ws={data} reload={reload} />}
      {data && tab === 'policies' && <PoliciesTab ws={data} reload={reload} />}
      {tab === 'account' && <AccountTab />}
    </div>
  );
}

function useSaver(ws: WorkspaceSettings, reload: () => void) {
  const toast = useToast();
  const { refresh } = useSession();
  const [draft, setDraft] = useState<Draft>(ws.settings);
  const [busy, setBusy] = useState(false);
  useEffect(() => setDraft(ws.settings), [ws]);
  const save = async (keys: readonly (keyof Draft)[] | null, extra?: Record<string, unknown>) => {
    setBusy(true);
    try {
      await api('/api/workspace', { method: 'PATCH', body: { ...(keys ? pick(draft, keys) : {}), ...extra } });
      toast({ tone: 'good', title: 'Settings saved', description: 'New values apply to the next policy check and new runs.' });
      reload();
      void refresh();
    } catch (e) {
      toast({ tone: 'bad', title: 'Settings not saved', description: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  return { draft, setDraft, busy, save, dirty: (keys: readonly (keyof Draft)[]) => keys.some((k) => draft[k] !== ws.settings[k]) };
}

function AdminNote({ isAdmin }: { isAdmin: boolean }) {
  return isAdmin ? null : (
    <div style={{ marginBottom: 12 }}>
      <Callout tone="info">You have view-only access. Ask an administrator to change these settings.</Callout>
    </div>
  );
}

function WorkspaceTab({ ws, reload }: { ws: WorkspaceSettings; reload: () => void }) {
  const { session, refresh } = useSession();
  const toast = useToast();
  const isAdmin = session!.activeWorkspace!.role === 'ADMIN';
  const [name, setName] = useState(ws.name);
  const [busy, setBusy] = useState(false);
  const members = useQuery<{ id: string; name: string; email: string; role: string; canSignIn: boolean; hasApiToken: boolean; isYou: boolean }[]>('/api/workspace/members');
  const [invite, setInvite] = useState({ email: '', role: 'VIEWER' });
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);
  const intakeUrl = `${location.origin}${ws.intakeUrl}`;

  const saveName = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api('/api/workspace', { method: 'PATCH', body: { name } });
      toast({ tone: 'good', title: 'Workspace renamed' });
      reload();
      void refresh();
    } catch (err) {
      toast({ tone: 'bad', title: 'Could not rename', description: errorText(err) });
    } finally {
      setBusy(false);
    }
  };
  const addMember = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api('/api/workspace/members', { method: 'POST', body: invite });
      toast({ tone: 'good', title: 'Member added', description: `${invite.email} can now switch to this workspace.` });
      setInvite({ email: '', role: 'VIEWER' });
      void members.reload();
    } catch (err) {
      toast({ tone: 'bad', title: 'Could not add member', description: errorText(err) });
    }
  };
  const removeMember = async () => {
    if (!removing) return;
    try {
      await api(`/api/workspace/members/${removing.id}`, { method: 'DELETE' });
      toast({ tone: 'good', title: 'Member removed' });
      void members.reload();
    } catch (err) {
      toast({ tone: 'bad', title: 'Could not remove member', description: errorText(err) });
    } finally {
      setRemoving(null);
    }
  };

  return (
    <div className="stack-lg">
      <AdminNote isAdmin={isAdmin} />
      <Card title="General">
        <form onSubmit={saveName} className="stack">
          <Field label="Workspace name" htmlFor="ws-name">
            <div className="row">
              <Input id="ws-name" value={name} onChange={(e) => setName(e.target.value)} disabled={!isAdmin} maxLength={80} />
              {isAdmin && (
                <Button type="submit" loading={busy} disabled={name.trim() === ws.name || name.trim().length < 2}>
                  Save
                </Button>
              )}
            </div>
          </Field>
          <Field label="Customer intake endpoint" htmlFor="intake" hint="POST {email, subject, body} from your storefront contact form to create tickets. No authentication is required for this endpoint.">
            <div className="row">
              <Input id="intake" readOnly value={intakeUrl} className="mono" />
              <Button type="button" icon={Copy} onClick={() => void navigator.clipboard?.writeText(intakeUrl).then(() => toast({ tone: 'good', title: 'Copied' }))}>
                Copy
              </Button>
            </div>
          </Field>
          {ws.isDemo && <Callout tone="info">This is a temporary demo workspace. Its session expires after 24 hours.</Callout>}
        </form>
      </Card>
      <Card title="Members" padded={false}>
        {members.error && <ErrorState message={members.error} onRetry={members.reload} />}
        {members.data?.map((m) => (
          <div key={m.id} className="list-item">
            <Avatar name={m.name} />
            <div className="grow">
              <div style={{ fontWeight: 500 }}>
                {m.name} {m.isYou && <span className="subtle small">(you)</span>}
              </div>
              <div className="cell-secondary truncate">{m.email}</div>
            </div>
            {m.hasApiToken && <Badge>API token</Badge>}
            {!m.canSignIn && <Badge>No sign-in</Badge>}
            <Badge tone={m.role === 'ADMIN' ? 'accent' : 'neutral'}>{m.role === 'ADMIN' ? 'Admin' : 'Viewer'}</Badge>
            {isAdmin && !m.isYou && (
              <button className="icon-btn" aria-label={`Remove ${m.name}`} title="Remove member" onClick={() => setRemoving({ id: m.id, name: m.name })}>
                <Trash2 size={14} />
              </button>
            )}
          </div>
        ))}
        {isAdmin && !ws.isDemo && (
          <form onSubmit={addMember} className="row wrap" style={{ padding: 16, borderTop: '1px solid var(--border)' }}>
            <Input type="email" aria-label="Member email" placeholder="colleague@company.com" value={invite.email} onChange={(e) => setInvite({ ...invite, email: e.target.value })} style={{ flex: 1, minWidth: 200 }} />
            <Select aria-label="Role" value={invite.role} onChange={(e) => setInvite({ ...invite, role: e.target.value })} style={{ width: 120 }}>
              <option value="VIEWER">Viewer</option>
              <option value="ADMIN">Admin</option>
            </Select>
            <Button type="submit" icon={UserPlus} disabled={!invite.email}>
              Add member
            </Button>
            <p className="field-hint" style={{ width: '100%' }}>
              The person must already have an OpsDesk account. Email invitations are not available yet.
            </p>
          </form>
        )}
      </Card>
      <ConfirmDialog open={removing !== null} onClose={() => setRemoving(null)} onConfirm={removeMember} tone="danger" title={`Remove ${removing?.name}?`} description="They lose access to this workspace immediately. Their past actions stay in the audit log." confirmLabel="Remove member" />
    </div>
  );
}

function EmergencyStop({ ws, reload }: { ws: WorkspaceSettings; reload: () => void }) {
  const { session, refresh } = useSession();
  const toast = useToast();
  const isAdmin = session!.activeWorkspace!.role === 'ADMIN';
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    setBusy(true);
    try {
      await api('/api/agent/kill-switch', { method: 'POST', body: { paused: !ws.agentPaused } });
      toast(ws.agentPaused ? { tone: 'good', title: 'Agent resumed', description: 'Queued runs are being dispatched again.' } : { tone: 'info', title: 'Emergency stop activated' });
      setConfirm(false);
      reload();
      void refresh();
    } catch (e) {
      toast({ tone: 'bad', title: 'Could not change agent state', description: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Emergency stop" className={ws.agentPaused ? 'danger-zone' : undefined}>
      <div className="stack">
        <div className="row-between wrap">
          <div className="row">
            <span className={cx('agent-dot', ws.agentPaused && 'paused')} aria-hidden />
            <strong>{ws.agentPaused ? `Stopped${ws.pausedAt ? ` since ${dateTime(ws.pausedAt)}` : ''}` : 'Agent is active'}</strong>
          </div>
          {isAdmin &&
            (ws.agentPaused ? (
              <Button variant="primary" icon={Play} onClick={() => setConfirm(true)}>
                Resume agent
              </Button>
            ) : (
              <Button variant="danger" icon={OctagonPause} onClick={() => setConfirm(true)}>
                Stop agent
              </Button>
            ))}
        </div>
        {!ws.server.agentEnabledGlobally && <Callout tone="warn">The agent is also disabled server-wide by your OpsDesk administrator (AGENT_ENABLED=false).</Callout>}
        <ul className="check-list" style={{ marginTop: 0 }}>
          <li>Runs in progress stop before their next model call or tool call and return to the queue.</li>
          <li>No tools execute while stopped, and approved refunds or cancellations are not carried out.</li>
          <li>New tickets are still accepted and wait in the queue until you resume.</li>
          <li>A refund already submitted to the payment provider before the stop cannot be recalled by OpsDesk.</li>
        </ul>
      </div>
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        onConfirm={toggle}
        busy={busy}
        tone={ws.agentPaused ? 'primary' : 'danger'}
        title={ws.agentPaused ? 'Resume the agent?' : 'Stop the agent for this workspace?'}
        description={
          ws.agentPaused
            ? 'Queued runs will be dispatched and processed again. Approved actions that were held will be executed.'
            : 'The agent will stop at its next checkpoint. Anything already sent to a payment provider cannot be recalled.'
        }
        confirmLabel={ws.agentPaused ? 'Resume agent' : 'Stop agent'}
      />
    </Card>
  );
}

interface Usage {
  day: string;
  resetsAt: string;
  workspace: { aiRequests: number; aiRequestsLimit: number; tokens: number; tokensLimit: number; runs: number; runsLimit: number; runningNow: number; concurrencyLimit: number; queuedNow: number; queueLimit: number };
  serverBudgetUsedPercent: number;
}

function Meter({ label, used, limit, unit }: { label: string; used: number; limit: number; unit?: string }) {
  const pct = Math.min(100, Math.round((used / Math.max(limit, 1)) * 100));
  const tone = pct >= 100 ? 'var(--bad)' : pct >= 80 ? 'var(--warn)' : 'var(--accent)';
  return (
    <div className="stack" style={{ gap: 4 }}>
      <div className="row-between small">
        <span>{label}</span>
        <span className="tabular muted">
          {used.toLocaleString()} / {limit.toLocaleString()}
          {unit ? ` ${unit}` : ''}
        </span>
      </div>
      <div className="meter" role="meter" aria-label={label} aria-valuenow={used} aria-valuemin={0} aria-valuemax={limit}>
        <span style={{ width: `${pct}%`, background: tone }} />
      </div>
    </div>
  );
}

function UsageCard({ ws }: { ws: WorkspaceSettings }) {
  const usage = useQuery<Usage>('/api/usage', { poll: 30_000 });
  const u = usage.data?.workspace;
  return (
    <Card title="AI usage today">
      {usage.error && <ErrorState message={usage.error} onRetry={usage.reload} />}
      {!u && !usage.error && <SkeletonRows rows={3} />}
      {u && (
        <div className="stack" style={{ gap: 12 }}>
          {ws.settings.aiProvider === 'MOCK' && <p className="muted small">Simulated AI is not metered. These limits apply when real AI is active.</p>}
          <Meter label="Model requests" used={u.aiRequests} limit={u.aiRequestsLimit} />
          <Meter label="AI tokens" used={u.tokens} limit={u.tokensLimit} />
          <Meter label="Agent runs on the shared key" used={u.runs} limit={u.runsLimit} />
          <div className="row wrap small muted" style={{ gap: 16 }}>
            <span>Running now: {u.runningNow} of {u.concurrencyLimit}</span>
            <span>Waiting: {u.queuedNow} of {u.queueLimit}</span>
            <span>Resets {dateTime(usage.data!.resetsAt)}</span>
          </div>
          {(u.aiRequests >= u.aiRequestsLimit || u.tokens >= u.tokensLimit) && (
            <Callout tone="bad" title="Daily AI quota reached">New agent runs fail with a clear message until the quota resets. OpsDesk never switches to simulated AI or another model.</Callout>
          )}
          {usage.data!.serverBudgetUsedPercent >= 90 && <Callout tone="warn">The server-wide AI budget is {usage.data!.serverBudgetUsedPercent}% used today; runs may be refused until it resets.</Callout>}
        </div>
      )}
    </Card>
  );
}

function LivePaymentsCard({ ws, reload }: { ws: WorkspaceSettings; reload: () => void }) {
  const toast = useToast();
  const { session } = useSession();
  const isAdmin = session!.activeWorkspace!.role === 'ADMIN';
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const enabled = Boolean(ws.settings.livePaymentsEnabled);
  const serverAllowed = Boolean(ws.server.livePaymentsAllowed);
  const set = async (on: boolean) => {
    setBusy(true);
    try {
      await api('/api/workspace', { method: 'PATCH', body: { livePaymentsEnabled: on } });
      toast({ tone: on ? 'info' : 'good', title: on ? 'Live refunds enabled' : 'Live refunds disabled' });
      setConfirm(false);
      reload();
    } catch (err) {
      toast({ tone: 'bad', title: 'Could not change live refunds', description: errorText(err) });
    } finally {
      setBusy(false);
    }
  };
  if (ws.isDemo) return null;
  if (ws.server.features && !ws.server.features.payments) {
    return (
      <Card title="Refund execution">
        <div className="row-between wrap" style={{ gap: 10 }}>
          <p className="small muted">
            Real-money refunds are disabled on this server.{' '}
            {ws.server.features.shopify
              ? <>Approved refunds of Shopify <em>test</em> orders (development stores) are issued through Shopify and move no money; refunds of real orders are requested by the agent and issued by a teammate in Shopify.</>
              : 'The agent can only request refunds; you approve and issue them yourself.'}
          </p>
          <Badge>Disabled on this server</Badge>
        </div>
      </Card>
    );
  }
  return (
    <Card title="Live refunds (real money)" className={enabled ? 'danger-zone' : undefined}>
      <p className="small muted">
        Off by default. When off, only simulated, Stripe test-mode and Shopify <em>test</em> orders can be refunded. Every refund still needs an administrator’s approval.
      </p>
      <div className="row-between wrap" style={{ marginTop: 10, gap: 10 }}>
        <Badge tone={enabled && serverAllowed ? 'bad' : 'neutral'} dot>
          {enabled && serverAllowed ? 'Enabled: approved refunds of real Shopify orders move real money' : enabled ? 'Enabled here, but blocked by the server' : 'Disabled'}
        </Badge>
        {isAdmin &&
          (enabled ? (
            <Button size="sm" onClick={() => void set(false)} loading={busy}>Disable live refunds</Button>
          ) : (
            <Button size="sm" variant="danger-soft" onClick={() => setConfirm(true)} disabled={!serverAllowed}>Enable live refunds…</Button>
          ))}
      </div>
      {!serverAllowed && <p className="xs subtle" style={{ marginTop: 8 }}>The server administrator must also set ALLOW_LIVE_PAYMENTS=true before this can be enabled.</p>}
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        onConfirm={() => void set(true)}
        busy={busy}
        tone="danger"
        title="Enable real-money refunds?"
        description="Approved refunds of real (non-test) Shopify orders will return real money to customers. Approvals, policy checks, identity verification and the emergency stop still apply. This change is recorded in the audit log."
        confirmLabel="Enable live refunds"
      />
    </Card>
  );
}

function AgentTab({ ws, reload }: { ws: WorkspaceSettings; reload: () => void }) {
  const { session } = useSession();
  const isAdmin = session!.activeWorkspace!.role === 'ADMIN';
  const integrations = useQuery<{ openai: { status: string | null; serverKeyAvailable: boolean }; openrouter: { status: string | null; serverKeyAvailable: boolean } }>('/api/integrations');
  const { draft, setDraft, busy, save, dirty } = useSaver(ws, reload);
  const openAiReady = integrations.data?.openai?.status === 'VERIFIED' || Boolean(integrations.data?.openai?.serverKeyAvailable);
  const openRouterReady = integrations.data?.openrouter?.status === 'VERIFIED' || Boolean(integrations.data?.openrouter?.serverKeyAvailable);
  const available = new Map<'OPENAI' | 'OPENROUTER', string>((ws.server.configuredAiProviders ?? []).map((p) => [p.provider, p.model]));
  if (integrations.data?.openai?.status === 'VERIFIED' && !available.has('OPENAI')) available.set('OPENAI', ws.settings.aiProvider === 'OPENAI' ? ws.settings.aiModel : '');
  if (integrations.data?.openrouter?.status === 'VERIFIED' && !available.has('OPENROUTER')) available.set('OPENROUTER', ws.settings.aiProvider === 'OPENROUTER' ? ws.settings.aiModel : '');
  const sole = available.size === 1 ? [...available.entries()][0] : undefined;
  const active = ws.settings.aiProvider;
  const activeIntegration = active === 'OPENROUTER' ? integrations.data?.openrouter : active === 'OPENAI' ? integrations.data?.openai : undefined;
  return (
    <div className="stack-lg">
      <EmergencyStop ws={ws} reload={reload} />
      <AdminNote isAdmin={isAdmin} />
      <Card title="Agent configuration">
        <div style={{ marginBottom: 16 }}>
          <AiStatusPanel activeProvider={active} activeModel={ws.settings.aiModel} isAdmin={isAdmin} usesWorkspaceKey={activeIntegration?.status === 'VERIFIED'} />
          <p className="setting-help" style={{ marginTop: 8 }}>Applies to new runs in this workspace. Existing runs keep the provider they were recorded with.</p>
        </div>
        {ws.isDemo && <Callout tone="info">Public demo workspaces use simulated AI to protect the shared provider key.</Callout>}
        {!ws.isDemo && sole && isAdmin && active !== sole[0] && <div style={{ marginBottom: 16 }}><Button variant="primary" onClick={() => void save(null, { aiProvider: sole[0], ...(sole[1] ? { aiModel: sole[1] } : {}) })}>Use configured {providerName(sole[0])} · {sole[1]}</Button></div>}
        {!ws.isDemo && sole && isAdmin && active === sole[0] && <div style={{ marginBottom: 16 }}><Button variant="ghost" onClick={() => void save(null, { aiProvider: 'MOCK' })}>Use simulated AI instead</Button></div>}
        <AgentFields draft={draft} onChange={setDraft} disabled={!isAdmin} openAiReady={openAiReady} openRouterReady={openRouterReady} openRouterModel={available.get('OPENROUTER') ?? ws.server.openrouterModel ?? ''} showProviderFields={!ws.isDemo && available.size > 1} />
        {(!ws.server.features || ws.server.features.payments) && <div className="row" style={{ marginTop: 12 }}>
          <span className="muted small">Payments: {ws.settings.paymentProvider === 'MOCK' ? 'simulated' : 'Stripe (test mode)'}</span>
          {isAdmin && (
            <Select
              aria-label="Payment provider"
              value={ws.settings.paymentProvider}
              onChange={(e) => void save(null, { paymentProvider: e.target.value })}
              style={{ width: 200, marginLeft: 'auto' }}
            >
              <option value="MOCK">Simulated payments</option>
              <option value="STRIPE">Stripe (test mode)</option>
            </Select>
          )}
        </div>}
        {isAdmin && (
          <div className="row" style={{ marginTop: 16, justifyContent: 'flex-end' }}>
            <Button variant="ghost" disabled={!dirty(agentKeys)} onClick={() => setDraft(ws.settings)}>
              Discard
            </Button>
            <Button variant="primary" loading={busy} disabled={!dirty(agentKeys)} onClick={() => save(agentKeys)}>
              Save changes
            </Button>
          </div>
        )}
      </Card>
      <UsageCard ws={ws} />
      <LivePaymentsCard ws={ws} reload={reload} />
    </div>
  );
}

function PoliciesTab({ ws, reload }: { ws: WorkspaceSettings; reload: () => void }) {
  const { session } = useSession();
  const isAdmin = session!.activeWorkspace!.role === 'ADMIN';
  const { draft, setDraft, busy, save, dirty } = useSaver(ws, reload);
  return (
    <div className="stack-lg">
      <AdminNote isAdmin={isAdmin} />
      <Card title="Refund and approval policies">
        <Callout tone="info">Every refund and cancellation requires human approval, regardless of these settings. These rules decide what the agent is allowed to propose.</Callout>
        <PolicyFields draft={draft} onChange={setDraft} disabled={!isAdmin} />
        {isAdmin && (
          <div className="row" style={{ marginTop: 16, justifyContent: 'flex-end' }}>
            <Button variant="ghost" disabled={!dirty(policyKeys)} onClick={() => setDraft(ws.settings)}>
              Discard
            </Button>
            <Button variant="primary" loading={busy} disabled={!dirty(policyKeys)} onClick={() => save(policyKeys)}>
              Save policies
            </Button>
          </div>
        )}
      </Card>
    </div>
  );
}

function AccountTab() {
  const { session, apply, signOut } = useSession();
  const toast = useToast();
  const account = session!.account;
  const [name, setName] = useState(account.name);
  const [pw, setPw] = useState({ currentPassword: '', newPassword: '' });
  const [busy, setBusy] = useState<string | null>(null);
  const sessions = useQuery<{ id: string; userAgent: string | null; ipAddress: string | null; createdAt: string; lastSeenAt: string; current: boolean }[]>('/api/account/sessions');

  const act = async (key: string, fn: () => Promise<void>, ok: string) => {
    setBusy(key);
    try {
      await fn();
      toast({ tone: 'good', title: ok });
    } catch (e) {
      toast({ tone: 'bad', title: 'Something went wrong', description: errorText(e) });
    } finally {
      setBusy(null);
    }
  };
  const browser = (ua: string | null) => {
    if (!ua) return 'Unknown device';
    const b = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
    const os = /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Linux/.test(ua) ? 'Linux' : '';
    return `${b}${os ? ` on ${os}` : ''}`;
  };

  return (
    <div className="stack-lg">
      <Card title="Profile">
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void act('name', async () => apply(await api<Session>('/api/account', { method: 'PATCH', body: { name } })), 'Profile updated');
          }}
        >
          <Field label="Name" htmlFor="acc-name">
            <div className="row">
              <Input id="acc-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
              <Button type="submit" loading={busy === 'name'} disabled={!name.trim() || name.trim() === account.name}>
                Save
              </Button>
            </div>
          </Field>
          <Field label="Email" htmlFor="acc-email">
            <Input id="acc-email" value={account.isDemo ? 'Temporary demo account' : account.email} readOnly />
          </Field>
        </form>
      </Card>
      {!account.isDemo && (
        <Card title="Password">
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void act(
                'pw',
                async () => {
                  await api('/api/account/password', { method: 'POST', body: pw });
                  setPw({ currentPassword: '', newPassword: '' });
                  void sessions.reload();
                },
                'Password changed. Other devices were signed out.',
              );
            }}
          >
            <Field label="Current password" htmlFor="pw-current">
              <Input id="pw-current" type="password" autoComplete="current-password" value={pw.currentPassword} onChange={(e) => setPw({ ...pw, currentPassword: e.target.value })} />
            </Field>
            <Field label="New password" htmlFor="pw-new" hint="At least 10 characters. Changing it signs out your other sessions.">
              <Input id="pw-new" type="password" autoComplete="new-password" value={pw.newPassword} onChange={(e) => setPw({ ...pw, newPassword: e.target.value })} />
            </Field>
            <div>
              <Button type="submit" loading={busy === 'pw'} disabled={!pw.currentPassword || pw.newPassword.length < 10}>
                Change password
              </Button>
            </div>
          </form>
        </Card>
      )}
      <Card
        title="Active sessions"
        padded={false}
        actions={
          <Button size="sm" variant="ghost" loading={busy === 'others'} onClick={() => act('others', async () => { await api('/api/account/sessions/revoke-others', { method: 'POST' }); void sessions.reload(); }, 'Other sessions signed out')}>
            Sign out other sessions
          </Button>
        }
      >
        {sessions.error && <ErrorState message={sessions.error} onRetry={sessions.reload} />}
        {sessions.data?.map((s) => (
          <div key={s.id} className="list-item">
            <Monitor size={16} className="subtle" aria-hidden />
            <div className="grow">
              <div style={{ fontWeight: 500 }}>
                {browser(s.userAgent)} {s.current && <Badge tone="good">This device</Badge>}
              </div>
              <div className="cell-secondary">
                Signed in {dateTime(s.createdAt)} · last active {relative(s.lastSeenAt)}
              </div>
            </div>
            {s.current ? (
              <Button
                size="sm"
                icon={LogOut}
                onClick={async () => {
                  await signOut();
                  navigate('/');
                }}
              >
                Sign out
              </Button>
            ) : (
              <Button size="sm" variant="ghost" onClick={() => act(s.id, async () => { await api(`/api/account/sessions/${s.id}/revoke`, { method: 'POST' }); void sessions.reload(); }, 'Session revoked')} loading={busy === s.id}>
                Revoke
              </Button>
            )}
          </div>
        ))}
      </Card>
    </div>
  );
}
