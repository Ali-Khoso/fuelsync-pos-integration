import type { GenTxn, NBatch, NSettlement, NTank, NTxn, ParseResult } from '../types.js';
import { ParseError, dollars, esc, parseXml, sanitizeTender, toCents, toNum, validateTxn } from './common.js';

/**
 * Verifone Commander/Ruby2 style adapter. Parses a simplified period-close XML
 * (transactions, tanks, card batches). Portfolio subset, not the vendor's real schema.
 */
const ARR = ['transaction', 'line', 'tender', 'tank', 'batch'];
const arr = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

export function parseCommander(xml: string): ParseResult {
  const doc = parseXml(xml, ARR);
  const root = doc.periodClose;
  if (!root) throw new ParseError('not a periodClose document');

  const counter = { dropped: 0 };
  const txns: NTxn[] = [];
  const reasons: string[] = [];
  let rejected = 0;

  for (const x of arr<any>(root.transactions?.transaction)) {
    try {
      const lines: NTxn['lines'] = arr<any>(x.line).map((l) =>
        l['@_type'] === 'fuel'
          ? {
              kind: 'fuel' as const,
              grade: String(l['@_grade']),
              dispenser: toNum(l['@_pump'], 'pump'),
              qty: toNum(l['@_volume'], 'volume'),
              unitPrice: toNum(l['@_price'], 'price'),
              amountCents: toCents(l['@_amount']),
              department: 'Fuel',
              description: `Fuel ${l['@_grade']}`,
            }
          : {
              kind: 'merch' as const,
              upc: String(l['@_upc']),
              department: l['@_dept'],
              description: l['@_desc'],
              qty: toNum(l['@_qty'], 'qty'),
              unitPrice: toNum(l['@_price'], 'price'),
              amountCents: toCents(l['@_amount']),
            },
      );
      const tenders = arr<any>(x.tender).map((t) =>
        sanitizeTender(
          {
            type: String(t['@_type']),
            amountCents: toCents(t['@_amount']),
            brand: t['@_brand'],
            pan: t['@_pan'],
            extraKeys: Object.keys(t).map((k) => k.replace('@_', '')),
          },
          counter,
        ),
      );
      const txn: NTxn = {
        txnId: String(x['@_id']),
        seq: toNum(x['@_seq'], 'seq'),
        businessDate: String(x['@_date']),
        occurredAt: String(x['@_time']),
        totalCents: lines.reduce((a, l) => a + l.amountCents, 0),
        lines,
        tenders,
      };
      const bad = validateTxn(txn);
      if (bad) throw new ParseError(bad);
      txns.push(txn);
    } catch (e) {
      rejected++;
      reasons.push((e as Error).message);
    }
  }

  const tanks: NTank[] = arr<any>(root.tanks?.tank).map((t) => ({
    tank: toNum(t['@_id'], 'tank'),
    grade: String(t['@_grade']),
    readAt: String(t['@_time']),
    gallons: toNum(t['@_gallons'], 'gallons'),
    capacity: toNum(t['@_capacity'], 'capacity'),
  }));
  const settlements: NSettlement[] = arr<any>(root.cardBatches?.batch).map((b) => ({
    batchId: String(b['@_id']),
    businessDate: String(b['@_date']),
    grossCents: toCents(b['@_gross']),
    feesCents: toCents(b['@_fees']),
    chargebacksCents: toCents(b['@_chargebacks'] ?? 0),
  }));

  const batch: NBatch = { vendor: 'commander', storeId: root['@_store'], txns, tanks, settlements };
  return { batch, rejected, reasons, sensitiveDropped: counter.dropped };
}

export function buildCommander(storeId: string, txns: GenTxn[], tanks: NTank[], settlements: NSettlement[]): string {
  const tx = txns
    .map((t) => {
      const lines = t.lines
        .map((l) =>
          l.kind === 'fuel'
            ? `<line type="fuel" grade="${esc(l.grade ?? '')}" pump="${l.dispenser}" volume="${l.qty.toFixed(3)}" price="${l.unitPrice.toFixed(3)}" amount="${dollars(l.amountCents)}"/>`
            : `<line type="merch" upc="${esc(l.upc ?? '')}" dept="${esc(l.department ?? '')}" desc="${esc(l.description ?? '')}" qty="${l.qty}" price="${l.unitPrice.toFixed(2)}" amount="${dollars(l.amountCents)}"/>`,
        )
        .join('');
      const tenders = t.tenders
        .map((x) => {
          const pan = x.pan ?? (x.first6 && x.last4 ? `${x.first6}******${x.last4}` : '');
          return `<tender type="${x.type}" amount="${dollars(x.amountCents)}"${x.brand ? ` brand="${esc(x.brand)}"` : ''}${pan ? ` pan="${esc(pan)}"` : ''}${x.cvv ? ` cvv="${esc(x.cvv)}"` : ''}/>`;
        })
        .join('');
      return `<transaction id="${esc(t.txnId)}" seq="${t.seq}" date="${t.businessDate}" time="${t.occurredAt}">${lines}${tenders}</transaction>`;
    })
    .join('\n');
  const tk = tanks
    .map((t) => `<tank id="${t.tank}" grade="${esc(t.grade)}" time="${t.readAt}" gallons="${t.gallons.toFixed(1)}" capacity="${t.capacity}"/>`)
    .join('');
  const b = settlements
    .map(
      (s) =>
        `<batch id="${esc(s.batchId)}" date="${s.businessDate}" gross="${dollars(s.grossCents)}" fees="${dollars(s.feesCents)}" chargebacks="${dollars(s.chargebacksCents)}"/>`,
    )
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<periodClose store="${esc(storeId)}" type="daily"><transactions>\n${tx}\n</transactions><tanks>${tk}</tanks><cardBatches>${b}</cardBatches></periodClose>`;
}

export function buildCommanderPriceUpdate(storeId: string, upc: string, description: string, cents: number, version: number): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<priceBook store="${esc(storeId)}" action="update"><item upc="${esc(upc)}" desc="${esc(description)}" price="${dollars(cents)}" version="${version}"/></priceBook>`;
}
