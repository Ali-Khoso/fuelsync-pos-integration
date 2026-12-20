import type { Db } from '../db.js';
import { countGaps, findGaps } from './ingest.js';

export const today = () => new Date().toISOString().slice(0, 10);
export const daysAgo = (n: number) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

export async function listStores(db: Db, offlineAfterMin: number) {
  const { rows } = await db.query(
    `select s.id, s.name, s.city, s.state, s.pos_vendor as vendor, s.last_seen_at, s.last_seq::int as last_seq,
            s.forced_offline,
            extract(epoch from (now() - s.last_seen_at))::int as seen_ago_sec,
            (select count(*)::int from transactions t where t.store_id = s.id) as txn_count,
            (select coalesce(sum(l.amount_cents),0)::int from transactions t
               join transaction_lines l on l.store_id = t.store_id and l.txn_id = t.txn_id
              where t.store_id = s.id and t.business_date = $1) as today_sales_cents
       from stores s order by s.id`,
    [today()],
  );
  const out = [];
  for (const s of rows) {
    const gaps = await findGaps(db, s.id);
    const stale = s.seen_ago_sec === null || s.seen_ago_sec > offlineAfterMin * 60;
    const status = s.forced_offline || stale ? 'offline' : gaps.length ? 'gaps' : 'online';
    out.push({ ...s, status, gaps, missing: countGaps(gaps) });
  }
  return out;
}

export async function salesSummary(db: Db, days: number) {
  const from = daysAgo(days - 1);
  const daily = await db.query(
    `select t.business_date as date,
            coalesce(sum(case when l.kind='fuel' then l.amount_cents end),0)::int as fuel_cents,
            coalesce(sum(case when l.kind='merch' then l.amount_cents end),0)::int as merch_cents,
            coalesce(sum(case when l.kind='fuel' then l.qty end),0)::float8 as gallons,
            count(distinct t.txn_id)::int as txns
       from transactions t join transaction_lines l on l.store_id = t.store_id and l.txn_id = t.txn_id
      where t.business_date >= $1 group by 1 order by 1`,
    [from],
  );
  const byGrade = await db.query(
    `select l.grade, sum(l.qty)::float8 as gallons, sum(l.amount_cents)::int as cents
       from transactions t join transaction_lines l on l.store_id = t.store_id and l.txn_id = t.txn_id
      where t.business_date >= $1 and l.kind = 'fuel' group by 1 order by 3 desc`,
    [from],
  );
  const byDept = await db.query(
    `select coalesce(l.department,'Other') as department, sum(l.amount_cents)::int as cents
       from transactions t join transaction_lines l on l.store_id = t.store_id and l.txn_id = t.txn_id
      where t.business_date >= $1 and l.kind = 'merch' group by 1 order by 2 desc limit 6`,
    [from],
  );
  const byStore = await db.query(
    `select t.store_id, coalesce(sum(l.amount_cents),0)::int as cents, count(distinct t.txn_id)::int as txns
       from transactions t join transaction_lines l on l.store_id = t.store_id and l.txn_id = t.txn_id
      where t.business_date >= $1 group by 1 order by 1`,
    [from],
  );
  return { from, daily: daily.rows, byGrade: byGrade.rows, byDept: byDept.rows, byStore: byStore.rows };
}

export async function tankLevels(db: Db) {
  const { rows } = await db.query(
    `select distinct on (store_id, tank) store_id, tank::int as tank, grade, read_at, gallons, capacity
       from tank_readings order by store_id, tank, read_at desc`,
  );
  return rows.map((r) => ({ ...r, pct: Math.round((r.gallons / r.capacity) * 100) }));
}

/**
 * POS card tenders vs processor settlement, per store and business day.
 * Batch-close vs deposit timing is modelled by comparing the settled batch (gross) with POS card tenders,
 * then showing fees and chargebacks that explain the difference to the bank deposit.
 */
export async function reconciliation(db: Db, days: number) {
  const from = daysAgo(days);
  const pos = await db.query(
    `select t.store_id, t.business_date as date, coalesce(sum(td.amount_cents),0)::int as pos_card_cents, count(*)::int as card_txns
       from transactions t join tenders td on td.store_id = t.store_id and td.txn_id = t.txn_id and td.tender = 'card'
      where t.business_date >= $1 group by 1,2`,
    [from],
  );
  const set = await db.query(
    `select store_id, business_date as date, sum(gross_cents)::int as gross_cents, sum(fees_cents)::int as fees_cents,
            sum(chargebacks_cents)::int as chargebacks_cents
       from settlements where business_date >= $1 group by 1,2`,
    [from],
  );
  const key = (s: string, d: string) => `${s}|${d}`;
  const map = new Map<string, any>();
  for (const r of pos.rows) map.set(key(r.store_id, r.date), { ...r, gross_cents: 0, fees_cents: 0, chargebacks_cents: 0, settled: false });
  for (const r of set.rows) {
    const k = key(r.store_id, r.date);
    map.set(k, { store_id: r.store_id, date: r.date, pos_card_cents: 0, card_txns: 0, ...map.get(k), ...r, settled: true });
  }
  return [...map.values()]
    .filter((r) => r.settled)
    .map((r) => ({
      ...r,
      variance_cents: r.pos_card_cents - r.gross_cents,
      expected_deposit_cents: r.gross_cents - r.fees_cents - r.chargebacks_cents,
      status: r.pos_card_cents === r.gross_cents ? 'matched' : 'variance',
    }))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.store_id.localeCompare(b.store_id)));
}

export async function syncRuns(db: Db, limit: number) {
  return (
    await db.query(
      `select id::int as id, store_id, vendor, kind, status, received, inserted, duplicates, rejected, sensitive_dropped,
              gaps, error, started_at from sync_runs order by id desc limit $1`,
      [limit],
    )
  ).rows;
}

export async function priceChanges(db: Db, limit: number) {
  return (
    await db.query(
      `select pc.id::int as id, pc.store_id, pc.upc, i.description, pc.old_cents, pc.new_cents, pc.status, pc.attempts, pc.error,
              pc.created_at, pc.pushed_at
         from price_changes pc left join items i on i.upc = pc.upc order by pc.id desc limit $1`,
      [limit],
    )
  ).rows;
}

export async function conflicts(db: Db, limit: number) {
  return (
    await db.query(
      `select c.id::int as id, c.store_id, c.upc, i.description, c.backoffice_cents, c.store_cents, c.resolution, c.created_at
         from conflicts c left join items i on i.upc = c.upc order by c.id desc limit $1`,
      [limit],
    )
  ).rows;
}

export async function auditLog(db: Db, limit: number) {
  return (await db.query(`select id::int as id, at, actor, action, store_id, detail from audit_log order by id desc limit $1`, [limit])).rows;
}

export async function jobStats(db: Db) {
  const { rows } = await db.query(`select status, count(*)::int as n from jobs group by status`);
  const out: Record<string, number> = { queued: 0, running: 0, done: 0, dead: 0 };
  for (const r of rows) out[r.status] = r.n;
  const retrying = (await db.query(`select count(*)::int as n from jobs where status = 'queued' and attempts > 0`)).rows[0].n;
  return { ...out, retrying };
}

export async function listItems(db: Db, storeId?: string) {
  return (
    await db.query(
      `select i.upc, i.description, i.department, coalesce(sp.price_cents, i.base_price_cents) as price_cents, coalesce(sp.version, 0)::int as version
         from items i left join store_prices sp on sp.upc = i.upc and sp.store_id = $1
        order by (i.department = 'Fuel') desc, i.department, i.description`,
      [storeId ?? null],
    )
  ).rows;
}

export async function webhookEvents(db: Db, limit: number) {
  return (await db.query(`select id::int as id, event, payload, delivered, created_at from webhook_events order by id desc limit $1`, [limit])).rows;
}
