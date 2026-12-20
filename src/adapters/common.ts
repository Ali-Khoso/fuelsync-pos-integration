import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { GenTender, NTender, NTxn } from '../types.js';

export class ParseError extends Error {}

export const toCents = (v: unknown): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new ParseError(`invalid amount: ${String(v)}`);
  return Math.round(n * 100);
};

export const toNum = (v: unknown, what: string): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new ParseError(`invalid number for ${what}: ${String(v)}`);
  return n;
};

export const dollars = (cents: number) => (cents / 100).toFixed(2);

export const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function makeParser(arrayTags: string[]) {
  return new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    parseTagValue: false, // keep UPCs like 0490... as strings
    parseAttributeValue: false,
    trimValues: true,
    isArray: (name) => arrayTags.includes(name),
  });
}

export function parseXml(xml: string, arrayTags: string[]): any {
  const ok = XMLValidator.validate(xml);
  if (ok !== true) throw new ParseError(`malformed XML: ${ok.err.msg}`);
  return makeParser(arrayTags).parse(xml);
}

const SENSITIVE_KEY = /cvv|cvc|cid|track|pin(block)?$/i;
const PAN_SHAPE = /^(\d{6})[\d*xX\-\s]*(\d{4})$/;

/**
 * PCI guard. Whatever the POS sends, we keep at most brand + first 6 + last 4.
 * Full PANs, CVV/CVC and track data are dropped here, before any DB write or log line.
 */
export function sanitizeTender(
  raw: { type: string; amountCents: number; brand?: string; pan?: string; extraKeys?: string[] },
  counter: { dropped: number },
): NTender {
  const type = raw.type === 'card' || raw.type === 'cash' ? raw.type : 'other';
  const t: NTender = { type, amountCents: raw.amountCents };
  for (const k of raw.extraKeys ?? []) if (SENSITIVE_KEY.test(k)) counter.dropped++;
  if (type === 'card') {
    if (raw.brand) t.brand = raw.brand.toLowerCase();
    if (raw.pan) {
      const pan = raw.pan.trim();
      const m = PAN_SHAPE.exec(pan);
      if (m) {
        t.first6 = m[1];
        t.last4 = m[2];
        const digits = pan.replace(/\D/g, '');
        if (!/[*xX]/.test(pan) && digits.length >= 13) counter.dropped++; // unmasked PAN received
      }
    }
  }
  return t;
}

export function validateTxn(t: NTxn): string | null {
  if (!t.txnId) return 'missing transaction id';
  if (!Number.isInteger(t.seq) || t.seq < 1) return `${t.txnId}: bad sequence`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t.businessDate)) return `${t.txnId}: bad business date`;
  if (Number.isNaN(Date.parse(t.occurredAt))) return `${t.txnId}: bad event time`;
  if (t.lines.length === 0) return `${t.txnId}: no lines`;
  const sum = t.lines.reduce((a, l) => a + l.amountCents, 0);
  if (sum !== t.totalCents) return `${t.txnId}: lines (${sum}) != total (${t.totalCents})`;
  const paid = t.tenders.reduce((a, x) => a + x.amountCents, 0);
  if (paid !== t.totalCents) return `${t.txnId}: tenders (${paid}) != total (${t.totalCents})`;
  return null;
}

export type { GenTender };
