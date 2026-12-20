import type { GenTender, GenTxn, NSettlement, NTank } from '../types.js';
import { FUEL, MERCH, STORES, basePriceCents, type CatalogItem, type StoreDef } from './catalog.js';

/** Deterministic PRNG so a "backfill" regenerates exactly the transactions the store originally recorded. */
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const hashStr = (s: string) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
};

export const TXNS_PER_DAY = 60;
const EPOCH = Date.UTC(2026, 0, 1);

export const dayIndexOf = (isoDate: string) => Math.floor((Date.parse(isoDate + 'T00:00:00Z') - EPOCH) / 86400000);
export const dateOfDayIndex = (d: number) => new Date(EPOCH + d * 86400000).toISOString().slice(0, 10);
export const dayOfSeq = (seq: number) => Math.floor((seq - 1) / TXNS_PER_DAY);
export const seqRangeOfDay = (isoDate: string) => {
  const d = dayIndexOf(isoDate);
  return { first: d * TXNS_PER_DAY + 1, last: d * TXNS_PER_DAY + TXNS_PER_DAY };
};

export type PriceFn = (upc: string) => number;
export const basePriceFn = (store: StoreDef): PriceFn => {
  const all = new Map([...FUEL, ...MERCH].map((i) => [i.upc, basePriceCents(store, i)]));
  return (upc) => all.get(upc)!;
};

const pick = <T>(rnd: () => number, items: T[], weights?: number[]): T => {
  if (!weights) return items[Math.floor(rnd() * items.length)];
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rnd() * total;
  for (let i = 0; i < items.length; i++) {
    r -= weights[i];
    if (r <= 0) return items[i];
  }
  return items[items.length - 1];
};

const BRANDS = ['visa', 'mastercard', 'amex', 'discover'];
const BIN: Record<string, string> = { visa: '411111', mastercard: '555555', amex: '378282', discover: '601100' };

/** One POS transaction, fully determined by (store, seq, prices). */
export function generateTxn(store: StoreDef, seq: number, priceOf: PriceFn, now = Date.now()): GenTxn {
  const rnd = mulberry32(hashStr(`${store.id}:${seq}`));
  const day = dayOfSeq(seq);
  const businessDate = dateOfDayIndex(day);
  const i = (seq - 1) % TXNS_PER_DAY;
  const minuteOfDay = 6 * 60 + Math.floor((i / TXNS_PER_DAY) * 17 * 60) + Math.floor(rnd() * 8);
  let occurred = Date.parse(businessDate + 'T00:00:00Z') + minuteOfDay * 60000;
  if (occurred > now) occurred = now - Math.floor(rnd() * 600000);
  const lines: GenTxn['lines'] = [];

  const fuelTxn = rnd() < 0.5;
  if (fuelTxn) {
    const f = pick(rnd, FUEL, FUEL.map((x) => x.weight));
    const gallons = Math.round((4 + rnd() * 14) * 1000) / 1000;
    const price = priceOf(f.upc) / 100;
    lines.push({
      kind: 'fuel',
      grade: f.grade,
      dispenser: 1 + Math.floor(rnd() * 8),
      qty: gallons,
      unitPrice: price,
      amountCents: Math.round(gallons * price * 100),
      department: 'Fuel',
      description: `Fuel ${f.grade}`,
    });
    if (rnd() < 0.35) lines.push(merchLine(rnd, priceOf));
  } else {
    const n = 1 + Math.floor(rnd() * 4);
    for (let k = 0; k < n; k++) lines.push(merchLine(rnd, priceOf));
  }
  const total = lines.reduce((a, l) => a + l.amountCents, 0);

  // A misconfigured Commander sends the full card number + CVV on every 10th sale (always a card sale).
  // The ingest layer must strip them before anything is stored.
  const r = store.vendor === 'commander' && seq % 10 === 0 ? 0 : rnd();
  const tenders: GenTender[] = [];
  if (r < 0.72) {
    const brand = pick(rnd, BRANDS);
    const last4 = String(1000 + Math.floor(rnd() * 8999));
    const t: GenTender = { type: 'card', amountCents: total, brand, first6: BIN[brand], last4 };
    if (store.vendor === 'commander' && seq % 10 === 0) {
      t.pan = '4111111111111111';
      t.cvv = '123';
    }
    tenders.push(t);
  } else if (r < 0.97) tenders.push({ type: 'cash', amountCents: total });
  else tenders.push({ type: 'other', amountCents: total });

  return {
    txnId: `${store.id}-${businessDate.replace(/-/g, '')}-${String(i + 1).padStart(3, '0')}`,
    seq,
    businessDate,
    occurredAt: new Date(occurred).toISOString(),
    totalCents: total,
    lines,
    tenders,
  };
}

function merchLine(rnd: () => number, priceOf: PriceFn): GenTxn['lines'][number] {
  const it: CatalogItem = pick(rnd, MERCH);
  const qty = rnd() < 0.8 ? 1 : 2;
  const price = priceOf(it.upc) / 100;
  return {
    kind: 'merch',
    upc: it.upc,
    department: it.department,
    description: it.description,
    qty,
    unitPrice: price,
    amountCents: Math.round(qty * price * 100),
  };
}

export function generateRange(store: StoreDef, fromSeq: number, toSeq: number, priceOf: PriceFn, now = Date.now()): GenTxn[] {
  const out: GenTxn[] = [];
  for (let s = fromSeq; s <= toSeq; s++) out.push(generateTxn(store, s, priceOf, now));
  return out;
}

export function generateTanks(store: StoreDef, isoDate: string): NTank[] {
  const rnd = mulberry32(hashStr(`${store.id}:tanks:${isoDate}`));
  const readAt = new Date(Date.parse(isoDate + 'T23:00:00Z') > Date.now() ? Date.now() : Date.parse(isoDate + 'T23:00:00Z')).toISOString();
  return FUEL.map((f, idx) => {
    const capacity = f.grade === 'Regular' ? 12000 : f.grade === 'Diesel' ? 10000 : 8000;
    return { tank: idx + 1, grade: f.grade, readAt, capacity, gallons: Math.round(capacity * (0.22 + rnd() * 0.65) * 10) / 10 };
  });
}

/** What the card processor settles for a full business day (all card tenders, even ones our DB never received). */
export function generateSettlement(store: StoreDef, isoDate: string, chargebackCents = 0): NSettlement {
  const { first, last } = seqRangeOfDay(isoDate);
  const price = basePriceFn(store);
  let gross = 0;
  for (const t of generateRange(store, first, last, price)) {
    for (const x of t.tenders) if (x.type === 'card') gross += x.amountCents;
  }
  return {
    batchId: `${store.id}-${isoDate.replace(/-/g, '')}-B1`,
    businessDate: isoDate,
    grossCents: gross,
    feesCents: Math.round(gross * 0.024 + 30),
    chargebacksCents: chargebackCents,
  };
}

export const storeById = (id: string) => STORES.find((s) => s.id === id);
