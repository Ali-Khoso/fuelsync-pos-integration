import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { ctx, KEY } from './helpers.js';
import { STORES } from '../src/sim/catalog.js';
import { basePriceFn, generateRange, seqRangeOfDay } from '../src/sim/generator.js';
import { getAdapter } from '../src/adapters/index.js';
import { runPending } from '../src/services/jobs.js';

const store = STORES[0];
const first = seqRangeOfDay(new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10)).first;
const xml = getAdapter(store.vendor).build(store.id, generateRange(store, first, first + 9, basePriceFn(store)), [], []);

describe('REST API', () => {
  it('requires an API key (health is public)', async () => {
    const { app } = await ctx();
    expect((await app.inject('/api/v1/health')).statusCode).toBe(200);
    expect((await app.inject('/api/v1/stores')).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/v1/stores', headers: KEY })).statusCode).toBe(200);
  });

  it('ingests an XML file via API and reports it on the store list', async () => {
    const { app, db, handlers } = await ctx();
    const r = await app.inject({ method: 'POST', url: `/api/v1/ingest/${store.id}`, headers: { ...KEY, 'content-type': 'application/xml' }, payload: xml });
    expect(r.statusCode).toBe(202);
    await runPending(db, handlers, 0);
    const stores = (await app.inject({ url: '/api/v1/stores', headers: KEY })).json();
    expect(stores.find((s: any) => s.id === store.id).txn_count).toBe(10);
  });

  it('webhook needs a valid HMAC signature', async () => {
    const { app } = await ctx();
    const bad = await app.inject({ method: 'POST', url: `/api/v1/webhooks/pos/${store.id}`, headers: { 'content-type': 'application/xml', 'x-signature': 'sha256=deadbeef' }, payload: xml });
    expect(bad.statusCode).toBe(401);
    const sig = 'sha256=' + createHmac('sha256', 's3cret').update(xml).digest('hex');
    const ok = await app.inject({ method: 'POST', url: `/api/v1/webhooks/pos/${store.id}`, headers: { 'content-type': 'application/xml', 'x-signature': sig }, payload: xml });
    expect(ok.statusCode).toBe(202);
  });

  it('validates price-change input', async () => {
    const { app } = await ctx();
    const r = await app.inject({ method: 'POST', url: '/api/v1/price-changes', headers: KEY, payload: { storeIds: [], upc: 'FUEL-REG', newPrice: -1 } });
    expect(r.statusCode).toBe(400);
    const r2 = await app.inject({ method: 'POST', url: '/api/v1/price-changes', headers: KEY, payload: { storeIds: ['RR-101'], upc: 'FUEL-REG', newPrice: 99 } });
    expect(r2.statusCode).toBe(422);
  });
});
