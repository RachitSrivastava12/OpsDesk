import express, { type NextFunction, type Request, type Response } from 'express';
import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { clientIp, closeRateLimiter, HttpError, rateLimit } from './auth.ts';
import { assertRuntimeConfig, config, describeConfig } from './config.ts';
import { db } from './db.ts';
import { errorMessage, log } from './log.ts';
import { closeQueue, pingRedis } from './queue.ts';
import { appRouter, parse } from './routes/app.ts';
import { authRouter } from './routes/auth.ts';
import { integrationsRouter, webhookRouter } from './routes/integrations.ts';
import { randomUUID } from 'node:crypto';
import { closeJobsQueue } from './jobs.ts';
import { settingsRouter } from './routes/settings.ts';
import { createTicket, ticketSchema, type TicketInput } from './tickets.ts';
import { API_VERSION } from './version.ts';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);
  app.use((req, res, next) => {
    // Correlation id for logs; echoed back so users can quote it in support requests.
    const incoming = req.header('x-request-id');
    const requestId = incoming && /^[A-Za-z0-9._-]{8,80}$/.test(incoming) ? incoming : randomUUID();
    (req as typeof req & { requestId: string }).requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    if (config.isProduction) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
    next();
  });
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  // Webhooks need the raw body for signature verification, so they are mounted before JSON parsing.
  app.use(webhookRouter());
  app.use(express.json({ limit: '32kb' }));

  // ---- Health ---------------------------------------------------------------------------
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', apiVersion: API_VERSION });
  });
  app.get('/ready', async (_req, res) => {
    const checks = { database: false, redis: false };
    try {
      await db.$queryRaw`SELECT 1`;
      checks.database = true;
    } catch {
      /* not ready */
    }
    try {
      checks.redis = await pingRedis();
    } catch {
      /* not ready */
    }
    const ready = checks.database && checks.redis;
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready', checks });
  });

  // ---- Public: customer support intake (e.g. a storefront contact form) -------------------
  app.post('/api/public/orgs/:slug/tickets', async (req, res) => {
    const input = parse<TicketInput>(ticketSchema, req.body);
    const slug = String(req.params.slug);
    const org = /^[a-z0-9-]{1,60}$/.test(slug) ? await db.organization.findUnique({ where: { slug } }) : null;
    if (!org) throw new HttpError(404, 'Organization not found');
    await rateLimit('public-intake-ip-hour', `${org.id}:${clientIp(req)}`, 15, 3600);
    await rateLimit('public-intake-org-hour', org.id, 300, 3600);
    res.status(202).json(await createTicket(org, input, { type: 'CUSTOMER', id: input.email.toLowerCase() }));
  });

  // ---- Account, workspace and operations APIs -------------------------------------------
  app.use('/api', authRouter());
  app.use('/api', integrationsRouter());
  app.use('/api', settingsRouter());
  app.use('/api', appRouter());
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found')));

  // ---- Built web app (production) ---------------------------------------------------------
  const dist = resolve('frontend/dist');
  if (existsSync(join(dist, 'index.html'))) {
    // Vite's hashed bundles never change: cache them for a year. index.html is always revalidated.
    app.use('/assets', express.static(join(dist, 'assets'), { index: false, immutable: true, maxAge: '1y', fallthrough: false }));
    app.use(express.static(dist, { index: false }));
    app.get(/^\/(?!api\/).*/, (_req, res) => res.setHeader('Cache-Control', 'no-cache').sendFile(join(dist, 'index.html')));
  }

  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof HttpError) {
      for (const [k, v] of Object.entries(error.headers ?? {})) res.setHeader(k, v);
      res.status(error.status).json({ error: error.message, ...(error.details ? { details: error.details } : {}) });
      return;
    }
    const status = (error as { status?: number }).status;
    if (status && status >= 400 && status < 500) {
      res.status(status).json({ error: status === 413 ? 'Request body too large' : 'Malformed request' });
      return;
    }
    const requestId = (req as Request & { requestId?: string }).requestId;
    log.error('Unhandled API error', { error: errorMessage(error), requestId, path: req.path });
    res.status(500).json({ error: 'Internal server error', requestId });
  });
  return app;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  assertRuntimeConfig();
  const app = createApp();
  const server: Server = app.listen(config.port, config.host, () => log.info(`OpsDesk API listening on http://${config.host}:${config.port}`, describeConfig()));
  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info('API shutting down', { signal });
    const force = setTimeout(() => process.exit(1), 15_000);
    await new Promise<void>((r) => server.close(() => r()));
    await closeQueue();
    await closeJobsQueue();
    await closeRateLimiter();
    await db.$disconnect();
    clearTimeout(force);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}
