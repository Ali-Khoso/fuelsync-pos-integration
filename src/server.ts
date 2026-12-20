import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { migrate } from './schema.js';
import { buildApp, makeHandlers } from './app.js';
import { SimWorld } from './sim/world.js';
import { isEmpty, seedDemo } from './sim/seed.js';
import { startWorker } from './services/jobs.js';
import { deliverWebhooks, emit } from './services/events.js';
import type { Handlers } from './services/jobs.js';

const cfg = loadConfig();
if (!cfg.demoMode && !cfg.apiKey) {
  console.error('Refusing to start: set API_KEY (or DEMO_MODE=true for a public demo with simulated data only).');
  process.exit(1);
}

const db = await openDb(cfg.databaseUrl, cfg.pgSsl);
await migrate(db);

let handlers: Handlers = {};
const world = new SimWorld(db, () => handlers, cfg.backoffBaseSec);
handlers = makeHandlers(world);
await world.init();

if (cfg.seedOnEmpty && (await isEmpty(db))) {
  console.log('Empty database: seeding simulated stores and history through the real ingestion pipeline...');
  const t = Date.now();
  await seedDemo(db, world);
  console.log(`Seeded in ${((Date.now() - t) / 1000).toFixed(1)}s`);
  await world.init();
}

const app = await buildApp({ db, cfg, gateway: world, world, logger: true });

// Worker runs in-process by default (fits Render's free tier). Set WORKER_INLINE=false and run `node dist/worker.js` to split it out.
if (cfg.workerInline) {
  let tick = 0;
  startWorker(db, handlers, {
    backoffBaseSec: cfg.backoffBaseSec,
    log: (m) => app.log.error(m),
    onTick: async () => {
      tick++;
      await deliverWebhooks(db, cfg.webhookUrl, cfg.webhookSecret);
      if (tick % 15 === 0) {
        // Offline detection: stores that stopped sending data raise one event until they report again.
        const stale = await db.query(
          `select id from stores where offline_notified = false and (forced_offline or last_seen_at < now() - ($1 || ' minutes')::interval)`,
          [String(cfg.offlineAfterMin)],
        );
        for (const s of stale.rows) {
          await emit(db, 'store.offline', { storeId: s.id });
          await db.query(`update stores set offline_notified = true where id = $1`, [s.id]);
        }
      }
    },
  });
}

await app.listen({ port: cfg.port, host: '0.0.0.0' });
const shutdown = async () => {
  await app.close();
  await db.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
