import type { GenTxn, NSettlement, NTank, ParseResult, Vendor } from '../types.js';
import { buildPassport, buildPassportPriceUpdate, parsePassport } from './passport.js';
import { buildCommander, buildCommanderPriceUpdate, parseCommander } from './commander.js';

export interface PosAdapter {
  vendor: Vendor;
  parse(xml: string): ParseResult;
  build(storeId: string, txns: GenTxn[], tanks: NTank[], settlements: NSettlement[]): string;
  buildPriceUpdate(storeId: string, upc: string, description: string, cents: number, version: number): string;
}

const passport: PosAdapter = {
  vendor: 'passport',
  parse: parsePassport,
  build: buildPassport,
  buildPriceUpdate: buildPassportPriceUpdate,
};
const commander: PosAdapter = {
  vendor: 'commander',
  parse: parseCommander,
  build: buildCommander,
  buildPriceUpdate: buildCommanderPriceUpdate,
};

/** Add a vendor (Clover, NCR, ...) by implementing PosAdapter and registering it here. */
export const adapters: Record<Vendor, PosAdapter> = { passport, commander };

export const getAdapter = (v: Vendor): PosAdapter => {
  const a = adapters[v];
  if (!a) throw new Error(`no adapter for vendor ${v}`);
  return a;
};

export { ParseError } from './common.js';
