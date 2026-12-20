import { describe, expect, it } from 'vitest';
import { ctx } from './helpers.js';
import { createPriceChanges, ValidationError } from '../src/services/prices.js';
import { runPending } from '../src/services/jobs.js';

const A = 'RR-101';
const REG = 'FUEL-REG';

describe('price push', () => {
  it('pushes to the store, updates the back-office price book and writes an audit entry', async () => {
    const { db, handlers, world } = await ctx();
    await createPriceChanges(db, { storeIds: [A], upc: REG, newPrice: 3.49 });
    await runPending(db, handlers, 0);
    expect((await db.query(`select status from price_changes`)).rows[0].status).toBe('pushed');
    expect(world.localPrice(A, REG)!.cents).toBe(349);
    expect((await db.query(`select price_cents from store_prices where store_id=$1 and upc=$2`, [A, REG])).rows[0].price_cents).toBe(349);
    expect((await db.query(`select count(*)::int n from audit_log where action='price_change.pushed'`)).rows[0].n).toBe(1);
  });

  it('retries with backoff while the store is offline, then succeeds when it returns', async () => {
    const { db, handlers, world } = await ctx();
    await world.setOnline(A, false);
    await createPriceChanges(db, { storeIds: [A], upc: REG, newPrice: 3.45 });
    await runPending(db, handlers, 3600); // 1h backoff: the retry is scheduled, not run immediately
    expect((await db.query(`select count(*)::int n from jobs where status='queued' and run_after > now()`)).rows[0].n).toBe(1);
    let pc = (await db.query(`select status, attempts, error from price_changes`)).rows[0];
    expect(pc.status).toBe('pending');
    expect(pc.error).toContain('offline');
    await world.setOnline(A, true);
    await db.query(`update jobs set run_after = now()`); // time passes
    await runPending(db, handlers, 3600);
    pc = (await db.query(`select status, attempts from price_changes`)).rows[0];
    expect(pc.status).toBe('pushed');
    expect(pc.attempts).toBeGreaterThanOrEqual(2);
  });

  it('marks the change failed after max attempts and dead-letters the job', async () => {
    const { db, handlers, world } = await ctx();
    await world.setOnline(A, false);
    await createPriceChanges(db, { storeIds: [A], upc: REG, newPrice: 3.45 });
    for (let i = 0; i < 8; i++) await runPending(db, handlers, 0);
    expect((await db.query(`select status from price_changes`)).rows[0].status).toBe('failed');
    expect((await db.query(`select status from jobs where kind='push_price'`)).rows[0].status).toBe('dead');
  });

  it('logs a conflict when the store edited the price locally and applies the back-office value', async () => {
    const { db, handlers, world } = await ctx();
    world.localPriceEdit(A, REG, 355);
    await createPriceChanges(db, { storeIds: [A], upc: REG, newPrice: 3.39 });
    await runPending(db, handlers, 0);
    const c = (await db.query(`select store_cents, backoffice_cents, resolution from conflicts`)).rows;
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ store_cents: 355, backoffice_cents: 339 });
    expect(world.localPrice(A, REG)!.cents).toBe(339);
  });

  it('rejects fat-finger prices (>50% jump) unless forced', async () => {
    const { db } = await ctx();
    await expect(createPriceChanges(db, { storeIds: [A], upc: REG, newPrice: 33.9 })).rejects.toBeInstanceOf(ValidationError);
    await expect(createPriceChanges(db, { storeIds: [A], upc: REG, newPrice: 33.9, force: true })).resolves.toHaveLength(1);
  });
});
