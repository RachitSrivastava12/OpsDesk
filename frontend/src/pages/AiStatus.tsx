// Live status of the AI used by this workspace. Shows provider, model and a real connection check
// performed by the server (key accepted, model available, tool support, free/paid). Never shows keys.
import { RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { api, errorText } from '../lib/api.ts';
import { relative } from '../lib/format.ts';
import { useQuery } from '../lib/hooks.ts';
import { Badge, Button, Callout, Skeleton, useToast } from '../lib/ui.tsx';

export interface AiProviderStatus {
  provider: 'OPENAI' | 'OPENROUTER';
  model: string;
  status: 'connected' | 'error' | 'unchecked';
  keyValid: boolean | null;
  modelFound: boolean | null;
  supportsTools: boolean | null;
  free: boolean | null;
  checkedAt: string | null;
  error: string | null;
}

export const providerName = (p: string) => (p === 'OPENROUTER' ? 'OpenRouter' : p === 'OPENAI' ? 'OpenAI' : p === 'MOCK' ? 'Simulated AI' : p);

export function useAiStatus() {
  return useQuery<{ providers: AiProviderStatus[] }>('/api/ai/status');
}

export function AiStatusPanel({
  activeProvider,
  activeModel,
  isAdmin,
  usesWorkspaceKey,
}: {
  activeProvider: 'MOCK' | 'OPENAI' | 'OPENROUTER';
  activeModel: string;
  isAdmin: boolean;
  /** True when the workspace uses its own connected key rather than the server key. */
  usesWorkspaceKey?: boolean;
}) {
  const toast = useToast();
  const status = useAiStatus();
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<AiProviderStatus[]>();
  const providers = fresh ?? status.data?.providers;
  const server = providers?.find((p) => p.provider === activeProvider);
  const usingServerKey = activeProvider !== 'MOCK' && !usesWorkspaceKey && server && server.model === activeModel;

  const recheck = async () => {
    setBusy(true);
    try {
      const r = await api<{ providers: AiProviderStatus[] }>('/api/ai/status/refresh', { method: 'POST' });
      setFresh(r.providers);
      const s = r.providers.find((p) => p.provider === activeProvider);
      if (s) toast(s.status === 'connected' ? { tone: 'good', title: `${providerName(s.provider)} connection verified` } : { tone: 'bad', title: 'Connection check failed', description: s.error ?? undefined });
    } catch (e) {
      toast({ tone: 'bad', title: 'Could not check the connection', description: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  let badge = <Badge dot>Not checked</Badge>;
  if (activeProvider === 'MOCK') badge = <Badge tone="neutral">Simulated · no external calls</Badge>;
  else if (!usingServerKey) badge = <Badge tone="info">Workspace credential</Badge>;
  else if (server?.status === 'connected') badge = <Badge tone="good" dot>Connected</Badge>;
  else if (server?.status === 'error') badge = <Badge tone="bad" dot>Connection error</Badge>;

  return (
    <div className="ai-status" aria-live="polite">
      <div className="row-between wrap" style={{ gap: 12 }}>
        <div style={{ minWidth: 0 }}>
          <div className="json-label">Active AI</div>
          <div className="row wrap" style={{ gap: 8 }}>
            <strong style={{ fontSize: 15 }}>{providerName(activeProvider)}</strong>
            <span className="mono small truncate">{activeProvider === 'MOCK' ? 'mock-deterministic-v1' : activeModel}</span>
          </div>
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          {status.loading && activeProvider !== 'MOCK' ? <Skeleton width={110} height={20} /> : badge}
          {usingServerKey && server?.free === true && <Badge tone="good">Free model</Badge>}
          {usingServerKey && server?.free === false && <Badge tone="warn">Paid model</Badge>}
          {usingServerKey && server?.supportsTools && <Badge>Tool calling</Badge>}
        </div>
      </div>
      {usingServerKey && (
        <div className="row-between wrap small muted" style={{ marginTop: 10, gap: 8 }}>
          <span>
            Uses the server-managed {providerName(activeProvider)} key (never shown to browsers)
            {server?.checkedAt ? ` · checked ${relative(server.checkedAt)}` : ''}
          </span>
          {isAdmin && (
            <Button size="sm" variant="ghost" icon={RefreshCw} onClick={recheck} loading={busy}>
              Re-check
            </Button>
          )}
        </div>
      )}
      {usingServerKey && server?.status === 'error' && server.error && (
        <div style={{ marginTop: 10 }}>
          <Callout tone="bad" title="Real AI runs will fail until this is fixed">
            {server.error}. OpsDesk never falls back to simulated AI or another model: runs fail visibly instead.
          </Callout>
        </div>
      )}
      {usingServerKey && server?.free === false && (
        <div style={{ marginTop: 10 }}>
          <Callout tone="warn">This model is billed per token by OpenRouter. Choose a model ending in :free on the server to avoid charges.</Callout>
        </div>
      )}
      {status.error && <p className="small" style={{ color: 'var(--bad)', marginTop: 8 }}>{status.error}</p>}
    </div>
  );
}
