// Fetch wrapper for the OpsDesk API. Authentication is an HttpOnly session cookie set by the
// server; this code never sees it. Writes carry the per-session CSRF token.

let csrfToken = '';
export const setCsrfToken = (t: string) => (csrfToken = t);

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: string[],
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const method = init.method ?? 'GET';
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      signal: init.signal,
      headers: {
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(method !== 'GET' && csrfToken ? { 'x-csrf-token': csrfToken } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError(0, 'Cannot reach the OpsDesk server. Check your connection and try again.');
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/auth/')) window.dispatchEvent(new Event('opsdesk:unauthorized'));
    throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`, data?.details);
  }
  return data as T;
}

export const errorText = (e: unknown) => (e instanceof ApiError && e.details?.length ? e.details.join(' · ') : e instanceof Error ? e.message : String(e));

// ---- Types returned by the API ---------------------------------------------------------------
export type Json = Record<string, unknown>;
export type Role = 'ADMIN' | 'VIEWER';

export interface Workspace {
  id: string;
  name: string;
  slug: string;
  role: Role;
  isDemo: boolean;
}
export interface Session {
  account: { id: string; name: string; email: string; isDemo: boolean };
  csrfToken: string;
  sessionExpiresAt: string;
  workspaces: Workspace[];
  activeWorkspace: (Workspace & { agentPaused: boolean; onboardingCompleted: boolean }) | null;
}

export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  statusCounts?: Record<string, number>;
}

export interface WorkspaceSettings {
  id: string;
  name: string;
  slug: string;
  isDemo: boolean;
  agentPaused: boolean;
  pausedAt: string | null;
  onboardingCompleted: boolean;
  intakeUrl: string;
  settings: {
    aiProvider: 'MOCK' | 'OPENAI' | 'OPENROUTER';
    aiModel: string;
    paymentProvider: 'MOCK' | 'STRIPE';
    refundWindowDays: number;
    maxAgentRefundCents: number;
    allowCancellations: boolean;
    maxAgentSteps: number;
    maxToolCallsPerRun: number;
    agentTimeoutMs: number;
    livePaymentsEnabled?: boolean;
    emailAutomationEnabled?: boolean;
  };
  server: {
    agentEnabledGlobally: boolean;
    encryptionConfigured: boolean;
    openrouterModel?: string;
    configuredAiProviders?: { provider: 'OPENAI' | 'OPENROUTER'; model: string }[];
    livePaymentsAllowed?: boolean;
    features?: { shopify: boolean; payments: boolean };
    shopifyConfigured?: boolean;
    gmailConfigured?: boolean;
  };
}

export interface Ticket {
  id: string;
  subject: string;
  body: string;
  customerEmail: string;
  customerId: string | null;
  status: string;
  intent: string | null;
  source?: 'FORM' | 'MANUAL' | 'GMAIL' | 'DEMO';
  identity?: 'UNVERIFIED' | 'VERIFIED_EMAIL' | 'OPERATOR_VERIFIED' | 'SAMPLE';
  identityNote?: string | null;
  createdAt: string;
  updatedAt: string;
  customer: { name: string } | null;
  runs: { id: string; status: string; aiProvider: string; steps: number }[];
}

export interface Email {
  id: string;
  to: string;
  subject: string;
  body: string;
  provider: string;
  status: string;
  runId: string | null;
  createdAt: string;
  kind?: 'AGENT' | 'OPERATOR' | 'SYSTEM';
  from?: string | null;
  sentAt?: string | null;
  lastError?: string | null;
  attempts?: number;
}

export interface InboundEmail {
  id: string;
  fromEmail: string;
  fromName: string | null;
  subject: string;
  bodyText: string;
  receivedAt: string;
  status: 'TICKET_CREATED' | 'APPENDED' | 'IGNORED';
  authResult: string | null;
  attachmentCount: number;
}

export interface OrderLite {
  id: string;
  number: string;
  status: string;
  totalCents: number;
  currency: string;
  placedAt: string;
  deliveredAt: string | null;
  items: { name: string; qty: number; sku?: string }[];
  refund: { status: string; amountCents: number } | null;
  source?: 'SAMPLE' | 'SHOPIFY';
  test?: boolean;
  externalName?: string | null;
  refundedCents?: number;
  financialStatus?: string | null;
  fulfillmentStatus?: string | null;
}

export interface Approval {
  id: string;
  runId: string;
  action: 'REFUND' | 'CANCEL_ORDER';
  parameters: Json & { orderNumber?: string; amountCents?: number; refundCents?: number; currency?: string };
  parametersDigest: string;
  status: string;
  agentReason: string | null;
  decisionNote: string | null;
  decidedAt: string | null;
  executedAt: string | null;
  error: string | null;
  result: Json | null;
  createdAt: string;
  decidedBy: { name: string } | null;
}

export interface ApprovalListItem extends Approval {
  run: { id: string; ticket: { id: string; subject: string; body: string; customerEmail: string; source?: string; identity?: string; identityNote?: string | null; customer: { id: string; name: string } | null } };
  order: Omit<OrderLite, 'refund'> | null;
  execution?: { mode: 'simulated' | 'stripe_test' | 'shopify_test' | 'shopify_live'; allowed: boolean; reason?: string } | null;
  expired?: boolean;
  refund?: { status: string; executionMode: string | null; providerRefundId: string | null; error: string | null; provider: string } | null;
  policyAtRequest: (Json & { eligible?: boolean; code?: string; reason?: string }) | null;
  policyNow: { eligible: boolean; code: string; reason: string } | null;
}

export interface TicketDetail extends Omit<Ticket, 'runs'> {
  customer: { id: string; name: string; email: string; createdAt: string } | null;
  runs: (RunCore & { approvals: Approval[] })[];
  emails: Email[];
  inbound?: InboundEmail[];
  customerOrders: OrderLite[];
}

export interface RunCore {
  id: string;
  status: string;
  aiProvider: string;
  model: string;
  steps: number;
  maxSteps: number;
  attempts: number;
  summary: string | null;
  lastError: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface RunListItem extends RunCore {
  durationMs: number | null;
  ticket: { id: string; subject: string; customerEmail: string; intent: string | null };
  _count: { tools: number; approvals: number };
}

export interface ToolExecution {
  id: string;
  name: string;
  toolCallId: string | null;
  status: 'SUCCEEDED' | 'FAILED' | 'DENIED';
  input: Json;
  output: Json | null;
  error: string | null;
  durationMs: number;
  createdAt: string;
}

export interface AuditEvent {
  id: string;
  runId: string | null;
  ticketId: string | null;
  actorType: 'SYSTEM' | 'AGENT' | 'USER' | 'CUSTOMER';
  actorId: string | null;
  actorName?: string | null;
  action: string;
  data: Json;
  createdAt: string;
}

export interface RunDetail extends RunCore {
  durationMs: number | null;
  ticket: { id: string; subject: string; body: string; customerEmail: string; intent: string | null; customer: { id: string; name: string; email: string } | null };
  tools: ToolExecution[];
  approvals: Approval[];
  emails: Email[];
  events: AuditEvent[];
}

export interface Customer {
  id: string;
  name: string;
  email: string;
  createdAt: string;
  lifetimeValueCents: number;
  _count: { orders: number; tickets: number };
}

export interface Order extends OrderLite {
  customer: { id: string; name: string; email: string };
  refund: { status: string; amountCents: number; provider: string; providerRefundId: string | null } | null;
  hasPaymentIntent: boolean;
}

export interface Overview {
  tickets: { total: number; resolved: number; needsAttention: number; byStatus: Record<string, number> };
  approvals: { pending: number };
  runs: { active: number; waitingApproval: number; failed: number; completed: number };
  resolution: { averageSeconds: number | null; sampleSize: number };
  refunds: { totalCents: number; count: number };
  activity: { day: string; tickets: number; completed: number; failed: number; tools: number }[];
  recentTickets: (Omit<Ticket, 'runs'> & { customer: { name: string } | null })[];
  attention: {
    pendingApprovals: (Approval & { run: { ticket: { subject: string; customerEmail: string } } })[];
    failedRuns: (RunCore & { ticket: { subject: string } })[];
  };
}
