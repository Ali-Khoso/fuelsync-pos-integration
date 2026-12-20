import type { GenTxn, NBatch, NSettlement, NTank, NTxn, ParseResult } from '../types.js';
import { ParseError, dollars, esc, parseXml, sanitizeTender, toCents, toNum, validateTxn } from './common.js';

/**
 * Gilbarco Passport style adapter. Parses a simplified NAXML-POSJournal document
 * (Conexxus-style tags). It is a teaching/portfolio subset, not a certified NAXML implementation.
 */
const ARR = ['SaleEvent', 'ItemLine', 'FuelLine', 'TenderInfo', 'TankReading', 'CardSettlement'];
const arr = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

export function parsePassport(xml: string): ParseResult {
  const doc = parseXml(xml, ARR);
  const root = doc['NAXML-POSJournal'];
  if (!root) throw new ParseError('not a NAXML-POSJournal document');

  const counter = { dropped: 0 };
  const txns: NTxn[] = [];
  const reasons: string[] = [];
  let rejected = 0;

  for (const ev of arr<any>(root.JournalReport?.SaleEvent)) {
    try {
      const lines: NTxn['lines'] = [
        ...arr<any>(ev.ItemLine).map((l) => ({
          kind: 'merch' as const,
          upc: String(l.ItemCode),
          department: l.Department,
          description: l.Description,
          qty: toNum(l.Quantity, 'Quantity'),
          unitPrice: toNum(l.UnitPrice, 'UnitPrice'),
          amountCents: toCents(l.Amount),
        })),
        ...arr<any>(ev.FuelLine).map((l) => ({
          kind: 'fuel' as const,
          grade: String(l.Grade),
          dispenser: toNum(l.Dispenser, 'Dispenser'),
          qty: toNum(l.Volume, 'Volume'),
          unitPrice: toNum(l.UnitPrice, 'UnitPrice'),
          amountCents: toCents(l.Amount),
          department: 'Fuel',
          description: `Fuel ${l.Grade}`,
        })),
      ];
      const tenders = arr<any>(ev.TenderInfo).map((x) =>
        sanitizeTender(
          {
            type: String(x.Tender),
            amountCents: toCents(x.Amount),
            brand: x.CardBrand,
            pan: x.MaskedPAN ?? x.PAN,
            extraKeys: Object.keys(x),
          },
          counter,
        ),
      );
      const t: NTxn = {
        txnId: String(ev.TransactionID),
        seq: toNum(ev.Sequence, 'Sequence'),
        businessDate: String(ev.BusinessDate),
        occurredAt: String(ev.EventTime),
        totalCents: lines.reduce((a, l) => a + l.amountCents, 0),
        lines,
        tenders,
      };
      const bad = validateTxn(t);
      if (bad) throw new ParseError(bad);
      txns.push(t);
    } catch (e) {
      rejected++;
      reasons.push((e as Error).message);
    }
  }

  const tanks: NTank[] = arr<any>(root.TankReading).map((t) => ({
    tank: toNum(t['@_tank'], 'tank'),
    grade: String(t['@_grade']),
    readAt: String(t['@_readAt']),
    gallons: toNum(t['@_gallons'], 'gallons'),
    capacity: toNum(t['@_capacity'], 'capacity'),
  }));
  const settlements: NSettlement[] = arr<any>(root.CardSettlement).map((s) => ({
    batchId: String(s.BatchID),
    businessDate: String(s.BusinessDate),
    grossCents: toCents(s.Gross),
    feesCents: toCents(s.Fees),
    chargebacksCents: toCents(s.Chargebacks ?? 0),
  }));

  const batch: NBatch = {
    vendor: 'passport',
    storeId: root.TransmissionHeader?.StoreLocationID,
    txns,
    tanks,
    settlements,
  };
  return { batch, rejected, reasons, sensitiveDropped: counter.dropped };
}

export function buildPassport(storeId: string, txns: GenTxn[], tanks: NTank[], settlements: NSettlement[]): string {
  const ev = txns
    .map((t) => {
      const items = t.lines
        .filter((l) => l.kind === 'merch')
        .map(
          (l) =>
            `<ItemLine><ItemCode>${esc(l.upc ?? '')}</ItemCode><Description>${esc(l.description ?? '')}</Description><Department>${esc(l.department ?? '')}</Department><Quantity>${l.qty}</Quantity><UnitPrice>${l.unitPrice.toFixed(2)}</UnitPrice><Amount>${dollars(l.amountCents)}</Amount></ItemLine>`,
        )
        .join('');
      const fuel = t.lines
        .filter((l) => l.kind === 'fuel')
        .map(
          (l) =>
            `<FuelLine><Grade>${esc(l.grade ?? '')}</Grade><Dispenser>${l.dispenser}</Dispenser><Volume>${l.qty.toFixed(3)}</Volume><UnitPrice>${l.unitPrice.toFixed(3)}</UnitPrice><Amount>${dollars(l.amountCents)}</Amount></FuelLine>`,
        )
        .join('');
      const tenders = t.tenders
        .map((x) => {
          const pan = x.pan ?? (x.first6 && x.last4 ? `${x.first6}******${x.last4}` : '');
          return `<TenderInfo><Tender>${x.type}</Tender><Amount>${dollars(x.amountCents)}</Amount>${
            x.brand ? `<CardBrand>${esc(x.brand)}</CardBrand>` : ''
          }${pan ? `<MaskedPAN>${esc(pan)}</MaskedPAN>` : ''}${x.cvv ? `<CVV>${esc(x.cvv)}</CVV>` : ''}</TenderInfo>`;
        })
        .join('');
      return `<SaleEvent><TransactionID>${esc(t.txnId)}</TransactionID><Sequence>${t.seq}</Sequence><BusinessDate>${t.businessDate}</BusinessDate><EventTime>${t.occurredAt}</EventTime>${items}${fuel}${tenders}</SaleEvent>`;
    })
    .join('\n');
  const tk = tanks
    .map((t) => `<TankReading tank="${t.tank}" grade="${esc(t.grade)}" readAt="${t.readAt}" gallons="${t.gallons.toFixed(1)}" capacity="${t.capacity}"/>`)
    .join('');
  const st = settlements
    .map(
      (s) =>
        `<CardSettlement><BatchID>${esc(s.batchId)}</BatchID><BusinessDate>${s.businessDate}</BusinessDate><Gross>${dollars(s.grossCents)}</Gross><Fees>${dollars(s.feesCents)}</Fees><Chargebacks>${dollars(s.chargebacksCents)}</Chargebacks></CardSettlement>`,
    )
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<NAXML-POSJournal version="3.4"><TransmissionHeader><StoreLocationID>${esc(storeId)}</StoreLocationID></TransmissionHeader><JournalReport>\n${ev}\n</JournalReport>${tk}${st}</NAXML-POSJournal>`;
}

export function buildPassportPriceUpdate(storeId: string, upc: string, description: string, cents: number, version: number): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<NAXML-MaintenanceRequest version="3.4"><TransmissionHeader><StoreLocationID>${esc(storeId)}</StoreLocationID></TransmissionHeader><ItemMaintenance><TableAction type="update"/><ITTDetail><ItemCode>${esc(upc)}</ItemCode><Description>${esc(description)}</Description><RegularSellPrice>${dollars(cents)}</RegularSellPrice><Version>${version}</Version></ITTDetail></ItemMaintenance></NAXML-MaintenanceRequest>`;
}
