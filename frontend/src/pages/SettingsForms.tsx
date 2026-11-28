// Policy and agent-limit forms shared by onboarding and Settings. Values map 1:1 to
// PATCH /api/workspace fields, which the backend validates and enforces.
import type { ReactNode } from 'react';
import type { WorkspaceSettings } from '../lib/api.ts';
import { Input, Select, Switch } from '../lib/ui.tsx';

export type Draft = WorkspaceSettings['settings'];

function Row({ title, help, children, htmlFor }: { title: string; help: ReactNode; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="setting-row">
      <div>
        <label className="setting-title" htmlFor={htmlFor}>
          {title}
        </label>
        <p className="setting-help">{help}</p>
      </div>
      <div>{children}</div>
    </div>
  );
}

const intOr = (v: string, fallback: number) => (v === '' || Number.isNaN(Number(v)) ? fallback : Math.round(Number(v)));

export function PolicyFields({ draft, onChange, disabled }: { draft: Draft; onChange: (d: Draft) => void; disabled?: boolean }) {
  return (
    <div>
      <Row title="Refund window" htmlFor="refundWindowDays" help="Orders are eligible for a refund this many days after delivery (or after purchase if not yet delivered). Applies to every new policy check.">
        <div className="input-group">
          <Input id="refundWindowDays" type="number" min={1} max={365} value={draft.refundWindowDays} disabled={disabled} onChange={(e) => onChange({ ...draft, refundWindowDays: intOr(e.target.value, 0) })} />
          <span className="input-suffix">days</span>
        </div>
      </Row>
      <Row title="Automated refund limit" htmlFor="maxAgentRefund" help="Refunds above this amount are never proposed by the agent; they must be handled by your team manually. Every refund still requires human approval.">
        <div className="input-group">
          <Input
            id="maxAgentRefund"
            type="number"
            min={1}
            step={1}
            value={Math.round(draft.maxAgentRefundCents / 100)}
            disabled={disabled}
            onChange={(e) => onChange({ ...draft, maxAgentRefundCents: intOr(e.target.value, 0) * 100 })}
          />
          <span className="input-suffix">USD</span>
        </div>
      </Row>
      <Row title="Allow cancellation requests" help="When off, the agent cannot propose cancelling an order, even if the customer asks. Cancellations of paid orders include a refund and always require approval.">
        <Switch label="Allow cancellation requests" checked={draft.allowCancellations} disabled={disabled} onChange={(v) => onChange({ ...draft, allowCancellations: v })} />
      </Row>
    </div>
  );
}

export function AgentFields({ draft, onChange, disabled, openAiReady, openRouterReady = false, openRouterModel = '', showProviderFields = true }: { draft: Draft; onChange: (d: Draft) => void; disabled?: boolean; openAiReady: boolean; openRouterReady?: boolean; openRouterModel?: string; showProviderFields?: boolean }) {
  return (
    <div>
      {showProviderFields && <Row
        title="AI engine"
        htmlFor="aiProvider"
        help={
          'Simulated mode makes no external calls. OpenAI and OpenRouter use real models and your connected credentials.'
        }
      >
        <Select id="aiProvider" value={draft.aiProvider} disabled={disabled} onChange={(e) => onChange({ ...draft, aiProvider: e.target.value as Draft['aiProvider'], aiModel: e.target.value === draft.aiProvider ? draft.aiModel : e.target.value === 'OPENROUTER' ? openRouterModel : e.target.value === 'OPENAI' ? 'gpt-4.1-mini' : draft.aiModel })}>
          <option value="MOCK">Simulated (deterministic)</option>
          <option value="OPENAI" disabled={!openAiReady}>
            OpenAI{openAiReady ? '' : ' (not connected)'}
          </option>
          <option value="OPENROUTER" disabled={!openRouterReady}>
            OpenRouter{openRouterReady ? '' : ' (not connected)'}
          </option>
        </Select>
      </Row>}
      {showProviderFields && draft.aiProvider !== 'MOCK' && (
        <Row title="Model" htmlFor="aiModel" help={draft.aiProvider === 'OPENROUTER' ? 'Enter a current OpenRouter model ID with tool support. Use a :free variant to avoid model charges.' : 'Any OpenAI chat model that supports tool calling.'}>
          <Input id="aiModel" value={draft.aiModel} disabled={disabled} onChange={(e) => onChange({ ...draft, aiModel: e.target.value.trim() })} />
        </Row>
      )}
      <Row title="Maximum steps per run" htmlFor="maxAgentSteps" help="Each step is one model decision. The run fails safely if it reaches this limit. Applies to new runs.">
        <Input id="maxAgentSteps" type="number" min={3} max={50} value={draft.maxAgentSteps} disabled={disabled} onChange={(e) => onChange({ ...draft, maxAgentSteps: intOr(e.target.value, 0) })} />
      </Row>
      <Row title="Maximum tool calls per run" htmlFor="maxToolCalls" help="Further tool calls are denied and recorded in the audit log.">
        <Input id="maxToolCalls" type="number" min={5} max={200} value={draft.maxToolCallsPerRun} disabled={disabled} onChange={(e) => onChange({ ...draft, maxToolCallsPerRun: intOr(e.target.value, 0) })} />
      </Row>
      <Row title="Run timeout" htmlFor="timeout" help="Each processing attempt is aborted after this long and retried a limited number of times.">
        <div className="input-group">
          <Input
            id="timeout"
            type="number"
            min={10}
            max={600}
            value={Math.round(draft.agentTimeoutMs / 1000)}
            disabled={disabled}
            onChange={(e) => onChange({ ...draft, agentTimeoutMs: intOr(e.target.value, 0) * 1000 })}
          />
          <span className="input-suffix">seconds</span>
        </div>
      </Row>
    </div>
  );
}

export const policyKeys = ['refundWindowDays', 'maxAgentRefundCents', 'allowCancellations'] as const;
export const agentKeys = ['aiProvider', 'aiModel', 'maxAgentSteps', 'maxToolCallsPerRun', 'agentTimeoutMs'] as const;
export const pick = (d: Draft, keys: readonly (keyof Draft)[]) => Object.fromEntries(keys.map((k) => [k, d[k]]));
