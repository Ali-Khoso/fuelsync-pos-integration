/**
 * Offline demo: generates one day of vendor XML for each simulated store into ./out
 * so you can inspect the Passport- and Commander-style files and POST them to /api/v1/ingest/:storeId.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { getAdapter } from '../adapters/index.js';
import { STORES } from '../sim/catalog.js';
import { basePriceFn, generateRange, generateSettlement, generateTanks, seqRangeOfDay } from '../sim/generator.js';

const date = process.argv[2] ?? new Date(Date.now() - 86400000).toISOString().slice(0, 10);
mkdirSync('out', { recursive: true });
for (const s of STORES) {
  const { first, last } = seqRangeOfDay(date);
  const xml = getAdapter(s.vendor).build(s.id, generateRange(s, first, last, basePriceFn(s)), generateTanks(s, date), [generateSettlement(s, date)]);
  const file = `out/${s.id}-${s.vendor}-${date}.xml`;
  writeFileSync(file, xml);
  console.log(`wrote ${file} (${(xml.length / 1024).toFixed(0)} KB)`);
}
console.log('\nSend one:  curl -X POST localhost:3000/api/v1/ingest/RR-101?wait=1 -H "content-type: application/xml" -H "x-api-key: $API_KEY" --data-binary @out/RR-101-passport-' + date + '.xml');
