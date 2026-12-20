import { z } from 'zod';
import type { Db } from '../db.js';
import { getAdapter } from '../adapters/index.js';
import type { Vendor } from '../types.js';
import { audit, emit } from './events.js';
import { PermanentError, enqueue, type Job } from './jobs.js';

/** Pluggable transport to a store's POS. The demo uses the simulator; production would call the vendor API/file drop. */
export interface PushResult {
  storeVersion: number;
  conflict?: { storeCents: number; storeVersion: number };
}
export interface PosGateway {
  pushPrice(
    store: { id: string; vendor: Vendor },
    req: { upc: string; newCents: number; baseVersion: number; xml: string },
  ): Promise<PushResult>;
}

export const PriceChangeInput = z.object({
  storeIds: z.array(z.string().min(1)).min(1).max(100),
  upc: z.string().min(1),
  newPrice: z.number().positive().max(99.99), // dollars
  force: z.boolean().optional(),
  requestedBy: z.string().max(60).optional(),
});
export type PriceChangeInput = z.infer<typeof PriceChangeInput>;

export class ValidationError extends Error {}

const MAX_JUMP = 0.5; // reject >50% moves unless forced: catches fat-finger prices before they reach a store

export async function createPriceChanges(db: Db, input: PriceChangeInput) {
  const newCents = Math.round(input.newPrice * 100);
  const item = (await db.query(`select upc, description from items where upc = $1`, [input.upc])).rows[0];
  if (!item) throw new ValidationError(`unknown item ${input.upc}`);
  const created: number[] = [];

  for (const storeId of input.storeIds) {
    const row = (
      await db.query(
        `select s.id, sp.price_cents, sp.version from stores s left join store_prices sp on sp.store_id = s.id and sp.upc = $2 where s.id = $1`,
        [storeId, input.upc],
      )
    ).rows[0];
    if (!row) throw new ValidationError(`unknown store ${storeId}`);
    const old: number | null = row.price_cents ?? null;
    if (old !== null && !input.force && Math.abs(newCents - old) / old > MAX_JUMP) {
      throw new ValidationError(
        `price change for ${storeId} moves ${(old / 100).toFixed(2)} -> ${(newCents / 100).toFixed(2)} (>50%); resend with force=true to confirm`,
      );
    }
    const pc = await db.query(
      `insert into price_changes(store_id, upc, old_cents, new_cents, base_version, status, requested_by)
       values ($1,$2,$3,$4,$5,'pending',$6) returning id::int as id`,
      [storeId, input.upc, old, newCents, row.version ?? 0, input.requestedBy ?? 'dashboard'],
    );
    const id = pc.rows[0].id as number;
    created.push(id);
    await enqueue(db, 'push_price', storeId, { priceChangeId: id });
    await audit(db, input.requestedBy ?? 'dashboard', 'price_change.requested', storeId, { upc: input.upc, old, new: newCents });
  }
  return created;
}

export function makePushHandler(gateway: PosGateway) {
  return async (db: Db, job: Job): Promise<void> => {
    const { priceChangeId } = job.payload as { priceChangeId: number };
    const pc = (await db.query(`select * from price_changes where id = $1`, [priceChangeId])).rows[0];
    if (!pc) throw new PermanentError(`price change ${priceChangeId} not found`);
    if (pc.status === 'pushed') return; // idempotent: already applied
    const store = (await db.query(`select id, pos_vendor from stores where id = $1`, [pc.store_id])).rows[0];
    const item = (await db.query(`select upc, description from items where upc = $1`, [pc.upc])).rows[0];
    const vendor = store.pos_vendor as Vendor;
    const xml = getAdapter(vendor).buildPriceUpdate(store.id, pc.upc, item.description, pc.new_cents, pc.base_version + 1);

    await db.query(`update price_changes set attempts = attempts + 1 where id = $1`, [pc.id]);
    try {
      const res = await gateway.pushPrice({ id: store.id, vendor }, { upc: pc.upc, newCents: pc.new_cents, baseVersion: pc.base_version, xml });
      await db.tx(async (tx) => {
        if (res.conflict) {
          // Policy: back office is the system of record. Store edit is overwritten and the conflict is logged for review.
          await tx.query(
            `insert into conflicts(store_id, upc, backoffice_cents, backoffice_base_version, store_cents, store_version, resolution)
             values ($1,$2,$3,$4,$5,$6,'back office is system of record: store edit overwritten, logged for review')`,
            [pc.store_id, pc.upc, pc.new_cents, pc.base_version, res.conflict.storeCents, res.conflict.storeVersion],
          );
          await emit(tx, 'price.conflict', { storeId: pc.store_id, upc: pc.upc, storeCents: res.conflict.storeCents, appliedCents: pc.new_cents });
        }
        await tx.query(
          `insert into store_prices(store_id, upc, price_cents, version, updated_at) values ($1,$2,$3,$4, now())
           on conflict (store_id, upc) do update set price_cents = excluded.price_cents, version = excluded.version, updated_at = now()`,
          [pc.store_id, pc.upc, pc.new_cents, res.storeVersion],
        );
        await tx.query(`update price_changes set status = 'pushed', pushed_at = now(), error = null where id = $1`, [pc.id]);
        await audit(tx, 'worker', 'price_change.pushed', pc.store_id, { upc: pc.upc, cents: pc.new_cents, conflict: !!res.conflict });
        await emit(tx, 'price.pushed', { storeId: pc.store_id, upc: pc.upc, cents: pc.new_cents });
      });
    } catch (e) {
      const msg = (e as Error).message;
      const last = job.attempts >= job.max_attempts;
      await db.query(`update price_changes set error = $2, status = $3 where id = $1`, [pc.id, msg.slice(0, 300), last ? 'failed' : 'pending']);
      throw e; // job runner schedules the retry with backoff
    }
  };
}
