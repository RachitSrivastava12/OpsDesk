// Shopify and Gmail connection cards. Used on the Integrations page and during onboarding.
// Every state shown here comes from the server; nothing is reported as connected unless the
// workspace actually completed authorization (and, for "Operational", a successful sync).

import { Inbox, Link2, Mail, RefreshCw, ShoppingBag, Trash2, type LucideIcon } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, errorText } from '../lib/api.ts';
import { dateTime, relative } from '../lib/format.ts';
import { useQuery } from '../lib/hooks.ts';
import { Badge, Button, Callout, ConfirmDialog, Field, Input, Select, Switch, useToast } from '../lib/ui.tsx';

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
          {s.webhookError && !s.webhooksRegisteredAt && <p className="muted small">{s.webhookError}</p>}
          {isAdmin && (
            <div className="row wrap">
              <Button size="sm" icon={RefreshCw} onClick={() => sync(false)} loading={busy === 'sync'} disabled={s.syncStatus === 'RUNNING'}>
                Sync now
              </Button>
              <Button size="sm" variant="ghost" onClick={() => sync(true)} loading={busy === 'full'} disabled={s.syncStatus === 'RUNNING'}>
                Full re-sync
              </Button>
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

function LabelPicker({ status, reload }: { status: CommerceStatus['gmail']; reload: () => void }) {
  const toast = useToast();
  const labels = useQuery<{ labels: { id: string; name: string; type: string }[] }>('/api/integrations/gmail/labels');
  const [labelId, setLabelId] = useState(status.labelId ?? '');
  const [days, setDays] = useState(String(status.backfillDays));
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!labelId && labels.data?.labels.length) setLabelId(labels.data.labels.find((l) => /support|help|customer/i.test(l.name))?.id ?? '');
  }, [labels.data, labelId]);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api('/api/integrations/gmail/settings', { method: 'PUT', body: { labelId, backfillDays: Number(days) } });
      toast({ tone: 'good', title: 'Ingestion settings saved', description: 'OpsDesk is importing matching emails now.' });
      reload();
    } catch (err) {
      toast({ tone: 'bad', title: 'Could not save', description: errorText(err) });
    } finally {
      setBusy(false);
    }
  };
  if (labels.error) return <Callout tone="bad">{labels.error}</Callout>;
  return (
    <form onSubmit={save} className="stack" style={{ gap: 10 }}>
      <div className="grid-2">
        <Field label="Import emails with this label" htmlFor="gmail-label" hint="Use a dedicated label (e.g. “Support”) with a Gmail filter, so personal mail is never imported.">
          <Select id="gmail-label" value={labelId} onChange={(e) => setLabelId(e.target.value)} disabled={labels.loading}>
            <option value="">{labels.loading ? 'Loading labels…' : 'Choose a label'}</option>
            {labels.data?.labels.map((l) => (
              <option key={l.id} value={l.id}>
                {l.type === 'system' ? `${l.name} (entire inbox)` : l.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Import recent history" htmlFor="gmail-days" hint="Only emails newer than this are imported on first sync (max 50).">
          <Select id="gmail-days" value={days} onChange={(e) => setDays(e.target.value)}>
            <option value="0">None: only new emails</option>
            <option value="1">Last 24 hours</option>
            <option value="2">Last 2 days</option>
            <option value="7">Last 7 days</option>
          </Select>
        </Field>
      </div>
      <div>
        <Button type="submit" variant="primary" loading={busy} disabled={!labelId}>
          {status.labelId ? 'Save ingestion settings' : 'Start importing'}
        </Button>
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
              ['Imports', g.labelName ? `Label “${g.labelName}”` : 'Nothing yet: choose a label'],
              ['Last check', g.lastSyncAt ? `${relative(g.lastSyncAt)} (${dateTime(g.lastSyncAt)})` : 'Not yet'],
              ['Tickets from email', String(g.ingestedTickets)],
              ['New mail detection', g.pushConfigured && g.watchExpiresAt && !g.watchError ? 'Push notifications (Pub/Sub) + polling' : 'Polling every minute'],
              ['Capabilities', 'Read support emails · Send replies (Gmail accepts them; delivery is not confirmed)'],
            ]}
          />
          {(g.status === 'ERROR' || g.syncStatus === 'FAILED') && (
            <Callout tone="warn" title="The last mailbox check failed">
              {g.lastError ?? 'Unknown error'}. OpsDesk retries automatically.
            </Callout>
          )}
          {g.watchError && <p className="muted small">{g.watchError}</p>}
          {isAdmin && (!g.labelId || editing) && <LabelPicker status={g} reload={() => (setEditing(false), reload())} />}
          {isAdmin && g.labelId && (
            <div className="row-between wrap" style={{ gap: 10 }}>
              <Switch checked={g.automationEnabled} onChange={setAutomation} disabled={busy === 'auto'} label="Let the agent answer new emails automatically" />
              <div className="row wrap">
                <Button size="sm" icon={Inbox} onClick={sync} loading={busy === 'sync'}>
                  Check for new email
                </Button>
                {!editing && (
                  <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
                    Change label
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
              <p className="muted small">OpsDesk asks for permission to read and send email. After connecting, you choose which label to import; nothing is imported before that.</p>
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
      <span role="status">{error ?? (provider === 'gmail' ? 'Now choose which label OpsDesk should import.' : 'The first synchronization is running. You can keep using OpsDesk meanwhile.')}</span>{' '}
      <button type="button" className="link" onClick={onDismiss}>
        Dismiss
      </button>
    </Callout>
  );
}
