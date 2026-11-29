# OpsDesk

AI customer-support automation for e-commerce stores. A business owner connects their **Shopify** store
and their **Gmail** support inbox. Customer emails become tickets automatically, and an AI agent then
works each ticket:

- It looks up the customer and order through MCP tools and checks the store's refund policy.
- It can only **request** a refund or cancellation; a human approves the exact amount before anything runs.
- Approved refunds of Shopify orders execute through Shopify.
- Replies go out from the support mailbox, in the customer's thread.

Every step is recorded in an audit log. A public, credential-free demo shows the same workflow with
fictional data and simulated providers.

## Integration status

**Launch status.** Shopify is available whenever the server has app credentials
(`SHOPIFY_API_KEY`/`SHOPIFY_API_SECRET`). `FEATURE_SHOPIFY=false` switches it off server-wide. Approved refunds of
Shopify **test** orders (development stores) execute through Shopify. Real-money refunds and Stripe refunds
stay off (`FEATURE_PAYMENTS=false`, `ALLOW_LIVE_PAYMENTS=false`), and the API refuses them, not just the UI.
Regular workspaces start empty and never receive fictional data; sample customers, orders and simulated
refunds exist only in the public interactive demo.

| Component | Status |
|---|---|
| **Gmail** (OAuth, ingestion, sending) | **Available. Live-verified** with a real Gmail mailbox: a customer email became a ticket, the agent replied through the outbox, and the reply arrived in the sender's inbox, threaded. Google OAuth (PKCE S256, scopes `gmail.readonly` + `gmail.send`), two ingestion modes (all incoming email, or one Gmail label) with `history.list`, optional Pub/Sub push, durable outbox with threading headers. |
| AI, OpenRouter (server-managed) | **Available. Live-verified** end to end with Gmail. |
| MCP tools, human approvals, audit log | **Available.** Official `@modelcontextprotocol/sdk`; every tool call, approval and state change is recorded. |
| AI, simulated | Deterministic local engine. Always used by demo workspaces. |
| **Shopify** (OAuth, sync, webhooks) | **Available when configured** (development-store testing). Mock-verified; not yet verified against a real store. |
| Shopify refunds of **test** orders (`refundCreate`) | **Available** with Shopify, after human approval. No money moves. Mock-verified only. |
| Real-money refunds, Stripe test mode | **Off** (`FEATURE_PAYMENTS`, `ALLOW_LIVE_PAYMENTS`). The agent can only *request* the refund; a person issues it manually. OpsDesk never tells a customer a refund happened unless it did. |
| Payments, simulated | Demo workspaces only. No money moves. |
| AI, OpenAI | Implemented. Mock-verified only. |

The UI separates five states for each integration:

1. **Not configured on this server** (no app credentials).
2. **Authorizing.**
3. **Authorized, first sync pending.**
4. **Operational** (authorized and synced).
5. **Degraded or disconnected** (with the exact error and a reconnect action).

It never reports an integration as connected just because the server has app credentials.

## Architecture

```
 React + Vite (frontend/) ── same-origin, HttpOnly session cookie + CSRF ──┐
                                                                            ▼
 ┌──────────────────────────── Express API (src/server.ts) ─────────────────────────────┐
 │ /webhooks/shopify (raw body, HMAC) · /webhooks/gmail (Pub/Sub OIDC)  → webhook_events  │
 │ routes/integrations.ts  Shopify + Gmail OAuth, status, sync, settings, disconnect      │
 │ routes/auth.ts · routes/settings.ts · routes/app.ts  (all workspace-scoped)            │
 └──────────────┬───────────────────────────────────────────────────────┬────────────────┘
                │ BullMQ: agent-runs, integration-jobs                   │ PostgreSQL (opsdesk_app)
                ▼                                                        │ = source of truth
 ┌──────────────────────────── Worker (src/worker.ts) ───────────────────┴───────────────┐
 │ agent runs: lease → per-workspace concurrency cap → quota check → model → MCP tools     │
 │ integration jobs: shopify-sync · webhook · gmail-sync · email-send · refund-reconcile   │
 │ sweep (every RECONCILE_INTERVAL_MS): re-dispatches anything due from the database       │
 └────────────────────────────────────────────────────────────────────────────────────────┘
        Shopify Admin GraphQL · Gmail API · OpenRouter · Stripe (test)  ← only trusted code calls these
```

| File | Responsibility |
|---|---|
| `src/integrations/shopify.ts` | Domain validation (SSRF guard), HMACs, token exchange and refresh, GraphQL client with throttling, order/customer mapping, idempotent and order-independent upserts, paginated resumable sync, webhook processing, compliance redaction |
| `src/integrations/gmail.ts` | OAuth + PKCE, token refresh and revocation, Gmail API client with backoff, MIME/HTML parsing, loop and auto-reply detection, DMARC-based sender verification, bounded and incremental sync, watch and push-token verification |
| `src/inbound.ts` | Email → ticket (deduplicated by Gmail message id), threading of follow-ups, identity downgrade for unverified follow-ups, per-sender loop guard |
| `src/outbox.ts` | Durable outbox: QUEUED → SENDING → SENT / FAILED / UNKNOWN (reconciled by Message-ID), MIME with In-Reply-To/References, header-injection-safe |
| `src/actions.ts` | Approved-action execution and the refund state machine (PENDING → SUBMITTING → SUCCEEDED / PROCESSING / UNKNOWN / FAILED) plus reconciliation |
| `src/integrations/payments.ts` | Simulated, Stripe (test) and Shopify refund providers with preflight and lookup |
| `src/workspace.ts` | Per-workspace AI provider, authoritative refund provider per order, execution-mode decision (simulated / stripe_test / shopify_test / shopify_live) |
| `src/usage.ts` | Persistent AI usage and quotas (per workspace and server-wide, per UTC day) |
| `src/integration-worker.ts`, `src/jobs.ts` | Integration job runner and recovery sweep |
| `src/secrets.ts`, `src/scripts/rotate-secrets.ts` | AES-256-GCM with key ids and AAD context, key rotation |
| `src/tools.ts`, `src/agent.ts`, `src/ai.ts`, `src/mcp.ts`, `src/rules.ts` | Execution boundary, agent loop, providers, MCP, deterministic rules |

### Agent workflow

1. A ticket arrives: an incoming Gmail message (all incoming email, or only the chosen label; see
   [Gmail ingestion modes](#gmail-ingestion-modes)), the public intake endpoint, or **New ticket**.
   The ticket records its **source** and **identity**:
   - **Verified email:** Gmail's own `Authentication-Results` reports DMARC pass, aligned with the From domain.
   - **Verified by team:** a member created or verified it.
   - **Unverified:** a self-asserted email address.
   - **Sample:** demo data.
2. If email automation is on (or a teammate clicks **Start the agent**), a run is queued.
3. The worker claims the run. At most `MAX_CONCURRENT_RUNS_PER_ORG` runs per workspace execute at once,
   and runs beyond that are deferred. Before every model call it checks the AI quota.
4. The model calls MCP tools. `request_refund` and `cancel_order`:
   - require a verified identity;
   - pass the workspace policy;
   - require that the refund can actually be executed (for example, live refunds enabled for a real Shopify order).

   They only create an approval bound to `sha256` of `{workspace, customer, order, amount, currency,
   action, execution mode}`.
5. An admin approves. The decision is rejected if it is older than 72 hours, if policy no longer allows
   it, or if the payment mode changed.
6. On resume, trusted code re-validates everything, persists the refund row, claims the dispatch and calls
   the order's authoritative provider with an idempotency key:
   - **Shopify orders** use `refundCreate` (never Stripe).
   - **Sample orders** use the simulated or Stripe test provider.
7. Outcomes:
   - **Confirmed:** the order and approval are updated.
   - **Pending or ambiguous:** the refund is `PROCESSING` or `UNKNOWN`, reconciled in the background, and
     the customer is told it is *being processed*.
   - **Definitive failure:** the ticket is flagged.

   A confirmation email is queued only after the provider confirms.
8. The reply goes through the outbox. Through Gmail it is threaded and sent from the support address. In
   demo workspaces, or with no mailbox, it is recorded as **Simulated · not sent**. "Sent via Gmail" means
   Gmail accepted it; OpsDesk never claims delivery.
9. Follow-ups in the same thread are appended to the ticket. They are handed to an active run between
   steps, or start a new run once the previous one finished.

### Safety, quotas and reliability

**The model has no direct API access.**
- It only sees MCP tools scoped to the ticket's customer.
- It never sees tokens, keys, payment ids or other workspaces.
- Tool inputs are strictly validated, so extra fields such as `amountCents` are rejected.
- Customer text cannot break out of its delimiter tags.

**Prompt injection.** It cannot bypass approval, policy, identity checks or the per-run caps: steps, tool
calls, three replies, and one reply per phase.

**Quotas, all configurable.** Defaults per UTC day:

| Limit | Variable | Default |
|---|---|---|
| Model requests per workspace | `AI_ORG_DAILY_REQUESTS` | 300 |
| Tokens per workspace | `AI_ORG_DAILY_TOKENS` | 400k |
| Model requests, server-wide | `AI_SERVER_DAILY_REQUESTS` | 3,000 |
| Tokens, server-wide | `AI_SERVER_DAILY_TOKENS` | 4M |
| Runs per workspace on the shared key | `SHARED_AI_RUNS_PER_ORG_DAY` | 50 |
| Concurrent runs per workspace | `MAX_CONCURRENT_RUNS_PER_ORG` | 2 |
| Queued runs per workspace | `MAX_QUEUED_RUNS_PER_ORG` | 25 |

Usage is persisted in `usage_daily` and shown in Settings → Agent. When a quota is exhausted, runs fail
with an explicit message. The provider SDK retries rate limits with exponential backoff, and BullMQ
retries with backoff and jitter.

**No duplicates.**
- Unique constraints on Gmail message ids, webhook delivery ids, external order ids, one refund per
  order, and outbox idempotency keys.
- Conditional state transitions and advisory locks for run claims, token refresh and order upserts.

**Recovery.**
- Leases on runs; durable rows for every job.
- A sweep re-dispatches webhook events, outbox emails, unsettled refunds and stale syncs.
- Sync cursors and progress are persisted after every page.
- Graceful shutdown drains both workers.

**Emergency stop.** It halts agent steps, tools, approved actions and agent-written emails. Teammate
emails still send.

**Live money.** Real-money refunds (non-test Shopify transactions) need `ALLOW_LIVE_PAYMENTS=true` on the
server **and** an admin enabling them in Settings → Agent. Without both, only simulated, Stripe-test and
Shopify *test-order* refunds can execute.

## Accounts, sessions and security

- **Passwords:** Node's native `scrypt` (N=2¹⁵, r=8, p=1, 16-byte salt, 64-byte key). Minimum 10
  characters. Sign-in always runs scrypt, so response time doesn't reveal whether an email exists.
- **Sessions:** a random 256-bit token in an `HttpOnly`, `SameSite=Lax` cookie (`Secure` in
  production). Only its SHA-256 is stored. Sessions expire (default 7 days; demo sessions 24 hours). Users
  can list and revoke them in **Settings → Account**. Changing the password revokes all other sessions.
- **CSRF:** cookie-authenticated writes must send the per-session `X-CSRF-Token`, and browser `Origin`
  must match the host. Registration, sign-in and the demo are also Origin-checked (login CSRF).
- **Rate limiting:** Redis fixed windows on sign-in (per email and per IP), registration, demo creation
  password changes, public intake (per IP and per workspace), OAuth starts and manual syncs. Responses are
  429 with `Retry-After`. If Redis is unavailable, the limiter fails open with a warning, except for the
  shared-AI-key limit, which fails closed.
- **Workspaces:** an account can create several workspaces and switch between them. Membership rows
  (`users`) carry the role (`ADMIN` / `VIEWER`). Admins can add existing accounts as members. All data
  access is scoped to the active workspace, and composite foreign keys stop cross-tenant references.
- **API tokens:** `Authorization: Bearer <token>` still works for programmatic access, without CSRF.
- **Credentials:** Shopify and Google tokens and OpenAI/OpenRouter/Stripe keys are encrypted with
  AES-256-GCM. Each ciphertext carries a key id and is bound (AAD) to its row and field, so a copied
  ciphertext doesn't decrypt elsewhere. Credentials are never returned to the browser, the AI model, logs
  or audit records. Redaction covers `shpat_`/`shprt_`, `ya29.`, `1//`, `sk-`, `sk_test_` and bearer
  values. Without `ENCRYPTION_KEY`, credential storage is disabled; there is no plaintext fallback.
- **Key rotation:**
  1. Set the new `ENCRYPTION_KEY` and `ENCRYPTION_KEY_ID`.
  2. Move the old key to `ENCRYPTION_KEYS_PREVIOUS="k1:<base64>"`.
  3. Run `npm run secrets:rotate` (a dry run), then `npm run secrets:rotate -- --apply`.
  4. Remove the old key.
- **OAuth:**
  - Only admins in a browser session can start a connection.
  - `state` is single-use, expires after 10 minutes, is stored hashed, and is bound to the session,
    workspace and user.
  - Shopify callbacks need a valid HMAC, the same shop and a fresh timestamp. Google uses PKCE.
  - Callbacks redirect only to fixed in-app paths.
  - A store or mailbox can belong to only one workspace at a time (unique constraint).
- **SSRF:** Shopify requests only go to `https://<validated>.myshopify.com`. Google endpoints are fixed.
  Redirects are never followed. The `*_OVERRIDE` variables (used for local fakes) are refused in production.
- **Webhooks:**
  - Shopify: HMAC over the raw body (401 on mismatch), dedupe by delivery id, minimal stored payload
    (identifiers only), 200 within milliseconds, processing in the background.
  - Gmail push: Pub/Sub OIDC JWT verified (RS256, issuer, audience, service-account email).
- **Headers:** CSP, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`,
  `Cross-Origin-Opener-Policy`, and HSTS in production. Every response carries an `X-Request-Id`.
  There is no CORS: the API is same-origin only.
- **Frontend bundle:** contains no tokens, keys or server configuration. Responses send a strict
  Content-Security-Policy.
- **Agent transparency:** the run explorer shows recorded tool calls (MCP inputs and outputs), the
  structured decision at each step ("decided to look up the order"), approvals and summaries. The raw
  model conversation is not returned by the API.

## Database

App tables live in the schema `opsdesk_app` (`DATABASE_SCHEMA`); `public` is never touched. All
migrations are additive and applied with `npm run db:migrate` (`prisma migrate deploy`).

- `20261127000000_init`, `20261128000000_auth_settings`, `20261128010000_openrouter_provider`: earlier work.
- `20261128020000_commerce_integrations`:
  - New tables: `shopify_stores`, `gmail_accounts`, `oauth_states`, `webhook_events`,
    `inbound_messages`, `usage_daily`.
  - New nullable or defaulted columns on `orders`, `customers`, `support_tickets`, `email_messages`,
    `refunds` and `organizations`; new enum values.
  - The only data change backfills the **new** `source`/`identity` columns for tickets in existing demo
    workspaces.
  - Nothing is dropped or altered.

Check with `npm run db:migrate:status`. In production, run migrations once per release before starting
the new API and worker. Every migration so far is backwards compatible with the previous release.

## Setup (local development)

Requires Node.js ≥ 22 and Docker.

```bash
docker compose up -d                 # PostgreSQL :5433 and Redis :6380 (external volumes, data kept)
npm ci
npm run db:migrate                   # non-destructive
npm run db:seed                      # optional sample workspace
echo "ENCRYPTION_KEY=$(openssl rand -base64 32)" >> .env   # required to connect Shopify / Gmail
npm run build && npm start           # API + web app on http://127.0.0.1:4000
npm run worker                       # second terminal
```

`npm run web` serves the frontend with Vite on :5173 (proxying `/api`, `/health` and `/ready`). Restart
the API and worker after pulling backend changes. The web app shows a banner when the server is older
than the frontend.

Docker alternative:

```bash
docker compose --profile app up --build   # migrate (once), api :4000, worker
```

The default `docker compose up` still starts only the databases.

### OpenRouter (server-managed AI)

Set `OPENROUTER_API_KEY` and an explicit tool-capable `:free` `OPENROUTER_MODEL` in `.env`. New regular
workspaces use it automatically, and business owners never enter AI keys. Tune the quota variables above.
Free models have small shared daily limits: when they are exhausted, runs fail visibly with
"OpenRouter rate limit (429)". OpsDesk never falls back to simulated AI or another model. For production,
add credits or choose a paid model deliberately (the Settings page warns when a model is paid).

### OpenRouter setup

Set these in the ignored local `.env` (never in `frontend/` or a committed file):

```dotenv
OPENROUTER_API_KEY=your_key_here
OPENROUTER_MODEL=nvidia/nemotron-3.5-lightning:free
```

As checked on **28 November 2026**, `nvidia/nemotron-3.5-lightning:free` is listed at zero input
and output cost with tool support, and a live synthetic request returned a `get_customer` function
call. `google/gemma-4-31b-it:free` is also listed with tool support but its shared free pool returned
HTTP 429 during verification. Free model capacity changes; check the current
[OpenRouter tool-capable model catalogue](https://openrouter.ai/api/v1/models?supported_parameters=tools)
and choose an explicit `:free` model. The application does not route to a paid or mock model when
OpenRouter fails.

The live verification used a separate `opsdesk_test` schema, a mock payment provider, and mock
email delivery. It did not move money or send mail. Its result was one approved refund record and
one recorded reply after the approval resumed the agent.

**How workspaces pick up the server AI.** When exactly one real provider is configured on the
server (here: OpenRouter with `OPENROUTER_MODEL`), it is detected automatically:

- **New regular workspaces** use it by default. No provider or model fields are shown, and no key
  entry is needed.
- **Existing workspaces keep their stored choice.** An admin can switch with one click in
  **Settings → Agent** ("Use configured OpenRouter · model"), or go back with "Use simulated AI
  instead".
- **Public demo workspaces always use simulated AI.** The server refuses to switch them (HTTP 403)
  and refuses to execute real AI for them, so anonymous visitors can't spend the shared key.
- **Usage limit:** runs on the shared server key are capped at `SHARED_AI_RUNS_PER_ORG_DAY` per
  workspace per day. If the limit can't be checked (Redis unavailable), the request is refused
  rather than allowed.
- **Status:** Settings → Agent and Integrations show the active provider, the model, and a live
  server-side check. The check confirms the key is accepted by OpenRouter's `/api/v1/key`, the model
  is listed with tool calling, and whether it is free. Results are cached for 10 minutes, and admins
  can re-check. The key is never sent to the browser.
- **No silent fallback:** a provider failure fails the run visibly after bounded retries. OpsDesk
  never switches to simulated AI or another model. Router models such as `openrouter/auto` (which may
  pick paid models) are refused.

A workspace-specific OpenRouter key can still be connected in Integrations (requires `ENCRYPTION_KEY`).
Workspace keys are verified against `/api/v1/key`: OpenRouter's model list is public and accepts any key,
so it cannot prove that a key works.

To test a complete real-AI workflow while keeping payments and email simulated, create a workspace,
add the sample catalog, submit a refund ticket for an eligible order (e.g. NS-1002) from the Inbox,
approve the exact refund in Approvals, and confirm the run records one simulated refund and one reply.
Free models may return rate limits; the run then shows the provider failure after bounded retries.

**After changing backend code, restart `npm start` and `npm run worker`.** The web app checks the
server's `apiVersion` (from `GET /health`) and shows a banner when the running server is older than the
web app. A page that fails to render shows a recovery panel; the navigation keeps working.


### Shopify app setup

1. In the Shopify Dev Dashboard (or Partner Dashboard), create an app. For development, use a
   **development store** with test orders (Bogus Gateway).
2. Set the **App URL** to `{APP_URL}/api/integrations/shopify/install`. Set the **Allowed redirection
   URL** to `{APP_URL}/api/integrations/shopify/callback`.
3. Scopes: `read_orders,write_orders,read_customers`. Orders older than 60 days also need
   `read_all_orders` (approved by Shopify). Access to customer email and name is **protected customer
   data**: request it in the app's API access settings before review.
4. Mandatory compliance webhooks can only be configured in the app configuration (`shopify.app.toml`):
   ```toml
   [webhooks]
   api_version = "2026-10"
   [[webhooks.subscriptions]]
   compliance_topics = ["customers/data_request", "customers/redact", "shop/redact"]
   uri = "https://YOUR_DOMAIN/webhooks/shopify"
   ```
   Order, refund and uninstall webhooks are registered automatically at connection time when `APP_URL`
   is public HTTPS. Otherwise OpsDesk reconciles by polling every `SHOPIFY_RECONCILE_INTERVAL_MS`.
5. Put the client ID and secret in `SHOPIFY_API_KEY` and `SHOPIFY_API_SECRET`.
6. In OpsDesk, go to **Integrations → Shopify**, enter `your-store.myshopify.com` and approve. The first
   sync imports the last `SHOPIFY_INITIAL_SYNC_DAYS` days.

Customer data requests are recorded in the audit log for the admin to answer. Redaction requests replace
the customer's name and email. Order records remain for accounting.

### Google Cloud, OAuth and Gmail API setup

1. Create a Google Cloud project and enable the **Gmail API**.
2. Configure the OAuth consent screen with the scopes `gmail.readonly` (restricted) and `gmail.send`
   (sensitive).
   - Testing mode: add your support mailbox as a test user.
   - Public use: restricted scopes require Google's OAuth app verification and a security assessment.
3. Create an OAuth client of type **Web application**, with the authorized redirect URI
   `{APP_URL}/api/integrations/gmail/callback`. Put its values in `GOOGLE_CLIENT_ID` and
   `GOOGLE_CLIENT_SECRET`.
4. In OpsDesk, go to **Integrations → Gmail**, connect, and choose an ingestion mode (below) and how much
   mail already in the mailbox to import (default for all-incoming mode: none). Then turn on automation.
5. Label mode only: in Gmail, create a label (e.g. **Support**) and a filter that applies it to customer
   mail.

#### Gmail ingestion modes

Chosen per workspace in onboarding or **Integrations → Gmail → Change what's imported**, and stored on the
mailbox (`gmail_accounts.ingestionMode`).

| | **All incoming emails** (`ALL_INBOX`) | **Only emails with a Gmail label** (`LABEL`) |
|---|---|---|
| Meant for | A dedicated support address (e.g. `support@yourstore.com`) | Personal or shared mailboxes |
| Imports | Every message that arrives in the inbox. No labels, filters, keywords or mention of OpsDesk needed | Only messages carrying the chosen label |
| Gmail scope used | `INBOX` for the initial scan, `history.list` and `users.watch` | The chosen label |
| Activation | An administrator must confirm a warning that the agent gets access to all incoming mail and may reply automatically. The API refuses activation without `confirmAllInbox: true`. Recorded as `integration.gmail_all_inbox_confirmed` in the audit log | Choosing a label |
| History | Default **only new emails from activation onward**; at most 7 days | 0–30 days (the UI offers up to 7) |

Both modes skip spam, trash, drafts, sent mail, mail from the mailbox itself, OpsDesk's own outgoing
messages, `Auto-Submitted`/`Precedence: bulk` mail, auto-replies (headers or subjects like "Automatic
reply" or "Out of office"), mailing lists (`List-Id`/`List-Unsubscribe`), bounces and delivery failures
(`multipart/report`, `mailer-daemon`, `X-Failed-Recipients`, "Undeliverable"), and no-reply senders.
All-incoming mode also skips mail outside the inbox, Gmail's Promotions/Social/Forums categories,
bulk-mail headers (`Feedback-ID`, campaign headers, `List-Post`) and notification senders (`alerts@`,
`newsletter@`, …).

Safeguards:
- **Historical mail.** Activating a mode or changing its scope takes a fresh history cursor and sets
  `importFrom` (activation time minus the chosen history, with a 2-minute clock-skew allowance). Mail
  Gmail received before it is never turned into a ticket, including during expired-cursor rescans.
- **Duplicates.** Ingestion stays idempotent by Gmail message id, so switching modes, overlapping history
  windows, push + poll races and rescans never create a second ticket.
- **Reply loops.** On top of the filters, a sender is capped at 20 messages a day, and a thread
  that receives more than 5 messages within an hour is handed to a teammate (ticket set to *Needs
  attention*, `ticket.reply_loop_suspected` in the audit log) instead of starting another agent run.
  OpsDesk's own replies carry `Auto-Submitted: auto-replied`.
- **Unchanged:** thread matching, DMARC-based sender verification (unverified senders never get refund
  requests), approval for every refund, tenant isolation (one workspace per mailbox).
- Switching from all-incoming back to label mode needs no confirmation. Entering all-incoming mode again
  needs a new one. Reconnecting a *different* mailbox resets it to label mode with nothing selected, so
  all-incoming access never carries over to a mailbox nobody confirmed it for.
- Existing workspaces were migrated without changes (`20261129000000_gmail_ingestion_mode` only adds
  columns, defaulting to `LABEL`). A mailbox that already used `INBOX` as its label keeps working.
  New configurations import the whole inbox only through the confirmed all-incoming mode.

**Optional push (Pub/Sub).** Without it, OpsDesk polls every `GMAIL_POLL_INTERVAL_MS`.
1. Create a topic and grant `gmail-api-push@system.gserviceaccount.com` the Pub/Sub Publisher role on it.
2. Create an **authenticated push** subscription to `{APP_URL}/webhooks/gmail` with a service account and
   an audience.
3. Set `GMAIL_PUBSUB_TOPIC`, `GMAIL_PUSH_SERVICE_ACCOUNT` and `GMAIL_PUSH_AUDIENCE`.

Watches are renewed daily, and polling keeps running as a safety net.

### Stripe test mode

Connect a `sk_test_` key in Integrations (or set `STRIPE_SECRET_KEY` and `PAYMENT_PROVIDER=stripe`).
This applies only to non-Shopify orders that carry a Stripe PaymentIntent. Live keys are refused.

## Production deployment

- **Image:** build once with `docker build -t opsdesk .`, then run three roles from it:
  - `npm run db:migrate` once per release;
  - `npm start` for the API (stateless and horizontally scalable);
  - `npm run worker` for workers (scalable; job ids and leases make duplicates harmless).
- **Required:**
  - `NODE_ENV=production`;
  - `APP_URL=https://…` (public, used for OAuth and webhooks);
  - `ENCRYPTION_KEY`;
  - `DATABASE_URL`, `REDIS_URL`;
  - TLS termination at a reverse proxy with `TRUST_PROXY=true`.

  Startup refuses non-HTTPS `APP_URL`, insecure cookies, missing encryption, dev overrides, router models
  and live Stripe keys.
- **PostgreSQL:** a managed instance with PITR backups (e.g. daily snapshots plus WAL archiving, 7–30 day
  retention). The app user needs DDL rights on `opsdesk_app` only for migrations; use separate migrate and
  runtime roles if you can.
- **Redis:** AOF persistence (`appendonly yes`), `maxmemory-policy noeviction` (BullMQ requirement), and
  TLS/AUTH when hosted. Redis is delivery only: if it is lost, the sweep re-dispatches everything from
  PostgreSQL.
- **Backups and recovery:**
  - Restore PostgreSQL, then start the API and worker. Queued runs, outbox emails, unsettled refunds and
    pending webhook events are recovered automatically.
  - Keep `ENCRYPTION_KEY` (and previous keys) in a secret manager. Without them, stored tokens are
    unrecoverable, and stores or mailboxes must be reconnected.
- **Health:** `GET /health` (liveness, `apiVersion`) and `GET /ready` (PostgreSQL + Redis).

## Deploying to Render (free tier)

`render.yaml` is a Render Blueprint that deploys OpsDesk entirely on Render's **free** plans:

| Resource | Plan | What runs there |
|---|---|---|
| `opsdesk` web service (Docker) | `free` (0.1 CPU, 512 MB) | `node src/start-render.ts`: applies migrations, then runs the **API** (which also serves the built React app with SPA fallback) and the **BullMQ worker** as two processes in one container. |
| `opsdesk-db` PostgreSQL 18 | `free` (1 GB) | All tables, in schema `opsdesk_app`. |
| `opsdesk-kv` Key Value (Valkey) | `free` (25 MB) | The job queue. `noeviction`, internal network only. |

**How the single container works** (`src/start-render.ts`):

1. **Startup migrations.** Runs `prisma migrate deploy`, which only applies pending migrations (never resets
   or drops data, and holds an advisory lock). It retries 6 times with backoff while the database starts;
   if migrations still fail it exits non-zero, so a broken release never serves traffic. This replaces a
   `preDeployCommand`, which free services cannot use. Set `RUN_MIGRATIONS_ON_START=false` to skip.
2. **Processes.** Starts the API and worker with plain Node (built-in TypeScript type stripping, no
   loader), each with a bounded heap (`CHILD_MAX_OLD_SPACE_MB`, default 160).
3. **Shutdown.** On `SIGTERM` (redeploy, restart, spin-down) it forwards the signal to both and waits up to
   25 s for a clean stop. Render sends `SIGKILL` 30 s after `SIGTERM`.
4. **Crashes.** If either process exits unexpectedly, it stops the other and exits with code 1, so Render
   restarts the whole service instead of running an API without a worker.

**Measured memory** (production image, 512 MB container limit, simulated AI):

| State | Memory |
|---|---|
| Idle | 211 MB |
| After 10 demo sessions, 126 API calls and 40 agent runs | 232 MB |
| Peak (during startup migrations) | 346 MB |

Real OpenRouter runs use more memory per request than the simulated agent, so watch **Metrics** in the
Render dashboard. If the instance runs out of memory, lower `CHILD_MAX_OLD_SPACE_MB` or upgrade the plan.

### Free-tier limitations

- **Sleeping:** the service spins down after 15 minutes without inbound HTTP traffic, and spin-up takes
  about a minute. **The worker sleeps with it**, so while it is asleep:
  - new Gmail messages are not imported;
  - queued replies are not sent.

  Work resumes, with nothing lost, on the next visit. Optional workarounds: an external uptime monitor
  pinging `/health` every 10 minutes (750 free instance hours per month is enough for one always-on
  service), or Gmail Pub/Sub push, whose webhook wakes the service.
- **Database expiry:** a free Render Postgres database expires **30 days after creation**. There is a
  14-day grace period to upgrade, after which Render deletes it. Free databases have **no backups**, and a
  workspace can have only one. Upgrade before day 30 to keep data.
- **Non-persistent Redis:** free Key Value has no persistence and may be restarted at any time, which
  clears the queue. OpsDesk keeps all state in PostgreSQL; the worker's periodic sweep re-dispatches queued
  runs, outbox emails and pending work, so a Redis restart delays work but does not lose it. Free Key Value
  allows 50 connections; OpsDesk used 6 under load (and 3 of PostgreSQL's 100).
- **Other limits:** one instance (no scaling); local files are lost on restart; rollbacks only to recent
  deploys.
- **AI:** the free OpenRouter model has a low daily limit. When it is hit, tickets go to *Needs attention*
  instead of being answered.

### Deploy steps

1. Push the repository (including `render.yaml`) to GitHub.
2. In Render: **New → Blueprint**, select the repository. Check that all three resources show **Free**.
3. When prompted, enter:
   - `APP_URL`: `https://opsdesk.onrender.com`, or `https://<name>.onrender.com` if Render assigns a different
     name. No trailing slash.
   - `OPENROUTER_API_KEY`
   - `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (Google OAuth web client)
4. Click **Apply**. The first build takes a few minutes. The logs should show, in order:
   - `Applying pending database migrations`
   - `Started api`
   - `Started worker`
   - `OpsDesk API listening on http://0.0.0.0:10000`
   - `OpsDesk worker starting`
5. If the service URL differs from what you entered, update `APP_URL` under the service's
   **Environment** tab. Render redeploys automatically.
6. In **Google Cloud Console → APIs & Services → Credentials**, open your OAuth client and add this
   authorized redirect URI:

   ```
   https://<your-service>.onrender.com/api/integrations/gmail/callback
   ```

   It must be exactly `{APP_URL}/api/integrations/gmail/callback`. While the consent screen is in
   *Testing* mode, add each mailbox you will connect as a test user.
7. Open `https://<your-service>.onrender.com/ready`. It should return
   `{"status":"ready","checks":{"database":true,"redis":true}}`.
8. Register, create a workspace, connect Gmail, choose **All incoming emails** (dedicated support
   address) or a support label, and turn on automation. Then send a test email from a *different*
   address (in label mode, one your Gmail filter labels).

### Environment variables (all set by `render.yaml` unless marked "entered")

| Variable | Value |
|---|---|
| `APP_URL` (entered) | Public https URL. Used for OAuth callbacks, secure cookies and origin checks. |
| `OPENROUTER_API_KEY` (entered) | Secret |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (entered) | Secret |
| `DATABASE_URL` | From `opsdesk-db` (`connectionString`) |
| `REDIS_HOST`, `REDIS_PORT` | From `opsdesk-kv`. The app builds `redis://HOST:PORT`. A full `REDIS_URL` also works. |
| `ENCRYPTION_KEY` | Generated once by Render (base64 256-bit). Encrypts stored Gmail tokens. **Copy it somewhere safe, and never regenerate it** (use the rotation procedure). |
| `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=10000`, `TRUST_PROXY=true`, `COOKIE_SECURE=true` | Render terminates TLS at its proxy. `TRUST_PROXY` trusts exactly one hop. |
| `AI_PROVIDER=openrouter`, `OPENROUTER_MODEL` | An explicit model id. Routers such as `openrouter/auto` are refused. |
| `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET` (entered), `SHOPIFY_SCOPES`, `SHOPIFY_API_VERSION` | Shopify app credentials (Dev Dashboard → app → Settings). |
| `FEATURE_SHOPIFY=true`, `FEATURE_PAYMENTS=false`, `PAYMENT_PROVIDER=mock`, `ALLOW_LIVE_PAYMENTS=false` | Shopify sync and test-order refunds on; real-money and Stripe refunds off. |
| `CHILD_MAX_OLD_SPACE_MB=160` | Heap limit per process. |
| `DATABASE_SCHEMA=opsdesk_app`, `QUEUE_PREFIX=opsdesk`, `ENCRYPTION_KEY_ID=k1` | |

Production startup refuses:

- an http `APP_URL`, insecure cookies or a missing `ENCRYPTION_KEY`;
- dev overrides, router models and live Stripe keys;
- `ALLOW_LIVE_PAYMENTS` without `FEATURE_PAYMENTS`.

No secret is stored in `render.yaml` or the image.

**Public demo safety.** Demo sessions always use simulated AI, simulated payments and simulated email
(replies are recorded, never sent). They cannot connect Gmail, switch to real AI, enable payments or
create regular workspaces, and they are rate-limited per IP (`AUTH_DEMO_MAX_PER_IP`).

**Scaling up later.** On paid plans, run the API (`npm start`) and the worker (`npm run worker`) as
separate services, and move migrations to a `preDeployCommand` (`npm run db:migrate`).

## Using the app

- **Demo:** open the landing page and choose **Open interactive demo**. You get a temporary, fully
  simulated workspace with sample data and real agent runs. No credentials are needed.
- **Business owner flow:**
  1. Register and create a workspace.
  2. **Connect my store** (Shopify).
  3. Connect the support Gmail and choose what to import: all incoming email, or one label.
  4. Set refund and cancellation policies.
  5. Set agent permissions and safety limits.
  6. Review and **activate automation**.
  7. Open the dashboard.
- **Without integrations:** choose *Explore with sample data* during onboarding. Everything is labelled
  as sample or simulated.
- **Daily use:**
  - The inbox shows source and identity badges and the delivery state of each reply.
  - **Verify customer** lets a teammate vouch for an unverified sender.
  - **Approvals** shows the execution mode (simulated / Stripe test / Shopify test order / LIVE).
  - **Integrations** shows sync progress, the last successful sync, errors, **Sync now**, and reconnect
    and disconnect.

### API (additions)

| Method & path | Auth | Purpose |
|---|---|---|
| `POST /webhooks/shopify` | HMAC | Shopify webhooks (orders, refunds, uninstall, compliance) |
| `POST /webhooks/gmail` | Pub/Sub OIDC | Gmail push notifications |
| `GET /api/integrations/status` | member | Shopify and Gmail health, sync state, errors |
| `POST /api/integrations/shopify/connect` `{shop}` · `GET …/callback` · `GET …/install` · `POST …/sync` · `DELETE /api/integrations/shopify` | admin | Shopify connection |
| `POST /api/integrations/gmail/connect` · `GET …/callback` · `GET …/labels` · `PUT …/settings` · `POST …/sync` · `DELETE /api/integrations/gmail` | admin | Gmail connection |
| `POST /api/tickets/:id/verify-identity` `{note}` · `POST /api/tickets/:id/run` | admin | Identity verification, start the agent |
| `GET /api/usage` | member | AI usage and quotas |

All earlier endpoints (auth, workspace, tickets, runs, approvals, customers, orders, audit, kill switch)
are unchanged. `PATCH /api/workspace` also accepts `livePaymentsEnabled` and `emailAutomationEnabled`.

## Testing

```bash
npm run typecheck && npm test && npm run build && npm run db:migrate:status
```

174 tests run against real PostgreSQL (schema `opsdesk_test`) and Redis (DB 1). **Every external API is
faked in memory** (`tests/fakes.ts`): Shopify Admin and OAuth, Google OAuth and Gmail, OpenAI, Stripe. No
test makes a network call or moves money.

| File | Covers |
|---|---|
| `tests/shopify.test.ts` | SSRF domain validation, OAuth HMAC, state and session binding, replay, wrong shop, missing scopes, cross-workspace store conflicts, token refresh and revocation, paginated and throttled sync, resume from cursor, idempotent and out-of-order upserts, webhook HMAC, dedupe and minimization, uninstall and redaction, Shopify refunds (exactly once under concurrency, ambiguous network → UNKNOWN → reconciled without a second refund, live refunds refused, partial refunds and balance changes rejected, rebinding to another customer rejected), isolation |
| `tests/gmail-ingestion.test.ts` | Both ingestion modes: non-destructive migration defaults, label mode unchanged, confirmation required (admin only, server-enforced), all-incoming import without labels and exclusion of spam/trash/drafts/sent/self/newsletters/promotions/bulk/notifications/bounces/auto-replies, historical-mail cutoff (incl. expired-cursor rescans), bounded history, switching both ways without duplicates, thread matching across a switch, reply-loop breaker, polling/watch/Pub/Sub scope, reconnecting a different mailbox |
| `tests/gmail.test.ts` | OAuth with PKCE and scopes, label gating, refresh and revocation, HTML/MIME parsing, attachments not read, loop and auto-reply filtering, DMARC identity incl. forged headers, bounded initial and incremental sync, expired history recovery, concurrent dedupe, follow-ups into active runs, spoofed sender denied refunds, outbox threading headers, ambiguous sends reconciled by Message-ID, rate-limit backoff, emergency-stop hold, header injection, simulated delivery, disconnect |
| `tests/security.test.ts` | Identity gating and operator verification, stale and policy-invalid approvals, delimiter neutralization, prompt-injected tool abuse, one reply per phase, AI quotas and usage, concurrency deferral, queue cap, ambiguous Stripe outcomes and reconciliation, definitive failures, AAD and key rotation, token redaction, live-payment authorization, minor-unit money |
| `tests/sweep.test.ts` | Recovery sweep after worker or Redis loss |
| `tests/agent.test.ts`, `api.test.ts`, `worker.test.ts`, `auth.test.ts`, `mcp-integrations.test.ts`, `openrouter.test.ts`, `unit.test.ts` | Existing coverage: agent workflow, approvals, tenant isolation, kill switch, crash recovery, auth/session/CSRF, OpenRouter, MCP |

**Browser E2E** (local fake Shopify and Google, real OpenRouter, run on an isolated schema and port):
- registration and the full onboarding;
- Shopify OAuth → sync → orders with source badges;
- Gmail OAuth → label → automation;
- an email ticket → real-AI agent → approval card showing *Shopify test order* and *Sender verified* →
  Shopify `refundCreate` → threaded Gmail reply → resolved;
- a follow-up in the same thread;
- rejections: spoofed sender, window expired, over the limit, already refunded;
- webhook delivery and dedupe;
- demo isolation, every settings tab, and 390px mobile layouts.

## Known limitations

- **Shopify and Gmail are mock-verified only.** Before onboarding customers, run them against a real
  Shopify development store and a Google test user (see setup above).
- Only full refunds are automated. Orders already partially refunded, multi-currency (presentment ≠ shop
  currency) Shopify orders and Shopify cancellations go to a human. Refunds return money without
  restocking items.
- Customers are imported from orders (only customers who have ordered). Orders without a customer email
  are skipped, because there is no identity to support.
- Gmail ingestion requires choosing a mode (all incoming email, confirmed by an admin, or one label).
  All-incoming filtering is heuristic: unusual automated mail can still become a ticket (it is never
  answered more than 5 times an hour per thread). Send-as aliases are not treated as the mailbox itself
  unless Gmail marks the message as sent. Attachments are counted but never downloaded. Email bodies
  are capped at 20,000 characters.
- One Shopify store and one mailbox per workspace.
- Disconnecting Shopify deletes OpsDesk's tokens. Fully revoking access also requires uninstalling the
  app in the Shopify admin.
- Free OpenRouter models have small shared daily limits. Runs then fail visibly until the limit resets.
- The dashboard polls instead of using websockets. Metrics use UTC days. There is no password reset by
  email and no email invitations.
