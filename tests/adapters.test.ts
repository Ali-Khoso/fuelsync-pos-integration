import { describe, expect, it } from 'vitest';
import { STORES } from '../src/sim/catalog.js';
import { basePriceFn, generateRange, seqRangeOfDay } from '../src/sim/generator.js';
import { getAdapter } from '../src/adapters/index.js';

const date = '2026-12-01';
const { first } = seqRangeOfDay(date);
const passport = STORES.find((s) => s.vendor === 'passport')!;
const commander = STORES.find((s) => s.vendor === 'commander')!;

describe('vendor adapters', () => {
  for (const store of [passport, commander]) {
    it(`${store.vendor}: build -> parse round trip keeps every sale and total`, () => {
      const txns = generateRange(store, first, first + 29, basePriceFn(store));
      const xml = getAdapter(store.vendor).build(store.id, txns, [], []);
      const { batch, rejected } = getAdapter(store.vendor).parse(xml);
      expect(rejected).toBe(0);
      expect(batch.txns).toHaveLength(30);
      expect(batch.txns.map((t) => t.totalCents)).toEqual(txns.map((t) => t.totalCents));
      expect(batch.txns[0].lines.some((l) => l.upc?.startsWith('0') || l.kind === 'fuel')).toBe(true);
    });
  }

  it('commander: full card numbers and CVV are stripped, only brand/first6/last4 survive', () => {
    const txns = generateRange(commander, first, first + 59, basePriceFn(commander)); // every 10th sale carries a raw PAN+CVV
    const xml = getAdapter('commander').build(commander.id, txns, [], []);
    expect(xml).toContain('4111111111111111'); // the raw file really does contain it
    const res = getAdapter('commander').parse(xml);
    expect(res.sensitiveDropped).toBeGreaterThan(0);
    expect(JSON.stringify(res.batch)).not.toContain('4111111111111111');
    expect(JSON.stringify(res.batch)).not.toContain('"cvv"');
    const card = res.batch.txns.flatMap((t) => t.tenders).find((t) => t.type === 'card')!;
    expect(card.first6).toMatch(/^\d{6}$/);
    expect(card.last4).toMatch(/^\d{4}$/);
  });

  it('rejects a transaction whose lines do not add up, keeps the rest of the file', () => {
    const txns = generateRange(passport, first, first + 4, basePriceFn(passport));
    let xml = getAdapter('passport').build(passport.id, txns, [], []);
    xml = xml.replace(/<Amount>(\d+\.\d\d)<\/Amount>/, '<Amount>999.99</Amount>');
    const res = getAdapter('passport').parse(xml);
    expect(res.rejected).toBe(1);
    expect(res.batch.txns).toHaveLength(4);
  });

  it('malformed XML raises a parse error', () => {
    expect(() => getAdapter('passport').parse('<NAXML-POSJournal><oops>')).toThrow();
  });
});
