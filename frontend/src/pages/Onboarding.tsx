import { ArrowLeft, ArrowRight, Check, LogOut } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, errorText, type Session, type WorkspaceSettings } from '../lib/api.ts';
import { money } from '../lib/format.ts';
import { navigate, setQuery, useLocation } from '../lib/router.tsx';
import { useSession } from '../lib/session.tsx';
import { Button, Callout, Card, cx, Field, Input, Skeleton, Switch, useToast } from '../lib/ui.tsx';
import { GmailCard, HealthBadge, ingestionSummary, OAuthResult, ShopifyCard, useCommerceStatus, type CommerceStatus } from './CommerceCards.tsx';
import { BrandMark } from './Landing.tsx';
import { AgentFields, agentKeys, pick, PolicyFields, policyKeys, type Draft } from './SettingsForms.tsx';

// Regular workspaces start empty: customers and orders come only from a connected Shopify store
// (when the server enables it). Fictional sample data exists only in the separate interactive demo.
const STEPS = ['Create a workspace', 'Connect your store', 'Connect support email', 'Refund & cancellation policies', 'Agent permissions & safety', 'Review and activate'];
const STORE = 1;
const EMAIL = 2;
const POLICIES = 3;
const AGENT = 4;
const REVIEW = 5;

/** What the review step says about refunds, based on what the server and the store actually allow. */
function refundSummary(status: CommerceStatus | undefined) {
  const shopify = status?.shopify;
  if (shopify?.shop && shopify.canRefund) {
    if (status!.payments.livePaymentsServerAllowed && status!.payments.livePaymentsEnabled) return 'The agent requests a refund; after you approve it, OpsDesk issues it through Shopify (test and real-money orders).';
    if (status!.payments.shopifyTestRefunds) return 'The agent requests a refund; after you approve it, OpsDesk issues it through Shopify for test orders only. Real-money refunds are off: you issue those in Shopify.';
  }
  return 'The agent can only request a refund; you approve it and issue it in your store.';
}

/** Where to resume after an OAuth redirect back into onboarding. */
const returningStep = (search: URLSearchParams) => ((search.get('provider') ?? search.get('connected')) === 'gmail' ? EMAIL : STORE);

const aiLabel = (s: WorkspaceSettings['settings']) => (s.aiProvider === 'MOCK' ? 'Simulated AI (no external calls)' : `${s.aiProvider === 'OPENROUTER' ? 'OpenRouter' : 'OpenAI'} · ${s.aiModel} (managed by OpsDesk)`);

function StepHeader({ step, title, children }: { step: number; title: string; children?: ReactNode }) {
  return (
    <div>
      <p className="eyebrow">
        Step {step + 1} of {STEPS.length}
      </p>
      <h1 className="page-title">{title}</h1>
      {children && <p className="page-description">{children}</p>}
    </div>
  );
}

export function OnboardingPage() {
  const { session, apply, refresh, signOut } = useSession();
  const { search } = useLocation();
  const toast = useToast();
  const creatingNew = search.get('new') === '1';
  const needsWorkspace = creatingNew || !session!.activeWorkspace;
  const [step, setStep] = useState(needsWorkspace ? 0 : returningStep(search));
  const [ws, setWs] = useState<WorkspaceSettings>();
  const [draft, setDraft] = useState<Draft>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [name, setName] = useState('');
  const isAdmin = session!.activeWorkspace?.role === 'ADMIN';
  // Only once a workspace exists (before that the API has no workspace to report on).
  const commerce = useCommerceStatus(step === STORE || step === EMAIL || step === REVIEW ? 3000 : 0, step >= STORE && Boolean(session!.activeWorkspace));

  const loadWorkspace = async () => {
    const w = await api<WorkspaceSettings>('/api/workspace');
    setWs(w);
    setDraft(w.settings);
  };
  useEffect(() => {
    if (step > 0 && !ws) loadWorkspace().catch((e) => setError(errorText(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const createWorkspace = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const s = await api<Session>('/api/workspaces', { method: 'POST', body: { name } });
      apply(s);
      setWs(undefined);
      history.replaceState(null, '', '/onboarding');
      setStep(STORE);
    });
  };

  const save = (keys: readonly (keyof Draft)[], next: number) =>
    run(async () => {
      const w = await api<WorkspaceSettings>('/api/workspace', { method: 'PATCH', body: pick(draft!, keys) });
      setWs(w);
      setDraft(w.settings);
      setStep(next);
    });

  const finish = () =>
    run(async () => {
      await api('/api/workspace/onboarding/complete', { method: 'POST' });
      await refresh();
      navigate('/app/overview');
    });

  const serverAi = ws?.server.configuredAiProviders ?? [];
  const status = commerce.data;
  const go = (n: number) => {
    setQuery({ connected: undefined, error: undefined, provider: undefined });
    setStep(n);
  };

  return (
    <div className="onboarding">
      <aside className="onboarding-aside">
        <BrandMark />
        <ol className="ob-steps" aria-label="Setup progress">
          {STEPS.map((label, i) => (
            <li key={label} className={cx('ob-step', i === step && 'current', i < step && 'done')} aria-current={i === step ? 'step' : undefined}>
              <span className="ob-step-num">{i < step ? <Check size={12} /> : i + 1}</span>
              <span className="ob-step-label">{label}</span>
            </li>
          ))}
        </ol>
        <div style={{ marginTop: 'auto' }} className="row">
          <Button
            variant="ghost"
            size="sm"
            icon={LogOut}
            onClick={async () => {
              await signOut();
              navigate('/');
            }}
          >
            Sign out
          </Button>
        </div>
      </aside>
      <main className="onboarding-main">
        {error && (
          <div style={{ marginBottom: 16 }}>
            <Callout tone="bad">
              <span role="alert">{error}</span>
            </Callout>
          </div>
        )}
        {step > 0 && !isAdmin && (
          <Callout tone="warn" title="Waiting for an administrator">
            You are a viewer in {session!.activeWorkspace?.name}. An administrator needs to finish setting up this workspace.
          </Callout>
        )}

        {step === 0 && (
          <form onSubmit={createWorkspace} className="stack-lg">
            <StepHeader step={0} title="Create your workspace">
              A workspace holds your store’s customers, orders, support tickets and settings. Data never crosses between workspaces.
            </StepHeader>
            <Field label="Workspace name" htmlFor="ws-name" hint="Usually your store or company name. You can change it later.">
              <Input id="ws-name" value={name} onChange={(e) => setName(e.target.value)} minLength={2} maxLength={80} autoFocus placeholder="e.g. Northstar Outfitters" />
            </Field>
            <div className="row">
              {creatingNew && session!.activeWorkspace?.onboardingCompleted && (
                <Button type="button" variant="ghost" icon={ArrowLeft} onClick={() => navigate('/app/overview')}>
                  Back to dashboard
                </Button>
              )}
              <Button variant="primary" type="submit" loading={busy} disabled={name.trim().length < 2}>
                Create workspace <ArrowRight size={14} />
              </Button>
            </div>
          </form>
        )}

        {step > 0 && isAdmin && !draft && (
          <div className="stack">
            <Skeleton width="40%" height={20} />
            <Skeleton height={80} />
          </div>
        )}

        {step === STORE && isAdmin && (
          <div className="stack-lg">
            <StepHeader step={STORE} title="Connect your store">
              Connect your Shopify store so OpsDesk can import its customers and orders and keep them in sync. The agent uses them to answer order questions from the customer who wrote in.
            </StepHeader>
            {(search.get('provider') ?? search.get('connected')) === 'shopify' && (
              <OAuthResult search={search} onDismiss={() => setQuery({ connected: undefined, error: undefined, provider: undefined, shop: undefined })} />
            )}
            {status ? <Card padded={false}><ShopifyCard status={status} isAdmin reload={commerce.reload} initialShop={search.get('shop') ?? undefined} /></Card> : <Skeleton height={120} />}
            {status && !status.shopify.comingSoon && status.shopify.serverConfigured && !status.shopify.shop && (
              <p className="muted small">You can skip this and connect a store later in Integrations. Without a store the workspace has no customers or orders; OpsDesk never adds sample data to it.</p>
            )}
            <div className="row">
              <Button variant={status?.shopify.shop ? 'primary' : 'secondary'} onClick={() => go(EMAIL)}>
                {status?.shopify.shop ? 'Continue' : 'Skip for now'} <ArrowRight size={14} />
              </Button>
            </div>
          </div>
        )}

        {step === EMAIL && isAdmin && (
          <div className="stack-lg">
            <StepHeader step={EMAIL} title="Connect your support email">
              Connect the Gmail or Google Workspace mailbox your customers write to. Then choose what OpsDesk imports: every incoming email (best for a dedicated support address) or only emails with a Gmail label (for personal or shared mailboxes).
            </StepHeader>
            {(search.get('provider') ?? search.get('connected')) === 'gmail' && (
              <OAuthResult search={search} onDismiss={() => setQuery({ connected: undefined, error: undefined, provider: undefined })} />
            )}
            {status ? <Card padded={false}><GmailCard status={status} isAdmin reload={commerce.reload} /></Card> : <Skeleton height={120} />}
            {serverAi.length > 0 && draft && draft.aiProvider !== 'MOCK' && (
              <Callout tone="good">AI is managed by OpsDesk ({aiLabel(ws!.settings)}). You don’t need an AI account or API key.</Callout>
            )}
            <div className="row">
              <Button variant="ghost" icon={ArrowLeft} onClick={() => go(STORE)}>
                Back
              </Button>
              <Button variant={status?.gmail.ingestionConfigured ? 'primary' : 'secondary'} onClick={() => go(POLICIES)}>
                {status?.gmail.ingestionConfigured ? 'Continue' : 'Skip for now'} <ArrowRight size={14} />
              </Button>
            </div>
          </div>
        )}

        {step === POLICIES && draft && isAdmin && (
          <div className="stack-lg">
            <StepHeader step={POLICIES} title="Refund and cancellation policies">
              OpsDesk checks these rules every time the agent evaluates a refund or cancellation. The AI cannot override them, and every refund still needs your approval.
            </StepHeader>
            <PolicyFields draft={draft} onChange={setDraft} />
            <div className="row">
              <Button variant="ghost" icon={ArrowLeft} onClick={() => go(EMAIL)}>
                Back
              </Button>
              <Button variant="primary" loading={busy} onClick={() => save(policyKeys, AGENT)}>
                Save and continue <ArrowRight size={14} />
              </Button>
            </div>
          </div>
        )}

        {step === AGENT && draft && isAdmin && (
          <div className="stack-lg">
            <StepHeader step={AGENT} title="Agent permissions and safety">
              The agent can look up the customer who wrote in, check your policies and draft replies. It can only <strong>request</strong> refunds and cancellations; a teammate approves each one.
            </StepHeader>
            <Callout tone="info" title="Always enforced">
              Customer identity checks before any financial request · approval for every refund · an emergency stop that halts all agent activity · daily AI usage limits · live (real-money) refunds off by default.
            </Callout>
            <AgentFields draft={draft} onChange={setDraft} openAiReady={false} openRouterReady={serverAi.some((p) => p.provider === 'OPENROUTER')} openRouterModel={serverAi.find((p) => p.provider === 'OPENROUTER')?.model} showProviderFields={serverAi.length > 1} />
            <div className="row">
              <Button variant="ghost" icon={ArrowLeft} onClick={() => go(POLICIES)}>
                Back
              </Button>
              <Button variant="primary" loading={busy} onClick={() => save(agentKeys, REVIEW)}>
                Save and continue <ArrowRight size={14} />
              </Button>
            </div>
          </div>
        )}

        {step === REVIEW && ws && isAdmin && (
          <div className="stack-lg">
            <StepHeader step={REVIEW} title="Review and activate">
              Here is how {ws.name} is set up.
            </StepHeader>
            <div className="card">
              <div className="card-body">
                <dl className="dl">
                  {(
                    [
                      ['Store', status?.shopify.shop ? <span className="row" style={{ gap: 8 }}>{status.shopify.shop} <HealthBadge health={status.shopify.health} /></span> : status?.shopify.comingSoon || !status?.shopify.serverConfigured ? 'Not available on this server: no customers or orders are imported' : 'Not connected: connect a store in Integrations to import customers and orders'],
                      ['Support email', status?.gmail.mailbox ? <span className="row" style={{ gap: 8 }}>{status.gmail.mailbox} · {ingestionSummary(status.gmail)} <HealthBadge health={status.gmail.health} /></span> : 'Not connected: replies are recorded as simulated, not sent'],
                      ['AI', aiLabel(ws.settings)],
                      ['Refunds', refundSummary(status)],
                      ['Refund window', `${ws.settings.refundWindowDays} days`],
                      ['Automated refund limit', money(ws.settings.maxAgentRefundCents)],
                      ['Cancellation requests', ws.settings.allowCancellations ? 'Allowed (with approval)' : 'Not allowed'],
                      ['Limits', `${ws.settings.maxAgentSteps} steps · ${ws.settings.maxToolCallsPerRun} tool calls · ${Math.round(ws.settings.agentTimeoutMs / 1000)} s per run`],
                    ] as [string, ReactNode][]
                  ).map(([k, v]) => (
                    <div key={k} className="dl-row">
                      <dt>{k}</dt>
                      <dd>{v}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            </div>
            {status?.gmail.ingestionConfigured && (
              <Card>
                <Switch
                  checked={status.gmail.automationEnabled}
                  label="Activate automation: let the agent answer new support emails automatically"
                  onChange={(on) =>
                    void run(async () => {
                      await api('/api/workspace', { method: 'PATCH', body: { emailAutomationEnabled: on } });
                      commerce.reload();
                    })
                  }
                />
                <p className="muted small" style={{ marginTop: 8 }}>
                  When off, new emails become tickets and wait for a teammate to start the agent. You can change this any time in Integrations.
                  {status.gmail.ingestionMode === 'ALL_INBOX' && ' This mailbox imports all incoming email, so when on, the agent replies automatically to anyone who writes to it (automated mail is skipped).'}
                </p>
              </Card>
            )}
            <div className="row">
              <Button variant="ghost" icon={ArrowLeft} onClick={() => go(AGENT)}>
                Back
              </Button>
              <Button variant="primary" loading={busy} onClick={finish}>
                Open the dashboard <ArrowRight size={14} />
              </Button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
