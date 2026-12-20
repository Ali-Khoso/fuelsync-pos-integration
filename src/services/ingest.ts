import type { Db } from '../db.js';
import { ParseError, getAdapter } from '../adapters/index.js';
import type { NBatch, Vendor } from '../types.js';
import { emit } from './events.js';
import { PermanentError, enqueue, hash, type Job } from './jobs.js';

export interface GapRange {
  from: number;
  to: number;
}

/** Sequence gaps = POS journal numbers between the first and last received that never arrived. */
export async function findGaps(db: Db, storeId: string): Promise<GapRange[]> {
  const { rows } = await db.query<{ seq: number }>(
    `with b as (select min(seq) lo, max(seq) hi from transactions where store_id = $1)
     select g::int as seq from b, generate_series(b.lo, b.hi) g
     where b.lo is not null and not exists (select 1 from transactions t where t.store_id = $1 and t.seq = g)
     order by g`,
    [storeId],
  );
  const out: GapRange[] = [];
  for (const { seq } of rows) {
    const last = out[out.length - 1];
    if (last && last.to === seq - 1) last.to = seq;
    else out.push({ from: seq, to: seq });
  }
  return out;
}

export const countGaps = (g: GapRange[]) => g.reduce((a, r) => a + (r.to - r.from + 1), 0);

export interface IngestPayload {
  body: string;
  source: 'api' | 'webhook' | 'sim' | 'seed' | 'backfill';
}

/** Queue a vendor file for ingestion. Re-sending a byte-identical file returns the original job. */
export async function queueIngest(db: Db, storeId: string, body: string, source: IngestPayload['source'] = 'api') {
  return enqueue(db, 'ingest', storeId, { body, source } satisfies IngestPayload, {
    dedupeKey: `ingest:${storeId}:${hash(body)}`,
  });
}

export interface IngestResult {
  received: number;
  inserted: number;
  duplicates: number;
  rejected: number;
  gaps: GapRange[];
}

export async function handleIngestJob(db: Db, job: Job): Promise<void> {
  const storeId = job.store_id!;
  const { body, source } = job.payload as IngestPayload;
  await ingestFile(db, storeId, body, source);
}

export async function ingestFile(db: Db, storeId: string, body: string, source: string): Promise<IngestResult> {
  const store = (await db.query(`select id, pos_vendor from stores where id = $1`, [storeId])).rows[0];
  if (!store) throw new PermanentError(`unknown store ${storeId}`);
  const vendor = store.pos_vendor as Vendor;

  let parsed;
  try {
    parsed = getAdapter(vendor).parse(body);
  } catch (e) {
    if (e instanceof ParseError) {
      await db.query(
        `insert into sync_runs(store_id, vendor, kind, status, error) values ($1,$2,$3,'rejected',$4)`,
        [storeId, vendor, source, e.message.slice(0, 300)],
      );
      await emit(db, 'ingest.rejected', { storeId, error: e.message });
      throw new PermanentError(e.message);
    }
    throw e;
  }
  const { batch, rejected, reasons, sensitiveDropped } = parsed;
  if (batch.storeId && batch.storeId !== storeId) {
    throw new PermanentError(`file is for store ${batch.storeId} but was sent to ${storeId}`);
  }

  const result = await db.tx(async (tx) => {
    const r = await applyBatch(tx, storeId, batch);
    const gaps = await findGaps(tx, storeId);
    await tx.query(
      `insert into sync_runs(store_id, vendor, kind, status, received, inserted, duplicates, rejected, sensitive_dropped, gaps, error)
       values ($1,$2,$3,'ok',$4,$5,$6,$7,$8,$9,$10)`,
      [
        storeId,
        vendor,
        source,
        batch.txns.length + rejected,
        r.inserted,
        r.duplicates,
        rejected,
        sensitiveDropped,
        gaps.length ? JSON.stringify(gaps) : null,
        reasons.length ? reasons.slice(0, 3).join('; ').slice(0, 300) : null,
      ],
    );
    return { ...r, rejected, received: batch.txns.length + rejected, gaps };
  });

  await emit(db, 'sync.completed', { storeId, inserted: result.inserted, duplicates: result.duplicates, rejected });
  if (result.gaps.length) await emit(db, 'store.gap_detected', { storeId, missing: countGaps(result.gaps) });
  return result;
}

async function applyBatch(tx: Db, storeId: string, batch: NBatch) {
  let inserted = 0;
  let duplicates = 0;
  let maxSeq = 0;

  for (const t of batch.txns) {
    maxSeq = Math.max(maxSeq, t.seq);
    // Idempotency: (store_id, txn_id) is the primary key. A resend is a no-op.
    const ins = await tx.query(
      `insert into transactions(store_id, txn_id, seq, business_date, occurred_at, total_cents)
       values ($1,$2,$3,$4,$5,$6) on conflict (store_id, txn_id) do nothing`,
      [storeId, t.txnId, t.seq, t.businessDate, t.occurredAt, t.totalCents],
    );
    if (ins.rowCount === 0) {
      duplicates++;
      continue;
    }
    inserted++;
    for (const l of t.lines) {
      await tx.query(
        `insert into transaction_lines(store_id, txn_id, kind, upc, department, description, qty, unit_price, amount_cents, grade, dispenser)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [storeId, t.txnId, l.kind, l.upc ?? null, l.department ?? null, l.description ?? null, l.qty, l.unitPrice, l.amountCents, l.grade ?? null, l.dispenser ?? null],
      );
    }
    for (const x of t.tenders) {
      await tx.query(
        `insert into tenders(store_id, txn_id, tender, amount_cents, card_brand, card_first6, card_last4)
         values ($1,$2,$3,$4,$5,$6,$7)`,
        [storeId, t.txnId, x.type, x.amountCents, x.brand ?? null, x.first6 ?? null, x.last4 ?? null],
      );
    }
  }

  for (const k of batch.tanks) {
    await tx.query(
      `insert into tank_readings(store_id, tank, grade, read_at, gallons, capacity) values ($1,$2,$3,$4,$5,$6)
       on conflict do nothing`,
      [storeId, k.tank, k.grade, k.readAt, k.gallons, k.capacity],
    );
  }
  for (const s of batch.settlements) {
    await tx.query(
      `insert into settlements(store_id, batch_id, business_date, gross_cents, fees_cents, chargebacks_cents)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (store_id, batch_id) do update set gross_cents = excluded.gross_cents,
         fees_cents = excluded.fees_cents, chargebacks_cents = excluded.chargebacks_cents`,
      [storeId, s.batchId, s.businessDate, s.grossCents, s.feesCents, s.chargebacksCents],
    );
  }

  await tx.query(
    `update stores set last_seen_at = now(), last_seq = greatest(last_seq, $2), offline_notified = false where id = $1`,
    [storeId, maxSeq],
  );
  return { inserted, duplicates };
}
