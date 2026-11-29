// Shopify and Gmail connection cards. Used on the Integrations page and during onboarding.
// Every state shown here comes from the server; nothing is reported as connected unless the
// workspace actually completed authorization (and, for "Operational", a successful sync).

import { Inbox, Link2, Mail, RefreshCw, ShieldAlert, ShoppingBag, Tag, Trash2, type LucideIcon } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, errorText } from '../lib/api.ts';
import { dateTime, relative } from '../lib/format.ts';
import { useQuery } from '../lib/hooks.ts';
import { Badge, Button, Callout, ConfirmDialog, Field, Input, Select, Switch, useToast } from '../lib/ui.tsx';

export type IngestionMode = 'LABEL' | 'ALL_INBOX';

export type Health = 'not_connected' | 'authorizing' | 'awaiting_sync' | 'syncing' | 'operational' | 'degraded' | 'disconnected';

export interface CommerceStatus {
  demo: boolean;
  shopify: {
    /** Disabled on this server (FEATURE_SHOPIFY=false, or no app credentials configured). */
    comingSoon?: boolean;
    serverConfigured: boolean;
    publicWebhooks: boolean;
    health: Health;
    status: string | null;
    shop: string | null;
    shopName: string | null;
    scopes: string[];
    canRefund: boolean;
    syncStatus: string | null;
    syncProgress: { pages?: number; created?: number; updated?: number; withoutEmail?: number; full?: boolean };
    lastSyncAt: string | null;
    webhooksRegisteredAt: string | null;
    webhookError: string | null;
    webhookCheckedAt?: string | null;
    lastError: string | null;
    lastErrorAt: string | null;
    connectedAt: string | null;
    importedOrders: number;
  };
  gmail: {
    serverConfigured: boolean;
    pushConfigured: boolean;
    health: Health;
    status: string | null;
    mailbox: string | null;
    /** LABEL: only mail with the chosen label. ALL_INBOX: every incoming inbox email (confirmed by an admin). */
    ingestionMode: IngestionMode;
    /** True once something is imported: a label is chosen, or all-incoming mode was confirmed. */
    ingestionConfigured: boolean;
    ingestionConfirmedAt: string | null;
    /** Mail Gmail received before this is never processed. */
    importFrom: string | null;
    allInboxMaxBackfillDays: number;
    labelId: string | null;
    labelName: string | null;
    backfillDays: number;
    syncStatus: string | null;
    lastSyncAt: string | null;
    watchExpiresAt: string | null;
    watchError: string | null;
    lastError: string | null;
    lastErrorAt: string | null;
    connectedAt: string | null;
    ingestedTickets: number;
    automationEnabled: boolean;
  };
  payments: { comingSoon?: boolean; shopifyTestRefunds?: boolean; livePaymentsServerAllowed: boolean; livePaymentsEnabled: boolean };
  recentErrors: { provider: string; topic: string; error: string | null; at: string }[];
}

export function useCommerceStatus(poll = 5000, enabled = true) {
  return useQuery<CommerceStatus>(enabled ? '/api/integrations/status' : null, { poll });
}

export function HealthBadge({ health }: { health: Health }) {
  switch (health) {
    case 'operational':
      return <Badge tone="good" dot>Operational</Badge>;
    case 'syncing':
      return <Badge tone="info" dot>Syncing</Badge>;
    case 'awaiting_sync':
      return <Badge tone="info" dot>Authorized · first sync pending</Badge>;
    case 'authorizing':
      return <Badge dot>Authorizing</Badge>;
    case 'degraded':
      return <Badge tone="warn" dot>Degraded</Badge>;
    case 'disconnected':
      return <Badge tone="bad" dot>Disconnected · reconnect needed</Badge>;
    default:
      return <Badge dot>Not connected</Badge>;
  }
}

function Shell({ icon: Icon, name, description, badge, children }: { icon: LucideIcon; name: string; description: ReactNode; badge: ReactNode; children?: ReactNode }) {
  return (
    <div className="integration">
      <div className="integration-logo">
        <Icon size={17} aria-hidden />
      </div>
      <div className="grow stack" style={{ gap: 12, minWidth: 0 }}>
        <div className="row-between wrap" style={{ gap: 10 }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 600 }}>{name}</div>
            <div className="muted small">{description}</div>
          </div>
          {badge}
        </div>
        {children}
      </div>
    </div>
  );
}

const Facts = ({ items }: { items: [string, ReactNode][] }) => (
  <dl className="facts">
    {items.map(([k, v]) => (
      <div key={k}>
        <dt>{k}</dt>
        <dd>{v}</dd>
      </div>
    ))}
  </dl>
);

function ServerNotConfigured({ what, vars, docs }: { what: string; vars: string; docs: string }) {
  return (
    <Callout tone="info" title={`${what} isn’t set up on this server yet`}>
      The server administrator must register an app and set <span className="mono">{vars}</span>. See “{docs}” in the README. Until then nothing is imported, and OpsDesk never fills a regular workspace with sample data.
    </Callout>
  );
}

// ---- Shopify --------------------------------------------------------------------------------------

type ShopifyCardProps = { status: CommerceStatus; isAdmin: boolean; reload: () => void; initialShop?: string };

export const UnavailableBadge = () => <Badge>Not enabled</Badge>;

export function ShopifyCard(props: ShopifyCardProps) {
  if (props.status.shopify.comingSoon) {
    return (
      <Shell icon={ShoppingBag} name="Shopify" description="Import customers and orders from your store." badge={<UnavailableBadge />}>
        <p className="muted small">
          {props.status.demo
            ? 'Demo workspaces use fictional sample orders and never connect a real store.'
            : 'The Shopify integration is not enabled on this server. Without a store, the workspace has no customers or orders and the agent answers from your support email and store policies only.'}
        </p>
      </Shell>
    );
  }
  return <ShopifyConnectCard {...props} />;
}

function ShopifyConnectCard({ status, isAdmin, reload, initialShop }: ShopifyCardProps) {
  const s = status.shopify;
  const toast = useToast();
  const [shop, setShop] = useState(initialShop ?? '');
  const [busy, setBusy] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const connected = s.status === 'CONNECTED' || s.status === 'ERROR';

  const connect = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy('connect');
    try {
      const r = await api<{ authorizeUrl: string }>('/api/integrations/shopify/connect', { method: 'POST', body: { shop: shop || s.shop } });
      window.location.assign(r.authorizeUrl); // Shopify's own authorization page
    } catch (err) {
      toast({ tone: 'bad', title: 'Could not start the Shopify connection', description: errorText(err) });
      setBusy(undefined);
    }
  };
  const sync = async (full: boolean) => {
    setBusy(full ? 'full' : 'sync');
    try {
      await api('/api/integrations/shopify/sync', { method: 'POST', body: { full } });
      toast({ tone: 'good', title: full ? 'Full re-sync started' : 'Sync started', description: 'Progress updates below.' });
      reload();
    } catch (err) {
      toast({ tone: 'bad', title: 'Could not start sync', description: errorText(err) });
    } finally {
      setBusy(undefined);
    }
  };
  const registerWebhooks = async () => {
    setBusy('webhooks');
    try {
      const r = await api<{ ok: boolean; error?: string }>('/api/integrations/shopify/webhooks', { method: 'POST' });
      toast(r.ok ? { tone: 'good', title: 'Webhooks registered', description: 'Order updates now arrive in real time.' } : { tone: 'info', title: 'Some webhooks are still refused', description: r.error ?? '' });
      reload();
    } catch (err) {
      toast({ tone: 'bad', title: 'Could not register webhooks', description: errorText(err) });
    } finally {
      setBusy(undefined);
    }
  };
  const disconnect = async () => {
    setBusy('disconnect');
    try {
      const r = await api<{ note: string }>('/api/integrations/shopify', { method: 'DELETE' });
      toast({ tone: 'good', title: 'Shopify disconnected', description: r.note });
      setConfirm(false);
      reload();
    } catch (err) {
      toast({ tone: 'bad', title: 'Could not disconnect', description: errorText(err) });
    } finally {
      setBusy(undefined);
    }
  };

  const p = s.syncProgress ?? {};
  return (
    <Shell icon={ShoppingBag} name="Shopify" description="Imports customers and orders; approved refunds for Shopify orders are issued through Shopify." badge={<HealthBadge health={s.health} />}>
      {status.demo ? (
        <p className="muted small">Demo workspaces use fictional sample orders. Create a regular workspace to connect a real store.</p>
      ) : !s.serverConfigured ? (
        <ServerNotConfigured what="Shopify" vars="SHOPIFY_API_KEY / SHOPIFY_API_SECRET" docs="Shopify app setup" />
      ) : connected ? (
        <>
          <Facts
            items={[
              ['Store', <span className="mono">{s.shopName ? `${s.shopName} · ` : ''}{s.shop}</span>],
              ['Last successful sync', s.lastSyncAt ? `${relative(s.lastSyncAt)} (${dateTime(s.lastSyncAt)})` : 'Not yet'],
              ['Imported orders', String(s.importedOrders)],
              ['Capabilities', `Read orders & customers${s.canRefund ? ' · Refunds' : ''}`],
              [
                'Refunds',
                !s.canRefund
                  ? 'Not permitted: reconnect and grant order write access'
                  : status.payments.livePaymentsServerAllowed && status.payments.livePaymentsEnabled
                    ? 'Test and real-money orders, after approval'
                    : status.payments.shopifyTestRefunds
                      ? 'Test orders only, after approval (real-money refunds are off)'
                      : 'Requested by the agent, issued manually in Shopify',
              ],
              ['Updates', s.webhooksRegisteredAt ? 'Real-time webhooks + periodic reconciliation' : 'Periodic polling (webhooks need a public HTTPS URL)'],
            ]}
          />
          {s.syncStatus !== 'RUNNING' && s.lastSyncAt && p.pages !== undefined && (
            <p className="muted small">
              Last {p.full ? 'full import' : 'sync'}: {p.created ?? 0} new · {p.updated ?? 0} updated{p.withoutEmail ? ` · ${p.withoutEmail} without a customer email skipped` : ''}
            </p>
          )}
          {s.syncStatus === 'RUNNING' && (
            <Callout tone="info" title="Synchronizing…">
              {p.pages ?? 0} page(s) processed · {p.created ?? 0} new · {p.updated ?? 0} updated{p.withoutEmail ? ` · ${p.withoutEmail} without a customer email skipped` : ''}
            </Callout>
          )}
          {s.status === 'ERROR' || s.syncStatus === 'FAILED' ? (
            <Callout tone="warn" title="The last sync failed">
              {s.lastError ?? 'Unknown error'}
              {s.lastErrorAt ? ` (${relative(s.lastErrorAt)})` : ''}. OpsDesk retries automatically; you can also sync now.
            </Callout>
          ) : null}
          {s.webhookError && !s.webhooksRegisteredAt && (
            <Callout tone="warn" title="Real-time webhooks are not active">
              {s.webhookError}
              {s.webhookCheckedAt ? ` (checked ${relative(s.webhookCheckedAt)})` : ''}
              {s.importedOrders > 0 ? ' Orders still import through periodic sync.' : ''}
            </Callout>
          )}
          {isAdmin && (
            <div className="row wrap">
              <Button size="sm" icon={RefreshCw} onClick={() => sync(false)} loading={busy === 'sync'} disabled={s.syncStatus === 'RUNNING'}>
                Sync now
              </Button>
              <Button size="sm" variant="ghost" onClick={() => sync(true)} loading={busy === 'full'} disabled={s.syncStatus === 'RUNNING'}>
                Full re-sync
              </Button>
              {!s.webhooksRegisteredAt && status.shopify.publicWebhooks && (
                <Button size="sm" variant="ghost" onClick={registerWebhooks} loading={busy === 'webhooks'}>
                  Retry webhooks
                </Button>
              )}
              <Button size="sm" variant="ghost" icon={Trash2} onClick={() => setConfirm(true)}>
                Disconnect
              </Button>
            </div>
          )}
        </>
      ) : (
        <>
          {(s.health === 'disconnected' || s.status === 'DISCONNECTED') && s.status !== null && (
            <Callout tone={s.status === 'DISCONNECTED' ? 'info' : 'bad'} title={s.status === 'UNINSTALLED' ? 'The app was uninstalled in Shopify' : s.status === 'REVOKED' ? 'Shopify rejected OpsDesk’s access' : 'Disconnected'}>
              {s.lastError ?? 'Connect the store again to resume syncing.'} Previously imported orders are kept.
            </Callout>
          )}
          {isAdmin ? (
            <form className="row wrap" onSubmit={connect} style={{ alignItems: 'flex-end' }}>
              <div className="grow" style={{ minWidth: 220 }}>
                <Field label="Store address" htmlFor="shop-domain" hint="Your myshopify.com address. You’ll approve access on Shopify. For testing, use a development store: refunds of its test orders move no money.">
                  <Input id="shop-domain" placeholder="your-store.myshopify.com" value={shop} onChange={(e) => setShop(e.target.value)} autoComplete="off" spellCheck={false} />
                </Field>
              </div>
              <Button type="submit" variant="primary" icon={Link2} loading={busy === 'connect'} disabled={!shop.trim()}>
                {s.status ? 'Reconnect store' : 'Connect store'}
              </Button>
            </form>
          ) : (
            <p className="muted small">Ask a workspace administrator to connect your store.</p>
          )}
        </>
      )}
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        onConfirm={disconnect}
        busy={busy === 'disconnect'}
        tone="danger"
        title="Disconnect Shopify?"
        description="OpsDesk deletes its access token and stops syncing. Imported orders stay for your records. To fully revoke access, also uninstall the app in your Shopify admin."
        confirmLabel="Disconnect"
      />
    </Shell>
  );
}

// ---- Gmail ----------------------------------------------------------------------------------------

/** One-line description of what the mailbox imports, for status rows. */
export function ingestionSummary(g: CommerceStatus['gmail']) {
  if (!g.ingestionConfigured) return 'Nothing yet: choose which emails to import';
  if (g.ingestionMode === 'ALL_INBOX') return `All incoming emails${g.importFrom ? ` received since ${dateTime(g.importFrom)}` : ''}`;
  return `Only emails labelled “${g.labelName ?? g.labelId}”`;
}

const MODES: { value: IngestionMode; icon: LucideIcon; title: string; body: string }[] = [
  {
    value: 'ALL_INBOX',
    icon: Inbox,
    title: 'All incoming emails',
    body: 'For a dedicated support address (e.g. support@yourstore.com). No labels or filters needed. Spam, newsletters, notifications, bounces and auto-replies are skipped.',
  },
  {
    value: 'LABEL',
    icon: Tag,
    title: 'Only emails with a Gmail label',
    body: 'For personal or shared mailboxes. You apply a label (e.g. “Support”), usually with a Gmail filter, and only those emails are imported.',
  },
];

function IngestionSettings({ status, reload, onCancel }: { status: CommerceStatus['gmail']; reload: () => void; onCancel?: () => void }) {
  const toast = useToast();
  const [mode, setMode] = useState<IngestionMode>(status.ingestionMode);
  const labels = useQuery<{ labels: { id: string; name: string; type: string }[] }>(mode === 'LABEL' ? '/api/integrations/gmail/labels' : null);
  const [labelId, setLabelId] = useState(status.labelId ?? '');
  const [days, setDays] = useState(String(status.ingestionMode === 'ALL_INBOX' || !status.ingestionConfigured ? Math.min(status.backfillDays, status.allInboxMaxBackfillDays) : status.backfillDays));
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const allInboxActive = status.ingestionMode === 'ALL_INBOX' && status.ingestionConfigured;
  const needsConfirmation = mode === 'ALL_INBOX' && !allInboxActive;
  useEffect(() => {
    if (!labelId && labels.data?.labels.length) setLabelId(labels.data.labels.find((l) => /support|help|customer/i.test(l.name))?.id ?? '');
  }, [labels.data, labelId]);
  const choose = (m: IngestionMode) => {
    setMode(m);
    setAcknowledged(false);
    // Entering all-incoming mode defaults to "only new emails" so historical mail is never processed by accident.
    if (m === 'ALL_INBOX' && !allInboxActive) setDays('0');
  };
  // The whole inbox is imported through the confirmed all-incoming mode, not as a "label".
  const labelOptions = (labels.data?.labels ?? []).filter((l) => l.id !== 'INBOX' || status.labelId === 'INBOX');
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const body = mode === 'LABEL' ? { mode, labelId, backfillDays: Number(days) } : { mode, backfillDays: Number(days), ...(needsConfirmation ? { confirmAllInbox: acknowledged } : {}) };
      await api('/api/integrations/gmail/settings', { method: 'PUT', body });
      toast({
        tone: 'good',
        title: mode === 'ALL_INBOX' ? 'All incoming emails mode is on' : 'Ingestion settings saved',
        description: Number(days) === 0 ? 'OpsDesk imports emails that arrive from now on.' : 'OpsDesk is importing matching emails now.',
      });
      reload();
    } catch (err) {
      toast({ tone: 'bad', title: 'Could not save', description: errorText(err) });
    } finally {
      setBusy(false);
    }
  };
  const maxDays = mode === 'ALL_INBOX' ? status.allInboxMaxBackfillDays : 30;
  return (
    <form onSubmit={save} className="stack" style={{ gap: 12 }}>
      <div className="field-label">Which emails should OpsDesk import?</div>
      <div className="choice-grid" role="radiogroup" aria-label="Email ingestion mode">
        {MODES.map((m) => (
          <button key={m.value} type="button" role="radio" aria-checked={mode === m.value} className={`choice${mode === m.value ? ' selected' : ''}`} onClick={() => choose(m.value)}>
            <span className="choice-title">
              <m.icon size={15} aria-hidden /> {m.title}
            </span>
            <p>{m.body}</p>
          </button>
        ))}
      </div>
      <div className="grid-2">
        {mode === 'LABEL' &&
          (labels.error ? (
            <Callout tone="bad">{labels.error}</Callout>
          ) : (
            <Field label="Import emails with this label" htmlFor="gmail-label" hint="Use a dedicated label (e.g. “Support”) with a Gmail filter, so personal mail is never imported.">
              <Select id="gmail-label" value={labelId} onChange={(e) => setLabelId(e.target.value)} disabled={labels.loading}>
                <option value="">{labels.loading ? 'Loading labels…' : 'Choose a label'}</option>
                {labelOptions.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </Select>
            </Field>
          ))}
        <Field
          label="Emails already in the mailbox"
          htmlFor="gmail-days"
          hint={mode === 'ALL_INBOX' ? 'Recommended: only new emails. Older mail may already have been answered by your team.' : 'Only emails newer than this are imported on first sync (max 50).'}
        >
          <Select id="gmail-days" value={days} onChange={(e) => setDays(e.target.value)}>
            <option value="0">Only new emails, from now on</option>
            <option value="1">Also the last 24 hours</option>
            <option value="2">Also the last 2 days</option>
            {maxDays >= 7 && <option value="7">Also the last 7 days</option>}
          </Select>
        </Field>
      </div>
      {needsConfirmation && (
        <Callout tone="warn" title="Before you turn this on">
          <ul className="stack" style={{ gap: 4, margin: '4px 0 10px', paddingLeft: 18 }}>
            <li>The agent gets access to <strong>every incoming email</strong> in {status.mailbox ?? 'this mailbox'}, not just labelled ones. Use this only for a mailbox dedicated to customer support.</li>
            <li>
              {status.automationEnabled ? (
                <>
                  Automation is <strong>on</strong>: the agent will <strong>reply automatically</strong> to customers who write to this address.
                </>
              ) : (
                <>Automation is off: emails become tickets and wait for a teammate. If you turn automation on, the agent replies automatically.</>
              )}
            </li>
            <li>Refunds and cancellations still need a teammate’s approval, and senders must pass Gmail’s verification before the agent requests one.</li>
          </ul>
          <label className="row small" style={{ gap: 8, alignItems: 'flex-start' }}>
            <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} style={{ marginTop: 2 }} />
            <span>I understand that OpsDesk will read all incoming email in this mailbox and may reply automatically.</span>
          </label>
        </Callout>
      )}
      <div className="row">
        <Button type="submit" variant="primary" icon={needsConfirmation ? ShieldAlert : undefined} loading={busy} disabled={(mode === 'LABEL' && !labelId) || (needsConfirmation && !acknowledged)}>
          {needsConfirmation ? 'Activate all incoming emails' : status.ingestionConfigured ? 'Save ingestion settings' : 'Start importing'}
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

export function GmailCard({ status, isAdmin, reload }: { status: CommerceStatus; isAdmin: boolean; reload: () => void }) {
  const g = status.gmail;
  const toast = useToast();
  const [busy, setBusy] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const [editing, setEditing] = useState(false);
  const connected = g.status === 'CONNECTED' || g.status === 'ERROR';

  const connect = async () => {
    setBusy('connect');
    try {
      const r = await api<{ authorizeUrl: string }>('/api/integrations/gmail/connect', { method: 'POST' });
      window.location.assign(r.authorizeUrl); // Google's consent screen
    } catch (err) {
      toast({ tone: 'bad', title: 'Could not start the Gmail connection', description: errorText(err) });
      setBusy(undefined);
    }
  };
  const sync = async () => {
    setBusy('sync');
    try {
      await api('/api/integrations/gmail/sync', { method: 'POST' });
      toast({ tone: 'good', title: 'Checking the mailbox for new emails' });
      reload();
    } catch (err) {
      toast({ tone: 'bad', title: 'Could not sync', description: errorText(err) });
    } finally {
      setBusy(undefined);
    }
  };
  const setAutomation = async (on: boolean) => {
    setBusy('auto');
    try {
      await api('/api/workspace', { method: 'PATCH', body: { emailAutomationEnabled: on } });
      toast({ tone: 'good', title: on ? 'The agent now answers new emails automatically' : 'New emails wait for a teammate to start the agent' });
      reload();
    } catch (err) {
      toast({ tone: 'bad', title: 'Could not update automation', description: errorText(err) });
    } finally {
      setBusy(undefined);
    }
  };
  const disconnect = async () => {
    setBusy('disconnect');
    try {
      await api('/api/integrations/gmail', { method: 'DELETE' });
      toast({ tone: 'good', title: 'Gmail disconnected', description: 'Access was revoked at Google and OpsDesk deleted its tokens.' });
      setConfirm(false);
      reload();
    } catch (err) {
      toast({ tone: 'bad', title: 'Could not disconnect', description: errorText(err) });
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <Shell icon={Mail} name="Gmail support inbox" description="Turns customer emails into tickets and sends replies from your support address, in the same thread." badge={<HealthBadge health={g.health} />}>
      {status.demo ? (
        <p className="muted small">Demo workspaces never read or send real email. Replies are recorded as simulated.</p>
      ) : !g.serverConfigured ? (
        <ServerNotConfigured what="Gmail" vars="GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET" docs="Google Cloud and Gmail API setup" />
      ) : connected ? (
        <>
          <Facts
            items={[
              ['Mailbox', <span className="mono">{g.mailbox}</span>],
              ['Imports', ingestionSummary(g)],
              ['Last check', g.lastSyncAt ? `${relative(g.lastSyncAt)} (${dateTime(g.lastSyncAt)})` : 'Not yet'],
              ['Tickets from email', String(g.ingestedTickets)],
              ['New mail detection', g.pushConfigured && g.watchExpiresAt && !g.watchError ? 'Push notifications (Pub/Sub) + polling' : 'Polling every minute'],
              ['Capabilities', `${g.ingestionConfigured && g.ingestionMode === 'ALL_INBOX' ? 'Read all incoming email' : 'Read support emails'} · Send replies (Gmail accepts them; delivery is not confirmed)`],
            ]}
          />
          {(g.status === 'ERROR' || g.syncStatus === 'FAILED') && (
            <Callout tone="warn" title="The last mailbox check failed">
              {g.lastError ?? 'Unknown error'}. OpsDesk retries automatically.
            </Callout>
          )}
          {g.watchError && <p className="muted small">{g.watchError}</p>}
          {g.ingestionConfigured && g.ingestionMode === 'ALL_INBOX' && !editing && (
            <p className="muted small">
              All incoming emails are imported{g.automationEnabled ? ' and answered by the agent automatically' : ''}. Spam, drafts, sent mail, newsletters, notifications, bounces and auto-replies are skipped.
            </p>
          )}
          {isAdmin && (!g.ingestionConfigured || editing) && <IngestionSettings status={g} reload={() => (setEditing(false), reload())} onCancel={editing ? () => setEditing(false) : undefined} />}
          {isAdmin && g.ingestionConfigured && (
            <div className="row-between wrap" style={{ gap: 10 }}>
              <Switch checked={g.automationEnabled} onChange={setAutomation} disabled={busy === 'auto'} label="Let the agent answer new emails automatically" />
              <div className="row wrap">
                <Button size="sm" icon={Inbox} onClick={sync} loading={busy === 'sync'}>
                  Check for new email
                </Button>
                {!editing && (
                  <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
                    Change what’s imported
                  </Button>
                )}
                <Button size="sm" variant="ghost" icon={Trash2} onClick={() => setConfirm(true)}>
                  Disconnect
                </Button>
              </div>
            </div>
          )}
        </>
      ) : (
        <>
          {g.status === 'REVOKED' && (
            <Callout tone="bad" title="Google revoked OpsDesk’s access">
              {g.lastError ?? 'Reconnect the mailbox to resume.'} Unsent replies are kept in the outbox until they can be sent or marked failed.
            </Callout>
          )}
          {isAdmin ? (
            <div className="stack" style={{ gap: 8 }}>
              <div>
                <Button variant="primary" icon={Link2} onClick={connect} loading={busy === 'connect'}>
                  {g.status ? 'Reconnect Gmail' : 'Connect Gmail'}
                </Button>
              </div>
              <p className="muted small">OpsDesk asks for permission to read and send email. After connecting, you choose what to import (all incoming email or one label); nothing is imported before that.</p>
            </div>
          ) : (
            <p className="muted small">Ask a workspace administrator to connect the support mailbox.</p>
          )}
        </>
      )}
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        onConfirm={disconnect}
        busy={busy === 'disconnect'}
        tone="danger"
        title="Disconnect Gmail?"
        description="OpsDesk revokes its access at Google and stops importing email. Replies not yet sent are marked as failed. Existing tickets are kept."
        confirmLabel="Disconnect"
      />
    </Shell>
  );
}

/** Shows the result of an OAuth redirect (?connected=… or ?error=…) once. */
export function OAuthResult({ search, onDismiss }: { search: URLSearchParams; onDismiss: () => void }) {
  const connected = search.get('connected');
  const error = search.get('error');
  const provider = search.get('provider') ?? connected;
  if (!connected && !error) return null;
  const name = provider === 'gmail' ? 'Gmail' : provider === 'shopify' ? 'Shopify' : 'The integration';
  return (
    <Callout tone={error ? 'bad' : 'good'} title={error ? `${name} was not connected` : `${name} authorized`}>
      <span role="status">{error ?? (provider === 'gmail' ? 'Now choose which emails OpsDesk should import.' : 'The first synchronization is running. You can keep using OpsDesk meanwhile.')}</span>{' '}
      <button type="button" className="link" onClick={onDismiss}>
        Dismiss
      </button>
    </Callout>
  );
}
