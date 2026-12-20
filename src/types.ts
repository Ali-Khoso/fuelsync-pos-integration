export type Vendor = 'passport' | 'commander';

export interface NTender {
  type: 'cash' | 'card' | 'other';
  amountCents: number;
  brand?: string;
  first6?: string;
  last4?: string;
}

export interface NLine {
  kind: 'merch' | 'fuel';
  upc?: string;
  department?: string;
  description?: string;
  qty: number; // units for merch, gallons for fuel
  unitPrice: number; // dollars
  amountCents: number;
  grade?: string;
  dispenser?: number;
}

export interface NTxn {
  txnId: string;
  seq: number;
  businessDate: string; // YYYY-MM-DD
  occurredAt: string; // ISO
  totalCents: number;
  lines: NLine[];
  tenders: NTender[];
}

export interface NTank {
  tank: number;
  grade: string;
  readAt: string;
  gallons: number;
  capacity: number;
}

export interface NSettlement {
  batchId: string;
  businessDate: string;
  grossCents: number;
  feesCents: number;
  chargebacksCents: number;
}

export interface NBatch {
  vendor: Vendor;
  storeId?: string;
  txns: NTxn[];
  tanks: NTank[];
  settlements: NSettlement[];
}

export interface ParseResult {
  batch: NBatch;
  rejected: number;
  reasons: string[];
  /** count of sensitive fields (full PAN, CVV, track data) stripped before anything was stored */
  sensitiveDropped: number;
}

/** Generator-only tender: may carry raw card fields to simulate a misconfigured POS. */
export interface GenTender extends NTender {
  pan?: string;
  cvv?: string;
}
export interface GenTxn extends Omit<NTxn, 'tenders'> {
  tenders: GenTender[];
}
