import type { Db } from '../db.js';
import { getAdapter } from '../adapters/index.js';
import { findGaps, queueIngest } from '../services/ingest.js';
import { runPending, type Handlers } from '../services/jobs.js';
import type { PosGateway, PushResult } from '../services/prices.js';
import { audit } from '../services/events.js';
import type { GenTxn, Vendor } from '../types.js';
import { ITEMS, STORES, basePriceCents, type StoreDef } from './catalog.js';
import { TXNS_PER_DAY, basePriceFn, dayIndexOf, dateOfDayIndex, generateRange, generateSettlement, generateTanks, seqRangeOfDay } from './generator.js';

interface Local {
  online: boolean;
  prices: Map<string, { cents: number; version: number }>;
  cursor: number; // highest seq the store has recorded so far
  journal: GenTxn[]; // recorded while offline, not yet sent
  lastBody?: string;
}

/**
 * Simulated store network. It plays the role of the real POS systems: it records sales,
 * sends vendor-format files, goes offline, accepts price-book updates and can have local price edits.
 * Implements PosGateway so the same price-push code path would drive a real vendor API.
 */
export class SimWorld implements PosGateway {
  private stores = new Map<string, Local>();

  constructor(private db: Db, private handlers: () => Handlers, private backoffBaseSec: number) {}

  async init(): Promise<void> {
    const rows = (await this.db.query(`select id, last_seq::int as last_seq, forced_offline from stores`)).rows;
    const sp = (await this.db.query(`select store_id, upc, price_cents, version::int as version from store_prices`)).rows;
    for (const s of STORES) {
      const row = rows.find((r) => r.id === s.id);
      const prices = new Map<string, { cents: number; version: number }>();
      for (const p of sp.filter((x) => x.store_id === s.id)) prices.set(p.upc, { cents: p.price_cents, version: p.version });
      for (const it of ITEMS) if (!prices.has(it.upc)) prices.set(it.upc, { cents: basePriceCents(s, it), version: 1 });
      const prev = this.stores.get(s.id); // keep in-memory state across a re-init (e.g. after seeding)
      this.stores.set(s.id, { online: !row?.forced_offline, prices, cursor: row?.last_seq ?? 0, journal: prev?.journal ?? [], lastBody: prev?.lastBody });
    }
  }

  private local(id: string): Local {
    const l = this.stores.get(id);
    if (!l) throw new Error(`unknown simulated store ${id}`);
    return l;
  }
  private def(id: string): StoreDef {
    const d = STORES.find((s) => s.id === id);
    if (!d) throw new Error(`unknown store ${id}`);
    return d;
  }

  // ---- PosGateway (back office -> store) ----
  async pushPrice(store: { id: string; vendor: Vendor }, req: { upc: string; newCents: number; baseVersion: number; xml: string }): Promise<PushResult> {
    const l = this.local(store.id);
    if (!l.online) throw new Error(`store ${store.id} unreachable (offline)`);
    if (!req.xml.includes(req.upc)) throw new Error('malformed price book file');
    const cur = l.prices.get(req.upc) ?? { cents: req.newCents, version: 0 };
    const conflict = cur.version > req.baseVersion ? { storeCents: cur.cents, storeVersion: cur.version } : undefined;
    const version = Math.max(cur.version, req.baseVersion) + 1;
    l.prices.set(req.upc, { cents: req.newCents, version });
    return { storeVersion: version, conflict };
  }

  // ---- store-side actions used by the demo dashboard ----
  isOnline(id: string) {
    return this.local(id).online;
  }

  async setOnline(id: string, online: boolean): Promise<{ flushed: number }> {
    const l = this.local(id);
    l.online = online;
    await this.db.query(`update stores set forced_offline = $2 where id = $1`, [id, !online]);
    await audit(this.db, 'simulator', online ? 'store.online' : 'store.offline', id, {});
    let flushed = 0;
    if (online && l.journal.length) {
      flushed = l.journal.length;
      await this.send(id, l.journal.splice(0), 'backfill');
    } else if (online) {
      await this.db.query(`update stores set last_seen_at = now() where id = $1`, [id]);
    }
    return { flushed };
  }

  /** The store records the next N sales. Online: sent to the back office. Offline: kept in the local journal. */
  async liveBatch(id: string, n = 10): Promise<{ sent: number; queuedLocally: number; note?: string }> {
    const l = this.local(id);
    const def = this.def(id);
    const todayLast = seqRangeOfDay(new Date().toISOString().slice(0, 10)).last;
    const from = l.cursor + 1;
    const to = Math.min(l.cursor + n, todayLast);
    if (from > to) return { sent: 0, queuedLocally: l.journal.length, note: 'no more simulated sales for today' };
    const price = this.priceFn(id);
    const txns = generateRange(def, from, to, price);
    l.cursor = to;
    if (!l.online) {
      l.journal.push(...txns);
      return { sent: 0, queuedLocally: l.journal.length, note: 'store is offline; sales recorded locally' };
    }
    await this.send(id, txns, 'sim');
    return { sent: txns.length, queuedLocally: 0 };
  }

  /** Regenerate exactly the missing sequence numbers and send them (what a real "resend missing journal" would do). */
  async backfillGaps(id: string): Promise<{ resent: number }> {
    const l = this.local(id);
    if (!l.online) throw new Error(`store ${id} is offline`);
    const def = this.def(id);
    const gaps = await findGaps(this.db, id);
    const txns: GenTxn[] = [];
    for (const g of gaps) txns.push(...generateRange(def, g.from, g.to, this.priceFn(id, g.from)));
    if (txns.length) await this.send(id, txns, 'backfill');
    return { resent: txns.length };
  }

  /** Re-send the previous file with a trailing comment, so it is a *different* file with the *same* transactions. */
  async resendLast(id: string): Promise<boolean> {
    const l = this.local(id);
    if (!l.lastBody) return false;
    const body = l.lastBody.replace(/\s*$/, '') + `\n<!-- resend ${Date.now()} -->`;
    await queueIngest(this.db, id, body, 'sim');
    await runPending(this.db, this.handlers(), this.backoffBaseSec);
    return true;
  }

  /** A store manager edits a price at the register, bypassing the back office. */
  localPriceEdit(id: string, upc: string, cents: number) {
    const l = this.local(id);
    const cur = l.prices.get(upc);
    if (!cur) throw new Error(`unknown item ${upc}`);
    l.prices.set(upc, { cents, version: cur.version + 1 });
    return l.prices.get(upc)!;
  }

  localPrice(id: string, upc: string) {
    return this.local(id).prices.get(upc);
  }

  private priceFn(id: string, seq?: number) {
    const def = this.def(id);
    const today = new Date().toISOString().slice(0, 10);
    const isHistory = seq !== undefined && seq <= seqRangeOfDay(today).first - 1;
    if (isHistory) return basePriceFn(def);
    const l = this.local(id);
    return (upc: string) => l.prices.get(upc)?.cents ?? basePriceCents(def, ITEMS.find((i) => i.upc === upc)!);
  }

  async send(id: string, txns: GenTxn[], source: 'sim' | 'seed' | 'backfill', extra?: { settleDate?: string; chargebackCents?: number }) {
    const def = this.def(id);
    const adapter = getAdapter(def.vendor);
    const days = [...new Set(txns.map((t) => t.businessDate))];
    const today = new Date().toISOString().slice(0, 10);
    const tanks = days.flatMap((d) => generateTanks(def, d));
    const settlements = days.filter((d) => d < today).map((d) => generateSettlement(def, d, extra?.chargebackCents && d === extra.settleDate ? extra.chargebackCents : 0));
    const body = adapter.build(id, txns, tanks, settlements);
    this.local(id).lastBody = body;
    await queueIngest(this.db, id, body, source);
    await runPending(this.db, this.handlers(), this.backoffBaseSec);
    return body;
  }

  /** Seed-time helper: mark that this store has already recorded everything up to `seq`. */
  setCursor(id: string, seq: number) {
    this.local(id).cursor = Math.max(this.local(id).cursor, seq);
  }
}

export { TXNS_PER_DAY, dayIndexOf, dateOfDayIndex };
