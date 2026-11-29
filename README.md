# OpsDesk

An AI-powered customer support and commerce operations agent for Shopify stores, with human approval for sensitive actions.

[Live application](https://opsdesk-kmu4.onrender.com) · [Source code](https://github.com/RachitSrivastava12/OpsDesk)

## Overview

OpsDesk connects a merchant's Shopify store and Gmail support inbox. It imports customer requests, looks up relevant orders, evaluates business policies and uses an AI agent to handle support workflows. Financial actions require explicit administrator approval.

## Features

- Shopify customer and order synchronization.
- Gmail ingestion using a configured support label, with threaded email replies.
- Multi-step AI agent powered by OpenRouter and MCP tools.
- Customer-scoped order lookup and sender authentication checks.
- Deterministic refund policy validation and human-in-the-loop approval.
- Shopify test-order refunds, provider reconciliation and failed-refund recovery.
- Persistent background jobs, execution timelines and audit logs.
- Workspace isolation, agent limits and emergency stop controls.
- Interactive dashboard and simulated demo workspace.

## Architecture

```mermaid
flowchart TD
    G[Gmail support label] --> I[Email ingestion]
    S[Shopify] --> C[Commerce sync]
    I --> P[(PostgreSQL)]
    C --> P
    I --> Q[Redis / BullMQ]
    Q --> W[Agent worker]
    W <--> L[OpenRouter]
    W <--> M[MCP tools]
    M <--> P
    M --> R[Refund policy engine]
    R --> A[Human approval]
    A --> F[Shopify refund execution]
    F --> P
    W --> O[Email outbox]
    F --> O
    O --> G2[Gmail replies]
    U[React dashboard] <--> E[Express API]
    E <--> P
    E --> Q
```

## Example workflow

1. A customer emails the merchant requesting a refund.
2. Gmail applies the configured support label through a merchant-defined filter.
3. OpsDesk imports the message and queues an agent run.
4. The agent identifies the request and looks up the customer's Shopify order through MCP tools.
5. The policy engine checks refund eligibility and the agent proposes the exact refund amount.
6. An administrator reviews and approves the request.
7. OpsDesk executes the approved test-order refund through Shopify, records the outcome and sends a threaded Gmail update.

If the provider fails, the system records the failure rather than claiming success. Recovery checks the provider before retrying. Requests from unmatched customer email addresses cannot access another customer's order.

## Tech stack

| Layer | Technology |
| --- | --- |
| Frontend | React, TypeScript, Vite |
| API | Node.js, Express, TypeScript |
| Database | PostgreSQL, Prisma |
| Background processing | Redis, BullMQ |
| AI | OpenRouter |
| Agent tools | Model Context Protocol (MCP) |
| Integrations | Shopify Admin GraphQL API, Gmail API |
| Deployment | Docker, Render |

## Getting started

Prerequisites: Node.js 24, npm, Docker and Docker Compose.

```bash
git clone https://github.com/RachitSrivastava12/OpsDesk.git
cd OpsDesk
npm ci
cp .env.example .env
```

Configure the environment using `.env.example`. If the Compose configuration declares external volumes, create those volumes before starting the services.

```bash
docker compose up -d
npm run db:migrate
```

Run the following in separate terminals:

```bash
npm start
```

```bash
npm run worker
```

```bash
npm run web
```

Open `http://localhost:5173`.

## Integration configuration

Use the current `.env.example` as the authoritative environment-variable reference. Keep all secrets server-side and out of version control.

- **OpenRouter:** configure the API key and tool-capable model.
- **Shopify:** configure an app with order/customer permissions, protected customer data access and the callback `/api/integrations/shopify/callback` on your application origin. Use a development store for testing.
- **Gmail:** enable the Gmail API in Google Cloud, configure OAuth credentials and register `/api/integrations/gmail/callback` on your application origin. Add authorized test users if the OAuth app is in testing mode.
- **Credentials:** configure the encryption key and use HTTPS in deployed environments.

### Support inbox

For shared or personal mailboxes, select label-based ingestion and configure a Gmail filter that applies the chosen label to support messages. Customers do not need to mention OpsDesk. Avoid enabling all-incoming-email automation on personal mailboxes.

## Verification

```bash
npm run typecheck
npm test
npm run build
```

The demonstrated workflow includes real Gmail ingestion and replies, Shopify development-store order import, human approval, test-order refund recovery and an unmatched-customer request. Demo workspaces use simulated external actions.

## Deployment

The hosted MVP uses Docker on Render with PostgreSQL and Redis. The API serves the built frontend, and a background worker processes agent and integration jobs. Configure the public application URL, provider credentials and database/Redis connections in the hosting environment.

## Current limitations

- Shopify refunds are demonstrated with test orders; real-money refunds are disabled in the showcased deployment.
- Public Shopify and Google OAuth distribution may require additional provider review and verification.
- Free AI models can encounter rate limits, and free hosting can sleep.
- Gmail acceptance of a reply does not guarantee recipient delivery.
- Shopify webhook permissions and automatic synchronization should be verified for each installation.
- Commercial production use requires further security review, operational monitoring and reliable hosting.

## Author

Built by Rachit Srivastava.

[Portfolio](https://rachit.fun) · [GitHub](https://github.com/RachitSrivastava12)
