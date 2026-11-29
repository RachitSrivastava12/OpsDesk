import { AiStatusPanel } from './AiStatus.tsx';
import { CircleDollarSign, KeyRound, Plug, RefreshCw, ShoppingBag, Sparkles, Trash2, type LucideIcon } from 'lucide-react';
import { UnavailableBadge, GmailCard, OAuthResult, ShopifyCard, useCommerceStatus, type CommerceStatus } from './CommerceCards.tsx';
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, errorText } from '../lib/api.ts';
import { dateTime } from '../lib/format.ts';
import { useQuery } from '../lib/hooks.ts';
import { Link, setQuery, useLocation } from '../lib/router.tsx';
import { useSession } from '../lib/session.tsx';
import { Badge, Button, Callout, Card, ConfirmDialog, ErrorState, Input, PageHeader, SkeletonRows, useToast } from '../lib/ui.tsx';

interface IntegrationState {
  configured: boolean;
  status: 'UNVERIFIED' | 'VERIFIED' | 'FAILED' | null;
  secretHint: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  inUse: boolean;
  serverKeyAvailable: boolean;
}
interface Integrations {
  encryptionConfigured: boolean;
  openai: IntegrationState;
  openrouter?: IntegrationState;
  stripe: IntegrationState;
  aiProvider: string;
  aiModel?: string;
  paymentProvider: string;
  commerce?: CommerceStatus;
}

const META = {
  openai: { label: 'OpenAI API key', placeholder: 'sk-…', help: 'Verified by listing models (no cost). Stored encrypted; never shown again.' },
  openrouter: { label: 'OpenRouter API key', placeholder: 'sk-or-v1-…', help: 'Verified with OpenRouter’s key endpoint (no cost). Stored encrypted; never shown again.' },
  stripe: { label: 'Stripe test secret key', placeholder: 'sk_test_…', help: 'Test mode only: live keys are refused. Verified by reading your test balance.' },
};

export function CredentialForm({ provider, status, encryptionConfigured, onSaved }: { provider: 'openai' | 'openrouter' | 'stripe'; status: string | null; encryptionConfigured: boolean; onSaved: () => void }) {
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string }>();
  const meta = META[provider];
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setResult(undefined);
    try {
      const r = await api<{ status: string; lastError: string | null }>(`/api/integrations/${provider}`, { method: 'PUT', body: { secret } });
      setSecret('');
      setResult(r.status === 'VERIFIED' ? { ok: true, message: 'Verified with the provider and saved.' } : { ok: false, message: `The provider rejected this key: ${r.lastError ?? 'unknown error'}` });
      onSaved();
    } catch (err) {
      setResult({ ok: false, message: errorText(err) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="stack" style={{ gap: 8 }}>
      <label className="field-label" htmlFor={`${provider}-secret`}>
        {meta.label} {status === 'VERIFIED' && <Badge tone="good">Connected</Badge>}
      </label>
      <div className="row">
        <Input
          id={`${provider}-secret`}
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={status === 'VERIFIED' ? 'Enter a new key to replace the current one' : meta.placeholder}
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          disabled={!encryptionConfigured}
        />
        <Button type="submit" loading={busy} disabled={!secret.trim() || !encryptionConfigured}>
          Verify &amp; save
        </Button>
      </div>
      <p className="field-hint">{encryptionConfigured ? meta.help : 'Credential storage is disabled because the server has no ENCRYPTION_KEY. Ask your administrator to configure it.'}</p>
      {result && (
        <Callout tone={result.ok ? 'good' : 'bad'}>
          <span role="status">{result.message}</span>
        </Callout>
      )}
    </form>
  );
}

function StatusBadgeFor({ state }: { state?: IntegrationState }) {
  if (!state) return <Badge tone="warn">API update needed</Badge>;
  if (state.status === 'VERIFIED') return <Badge tone="good" dot>Connected</Badge>;
  if (state.status === 'FAILED') return <Badge tone="bad" dot>Verification failed</Badge>;
  if (state.serverKeyAvailable) return <Badge tone="good" dot>Configured on server</Badge>;
  return <Badge dot>Not connected</Badge>;
}

function Row({ icon: Icon, name, description, badge, children }: { icon: LucideIcon; name: string; description: ReactNode; badge: ReactNode; children?: ReactNode }) {
  return (
    <div className="integration">
      <div className="integration-logo">
        <Icon size={17} aria-hidden />
      </div>
      <div className="grow stack" style={{ gap: 10 }}>
        <div className="row-between wrap">
          <div>
            <div className="row" style={{ fontWeight: 600 }}>
              {name}
            </div>
            <div className="muted small">{description}</div>
          </div>
          {badge}
        </div>
        {children}
      </div>
    </div>
  );
}

function ProviderSection({ provider, state, encryptionConfigured, isAdmin, reload }: { provider: 'openai' | 'openrouter' | 'stripe'; state: IntegrationState; encryptionConfigured: boolean; isAdmin: boolean; reload: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const recheck = async () => {
    setBusy(true);
    try {
      const r = await api<{ status: string; lastError: string | null }>(`/api/integrations/${provider}/verify`, { method: 'POST' });
      toast(r.status === 'VERIFIED' ? { tone: 'good', title: 'Connection verified' } : { tone: 'bad', title: 'Verification failed', description: r.lastError ?? undefined });
      reload();
    } catch (e) {
      toast({ tone: 'bad', title: 'Could not verify', description: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  const disconnect = async () => {
    setBusy(true);
    try {
      await api(`/api/integrations/${provider}`, { method: 'DELETE' });
      toast({ tone: 'good', title: 'Credential removed' });
      setConfirm(false);
      reload();
    } catch (e) {
      toast({ tone: 'bad', title: 'Could not disconnect', description: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="stack" style={{ gap: 10 }}>
      {state.configured && (
        <div className="row wrap small muted" style={{ gap: 12 }}>
          <span className="row" style={{ gap: 6 }}>
            <KeyRound size={13} aria-hidden /> <span className="mono">{state.secretHint}</span>
          </span>
          {state.lastCheckedAt && <span>Last checked {dateTime(state.lastCheckedAt)}</span>}
          {state.inUse && <Badge tone="accent">In use</Badge>}
        </div>
      )}
      {state.status === 'FAILED' && state.lastError && <Callout tone="bad">{state.lastError}</Callout>}
      {!state.configured && state.serverKeyAvailable && <Callout tone="info">A server-wide key is configured. Its value is never sent to the browser.</Callout>}
      {isAdmin ? (
        <>
          {state.serverKeyAvailable && !state.configured && !showForm && <Button size="sm" variant="ghost" onClick={() => setShowForm(true)}>Use a workspace key instead</Button>}
          {(!state.serverKeyAvailable || state.configured || showForm) && <CredentialForm provider={provider} status={state.status} encryptionConfigured={encryptionConfigured} onSaved={reload} />}
          {state.configured && (
            <div className="row">
              <Button size="sm" icon={RefreshCw} onClick={recheck} loading={busy}>
                Re-check connection
              </Button>
              <Button size="sm" variant="ghost" icon={Trash2} onClick={() => setConfirm(true)} disabled={busy}>
                Disconnect
              </Button>
            </div>
          )}
        </>
      ) : (
        <p className="muted small">Only administrators can manage credentials.</p>
      )}
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        onConfirm={disconnect}
        busy={busy}
        tone="danger"
        title={`Disconnect ${provider === 'openai' ? 'OpenAI' : provider === 'openrouter' ? 'OpenRouter' : 'Stripe'}?`}
        description="The encrypted key is deleted from OpsDesk. If this workspace currently uses it, switch back to the simulated provider in Settings first."
        confirmLabel="Disconnect"
      />
    </div>
  );
}

export function IntegrationsPage() {
  const { session } = useSession();
  const { search } = useLocation();
  const isAdmin = session!.activeWorkspace!.role === 'ADMIN';
  const { data, error, loading, reload } = useQuery<Integrations>('/api/integrations');
  const commerce = useCommerceStatus(data?.commerce?.shopify.syncStatus === 'RUNNING' ? 2500 : 10_000);
  const status = commerce.data ?? data?.commerce;
  const refresh = () => {
    reload();
    commerce.reload();
  };
  return (
    <div className="page page-narrow">
      <PageHeader
        title="Integrations"
        description={
          <>
            Connect your store and support inbox. Agent permissions and safety limits live in{' '}
            <Link to="/app/settings?tab=agent" className="link">
              Settings
            </Link>
            .
          </>
        }
      />
      <OAuthResult search={search} onDismiss={() => setQuery({ connected: undefined, error: undefined, provider: undefined, shop: undefined })} />
      {error && <ErrorState message={error} onRetry={reload} />}
      {loading && (
        <Card padded={false}>
          <SkeletonRows rows={4} />
        </Card>
      )}
      {data && status && (
        <div className="stack-lg">
          {!data.encryptionConfigured && (
            <Callout tone="warn" title="Credential storage is disabled">
              The server has no ENCRYPTION_KEY, so store and mailbox connections cannot be saved. Ask the server administrator to set it (see README).
            </Callout>
          )}
          <Card title="Store" padded={false}>
            <ShopifyCard status={status} isAdmin={isAdmin} reload={refresh} initialShop={search.get('shop') ?? undefined} />
          </Card>
          <Card title="Support inbox" padded={false}>
            <GmailCard status={status} isAdmin={isAdmin} reload={refresh} />
          </Card>
          <Card title="AI" padded={false}>
            <div className="card-body">
              <AiStatusPanel
                activeProvider={data.aiProvider as 'MOCK' | 'OPENAI' | 'OPENROUTER'}
                activeModel={data.aiModel ?? ''}
                isAdmin={isAdmin}
                usesWorkspaceKey={(data.aiProvider === 'OPENROUTER' ? data.openrouter?.status : data.openai?.status) === 'VERIFIED'}
              />
            </div>
            <details className="advanced">
              <summary>Advanced: use your own AI provider key</summary>
              <Row icon={Sparkles} name="Simulated AI" description="Deterministic decision engine. No external calls, no cost. Used by demo workspaces." badge={data.aiProvider === 'MOCK' ? <Badge tone="accent">Active</Badge> : <Badge>Available</Badge>} />
              <Row icon={Sparkles} name="OpenRouter (own key)" description="Optional. Without it, the server-managed key above is used within this workspace’s daily quota." badge={<StatusBadgeFor state={data.openrouter} />}>
                {data.openrouter && <ProviderSection provider="openrouter" state={data.openrouter} encryptionConfigured={data.encryptionConfigured} isAdmin={isAdmin} reload={reload} />}
              </Row>
              <Row icon={Sparkles} name="OpenAI (own key)" description="Real tool-calling models using your API key. Usage is billed by OpenAI." badge={<StatusBadgeFor state={data.openai} />}>
                <ProviderSection provider="openai" state={data.openai} encryptionConfigured={data.encryptionConfigured} isAdmin={isAdmin} reload={reload} />
              </Row>
            </details>
          </Card>
          <Card title="Refunds and payments" padded={false}>
            {!status.demo && !status.shopify.comingSoon && (
              <Row
                icon={ShoppingBag}
                name="Shopify refunds"
                description="Refunds for Shopify orders are always issued through Shopify (never Stripe), after a human approves them. Test orders (development stores) move no money."
                badge={
                  !status.shopify.canRefund ? (
                    <Badge>Needs a connected store</Badge>
                  ) : status.payments.livePaymentsEnabled && status.payments.livePaymentsServerAllowed ? (
                    <Badge tone="warn" dot>Live refunds enabled</Badge>
                  ) : (
                    <Badge tone="good" dot>Test orders only</Badge>
                  )
                }
              >
                {status.shopify.canRefund && !(status.payments.livePaymentsEnabled && status.payments.livePaymentsServerAllowed) && (
                  <p className="muted small">
                    Real-money refunds are off.{' '}
                    {status.payments.livePaymentsServerAllowed
                      ? 'An administrator can enable them in Settings → Agent.'
                      : 'They are disabled on this server; refunds of real orders are requested by the agent and issued by a teammate in Shopify.'}
                  </p>
                )}
              </Row>
            )}
            {(status.demo || !status.payments.comingSoon) && (
              <Row icon={CircleDollarSign} name="Simulated payments" description="Refunds of sample orders are recorded with a simulated reference. No money moves." badge={data.paymentProvider === 'MOCK' ? <Badge tone="accent">Active for sample orders</Badge> : <Badge>Available</Badge>} />
            )}
            {!status.payments.comingSoon && (
              <Row icon={CircleDollarSign} name="Stripe (test mode)" description="For non-Shopify orders that carry a Stripe PaymentIntent. Test keys only; live keys are refused." badge={<StatusBadgeFor state={data.stripe} />}>
                <ProviderSection provider="stripe" state={data.stripe} encryptionConfigured={data.encryptionConfigured} isAdmin={isAdmin} reload={reload} />
              </Row>
            )}
            {!status.demo && status.shopify.comingSoon && status.payments.comingSoon && (
              <Row
                icon={CircleDollarSign}
                name="Automated refund execution"
                description="Not enabled on this server. The agent can only request a refund; a teammate approves it and issues it in your store. OpsDesk never tells a customer a refund happened unless it did."
                badge={<UnavailableBadge />}
              />
            )}
          </Card>
          {status.recentErrors.length > 0 && (
            <Card title="Recent integration errors">
              <ul className="stack" style={{ gap: 6 }}>
                {status.recentErrors.map((e, i) => (
                  <li key={i} className="small">
                    <span className="mono">{e.topic}</span> · {dateTime(e.at)} · <span className="muted">{e.error}</span>
                  </li>
                ))}
              </ul>
            </Card>
          )}
          <Card title="Agent tools" padded={false}>
            <Row
              icon={Plug}
              name="Model Context Protocol"
              description="OpsDesk’s business tools (customer and order lookup, refund policy, approvals, replies) are served by a built-in MCP server. The model never gets direct access to Shopify, Gmail or payment APIs."
              badge={<Badge tone="good">Built in</Badge>}
            />
          </Card>
        </div>
      )}
    </div>
  );
}
