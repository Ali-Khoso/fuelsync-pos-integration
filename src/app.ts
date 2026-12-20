import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { findGaps, handleIngestJob, queueIngest } from './services/ingest.js';
import { runPending, type Handlers } from './services/jobs.js';
import { PriceChangeInput, ValidationError, createPriceChanges, makePushHandler, type PosGateway } from './services/prices.js';
import { verifySignature } from './services/events.js';
import * as q from './services/queries.js';
import type { SimWorld } from './sim/world.js';
import { STORES } from './sim/catalog.js';

export interface AppDeps {
  db: Db;
  cfg: Config;
  gateway: PosGateway;
  world?: SimWorld;
  logger?: boolean;
}

export function makeHandlers(gateway: PosGateway): Handlers {
  return { ingest: handleIngestJob, push_price: makePushHandler(gateway) };
}

const limitQ = z.object({ limit: z.coerce.number().int().min(1).max(200).default(25) });
const daysQ = z.object({ days: z.coerce.number().int().min(1).max(60).default(7) });

export async function buildApp({ db, cfg, gateway, world, logger = false }: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: logger ? { level: 'info', redact: ['req.headers["x-api-key"]', 'req.headers.authorization', 'req.headers["x-signature"]'] } : false,
    bodyLimit: 5 * 1024 * 1024,
  });
  const handlers = makeHandlers(gateway);

  // Vendor files arrive as raw XML text; keep the exact bytes (needed for hashing and signatures).
  app.addContentTypeParser(['application/xml', 'text/xml', 'text/plain'], { parseAs: 'string' }, (_req, body, done) => done(null, body));

  app.addHook('onRequest', async (req, reply) => {
    const url = req.url.split('?')[0];
    if (!url.startsWith('/api/v1/')) return;
    if (url === '/api/v1/health' || url.startsWith('/api/v1/webhooks/pos/')) return; // webhooks use HMAC signatures
    if (cfg.demoMode) return;
    if (!cfg.apiKey || req.headers['x-api-key'] !== cfg.apiKey) return reply.code(401).send({ error: 'unauthorized' });
  });

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof ValidationError) return reply.code(422).send({ error: err.message });
    if (err instanceof z.ZodError) return reply.code(400).send({ error: 'invalid request', issues: err.issues });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
    app.log.error(err);
    return reply.code(500).send({ error: 'internal error' });
  });

  const api = '/api/v1';

  app.get(`${api}/health`, async () => {
    await db.query('select 1');
    return { ok: true, db: db.kind, demoMode: cfg.demoMode, time: new Date().toISOString() };
  });

  // ---- reads ----
  app.get(`${api}/stores`, async () => q.listStores(db, cfg.offlineAfterMin));
  app.get(`${api}/stores/:id/gaps`, async (req) => findGaps(db, (req.params as any).id));
  app.get(`${api}/sales/summary`, async (req) => q.salesSummary(db, daysQ.parse(req.query).days));
  app.get(`${api}/tanks`, async () => q.tankLevels(db));
  app.get(`${api}/reconciliation`, async (req) => q.reconciliation(db, daysQ.parse(req.query).days));
  app.get(`${api}/sync-runs`, async (req) => q.syncRuns(db, limitQ.parse(req.query).limit));
  app.get(`${api}/price-changes`, async (req) => q.priceChanges(db, limitQ.parse(req.query).limit));
  app.get(`${api}/conflicts`, async (req) => q.conflicts(db, limitQ.parse(req.query).limit));
  app.get(`${api}/audit`, async (req) => q.auditLog(db, limitQ.parse(req.query).limit));
  app.get(`${api}/events`, async (req) => q.webhookEvents(db, limitQ.parse(req.query).limit));
  app.get(`${api}/jobs/stats`, async () => q.jobStats(db));
  app.get(`${api}/items`, async (req) => q.listItems(db, (req.query as any).storeId));

  // ---- ingestion: authenticated API push, or HMAC-signed webhook from the POS/middleware ----
  const ingestRoute = async (storeId: string, body: unknown, source: 'api' | 'webhook', wait: boolean) => {
    if (typeof body !== 'string' || body.length < 10) throw Object.assign(new Error('send the vendor XML file as the request body (content-type application/xml)'), { statusCode: 400 });
    const store = (await db.query(`select id from stores where id = $1`, [storeId])).rows[0];
    if (!store) throw Object.assign(new Error(`unknown store ${storeId}`), { statusCode: 404 });
    const job = await queueIngest(db, storeId, body, source);
    if (wait) await runPending(db, handlers, cfg.backoffBaseSec);
    return { jobId: job.id, duplicateFile: job.duplicate };
  };

  app.post(`${api}/ingest/:storeId`, async (req, reply) => {
    const r = await ingestRoute((req.params as any).storeId, req.body, 'api', (req.query as any).wait === '1');
    return reply.code(202).send(r);
  });

  app.post(`${api}/webhooks/pos/:storeId`, async (req, reply) => {
    const raw = typeof req.body === 'string' ? req.body : '';
    if (!verifySignature(raw, req.headers['x-signature'] as string | undefined, cfg.webhookSecret)) {
      return reply.code(401).send({ error: 'bad signature' });
    }
    const r = await ingestRoute((req.params as any).storeId, raw, 'webhook', false);
    return reply.code(202).send(r);
  });

  // ---- price push ----
  app.post(`${api}/price-changes`, async (req, reply) => {
    const input = PriceChangeInput.parse(req.body);
    const ids = await createPriceChanges(db, input);
    return reply.code(202).send({ created: ids });
  });

  // ---- simulator (demo only) ----
  if (cfg.simEnabled && world) {
    const storeId = z.object({ storeId: z.string() });
    const guard = (id: string) => {
      if (!STORES.some((s) => s.id === id)) throw Object.assign(new Error('unknown store'), { statusCode: 404 });
    };
    app.post(`${api}/sim/batch`, async (req) => {
      const { storeId: id } = storeId.parse(req.body);
      guard(id);
      return world.liveBatch(id, 10);
    });
    app.post(`${api}/sim/backfill`, async (req) => {
      const { storeId: id } = storeId.parse(req.body);
      guard(id);
      return world.backfillGaps(id);
    });
    app.post(`${api}/sim/resend`, async (req) => {
      const { storeId: id } = storeId.parse(req.body);
      guard(id);
      return { resent: await world.resendLast(id) };
    });
    app.post(`${api}/sim/offline`, async (req) => {
      const b = z.object({ storeId: z.string(), offline: z.boolean() }).parse(req.body);
      guard(b.storeId);
      return world.setOnline(b.storeId, !b.offline);
    });
    app.post(`${api}/sim/local-price-edit`, async (req) => {
      const b = z.object({ storeId: z.string(), upc: z.string(), newPrice: z.number().positive().max(99.99) }).parse(req.body);
      guard(b.storeId);
      return world.localPriceEdit(b.storeId, b.upc, Math.round(b.newPrice * 100));
    });
  }

  // ---- dashboard ----
  const here = path.dirname(fileURLToPath(import.meta.url));
  await app.register(fastifyStatic, { root: path.resolve(here, '..', 'public'), prefix: '/' });

  return app;
}
