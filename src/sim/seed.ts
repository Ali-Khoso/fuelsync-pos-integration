import type { Db } from '../db.js';
import { ITEMS, STORES, basePriceCents } from './catalog.js';
import { dateOfDayIndex, dayIndexOf, generateRange, basePriceFn, seqRangeOfDay } from './generator.js';
import type { SimWorld } from './world.js';
import { audit } from '../services/events.js';

export async function isEmpty(db: Db): Promise<boolean> {
  return (await db.query(`select count(*)::int as n from stores`)).rows[0].n === 0;
}

/** Master data only: stores, price book. Used by tests and by the demo seed. */
export async function seedMasterData(db: Db): Promise<void> {
  for (const it of ITEMS) {
    await db.query(`insert into items(upc, description, department, base_price_cents) values ($1,$2,$3,$4) on conflict do nothing`, [
      it.upc,
      it.description,
      it.department,
      it.cents,
    ]);
  }
  for (const s of STORES) {
    await db.query(`insert into stores(id, name, city, state, pos_vendor) values ($1,$2,$3,$4,$5) on conflict do nothing`, [
      s.id,
      s.name,
      s.city,
      s.state,
      s.vendor,
    ]);
    for (const it of ITEMS) {
      await db.query(`insert into store_prices(store_id, upc, price_cents, version) values ($1,$2,$3,1) on conflict do nothing`, [
        s.id,
        it.upc,
        basePriceCents(s, it),
      ]);
    }
  }
}

/**
 * Demo history, pushed through the real ingestion pipeline (same code path as production):
 *  - 6 full days + part of today for 5 stores (3 Passport, 2 Commander)
 *  - RR-104 lost 20 transactions two days ago  -> sequence gap detected, reconciliation variance
 *  - RR-102 re-sends a day's file                -> every transaction is a duplicate, nothing double-counted
 *  - RR-102 / RR-104 send unmasked card numbers + CVV on some sales -> stripped, counted, never stored
 *  - RR-103 has a chargeback on one day          -> shows up in reconciliation
 */
export async function seedDemo(db: Db, world: SimWorld): Promise<void> {
  await seedMasterData(db);
  const today = new Date().toISOString().slice(0, 10);
  const t0 = dayIndexOf(today);

  for (const s of STORES) {
    for (let back = 6; back >= 1; back--) {
      const date = dateOfDayIndex(t0 - back);
      const { first, last } = seqRangeOfDay(date);
      let txns = generateRange(s, first, last, basePriceFn(s));
      if (s.id === 'RR-104' && back === 2) txns = txns.filter((t) => t.seq < first + 21 || t.seq > first + 40); // 20 lost sales
      const chargeback = s.id === 'RR-103' && back === 4 ? { settleDate: date, chargebackCents: 4217 } : undefined;
      await world.send(s.id, txns, 'seed', chargeback);
      if (s.id === 'RR-102' && back === 3) await world.resendLast(s.id);
    }
    const { first } = seqRangeOfDay(today);
    const some = generateRange(s, first, first + 11, basePriceFn(s));
    await world.send(s.id, some, 'seed');
    world.setCursor(s.id, first + 11);
  }
  await audit(db, 'system', 'demo.seeded', null, { stores: STORES.length });
}
