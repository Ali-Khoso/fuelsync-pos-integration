import { pgliteDb } from '../src/db.js';
import { migrate } from '../src/schema.js';
import { buildApp, makeHandlers } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { SimWorld } from '../src/sim/world.js';
import { seedMasterData } from '../src/sim/seed.js';
import type { Handlers } from '../src/services/jobs.js';

export async function ctx(over: Record<string, string> = {}) {
  const db = await pgliteDb();
  await migrate(db);
  await seedMasterData(db);
  const cfg = loadConfig({ DEMO_MODE: 'false', API_KEY: 'test-key', SIM_ENABLED: 'true', BACKOFF_BASE_SEC: '0', WEBHOOK_SECRET: 's3cret', ...over } as any);
  let handlers: Handlers = {};
  const world = new SimWorld(db, () => handlers, 0);
  handlers = makeHandlers(world);
  await world.init();
  const app = await buildApp({ db, cfg, gateway: world, world });
  return { db, cfg, world, app, handlers };
}
export const KEY = { 'x-api-key': 'test-key' };
