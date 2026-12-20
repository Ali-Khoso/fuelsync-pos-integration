import { describe, expect, it } from 'vitest';
import { ctx } from './helpers.js';
import { STORES } from '../src/sim/catalog.js';
import { basePriceFn, generateRange, seqRangeOfDay } from '../src/sim/generator.js';
import { getAdapter } from '../src/adapters/index.js';
import { queueIngest, findGaps } from '../src/services/ingest.js';
import { runPending } from '../src/services/jobs.js';
import { reconciliation } from '../src/services/queries.js';
import { generateSettlement } from '../src/sim/generator.js';

const store = STORES[0];
const day = (() => { const d = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10); return { d, ...seqRangeOfDay(d) }; })();
const file = (a: number, b: number, extra = '') =>
  getAdapter(store.vendor).build(store.id, generateRange(store, a, b, basePriceFn(store)), [], []) + extra;

describe('idempotent ingestion', () => {
  it('re-sent transactions (different file, same sales) are never counted twice', async () => {
    const { db, handlers } = await ctx();
    await queueIngest(db, store.id, file(day.first, day.first + 19));
    await runPending(db, handlers, 0);
    await queueIngest(db, store.id, file(day.first, day.first + 19, '\n<!-- resend -->'));
    await runPending(db, handlers, 0);
    const n = (await db.query(`select count(*)::int n from transactions`)).rows[0].n;
    const lines = (await db.query(`select count(*)::int n from transaction_lines`)).rows[0].n;
    expect(n).toBe(20);
    const runs = (await db.query(`select inserted, duplicates from sync_runs order by id`)).rows;
    expect(runs).toEqual([{ inserted: 20, duplicates: 0 }, { inserted: 0, duplicates: 20 }]);
    expect(lines).toBeGreaterThanOrEqual(20);
  });

  it('a byte-identical file is deduplicated before it even becomes a job', async () => {
    const { db } = await ctx();
    const body = file(day.first, day.first + 4);
    const a = await queueIngest(db, store.id, body);
    const b = await queueIngest(db, store.id, body);
    expect(b.duplicate).toBe(true);
    expect(b.id).toBe(a.id);
  });

  it('detects sequence gaps and closes them when the missing sales arrive', async () => {
    const { db, handlers } = await ctx();
    await queueIngest(db, store.id, file(day.first, day.first + 9));
    await queueIngest(db, store.id, file(day.first + 20, day.first + 29));
    await runPending(db, handlers, 0);
    expect(await findGaps(db, store.id)).toEqual([{ from: day.first + 10, to: day.first + 19 }]);
    await queueIngest(db, store.id, file(day.first + 10, day.first + 19));
    await runPending(db, handlers, 0);
    expect(await findGaps(db, store.id)).toEqual([]);
  });

  it('malformed files go straight to the dead-letter state with a rejected sync run', async () => {
    const { db, handlers } = await ctx();
    await queueIngest(db, store.id, '<NAXML-POSJournal><broken>');
    await runPending(db, handlers, 0);
    expect((await db.query(`select status from jobs`)).rows[0].status).toBe('dead');
    expect((await db.query(`select status from sync_runs`)).rows[0].status).toBe('rejected');
  });

  it('never persists a full card number or CVV', async () => {
    const { db, handlers } = await ctx();
    const s = STORES.find((x) => x.vendor === 'commander')!;
    const body = getAdapter('commander').build(s.id, generateRange(s, day.first, day.first + 59, basePriceFn(s)), [], []);
    expect(body).toContain('4111111111111111');
    await queueIngest(db, s.id, body);
    await runPending(db, handlers, 0);
    const dump = JSON.stringify((await db.query(`select * from tenders`)).rows) + JSON.stringify((await db.query(`select payload from jobs`)).rows.length);
    expect(dump).not.toContain('4111111111111111');
    expect((await db.query(`select sensitive_dropped from sync_runs`)).rows[0].sensitive_dropped).toBeGreaterThan(0);
  });

  it('reconciliation flags the variance caused by missing sales', async () => {
    const { db, handlers } = await ctx();
    const full = generateRange(store, day.first, day.last, basePriceFn(store));
    const partial = full.filter((t) => t.seq < day.first + 20 || t.seq > day.first + 39);
    const settle = generateSettlement(store, day.d);
    await queueIngest(db, store.id, getAdapter(store.vendor).build(store.id, partial, [], [settle]));
    await runPending(db, handlers, 0);
    const rec = (await reconciliation(db, 10)).find((r) => r.date === day.d)!;
    expect(rec.gross_cents).toBe(settle.grossCents);
    expect(rec.variance_cents).toBeLessThan(0);
    expect(rec.status).toBe('variance');
  });
});
