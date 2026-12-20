import type { Vendor } from '../types.js';

export interface CatalogItem {
  upc: string;
  description: string;
  department: string;
  cents: number;
}

export const FUEL: (CatalogItem & { grade: string; weight: number })[] = [
  { upc: 'FUEL-REG', description: 'Regular 87', department: 'Fuel', cents: 329, grade: 'Regular', weight: 58 },
  { upc: 'FUEL-PLUS', description: 'Plus 89', department: 'Fuel', cents: 359, grade: 'Plus', weight: 8 },
  { upc: 'FUEL-PREM', description: 'Premium 93', department: 'Fuel', cents: 389, grade: 'Premium', weight: 14 },
  { upc: 'FUEL-DSL', description: 'Diesel', department: 'Fuel', cents: 399, grade: 'Diesel', weight: 20 },
];

export const MERCH: CatalogItem[] = [
  { upc: '049000028911', description: 'Cola 20oz', department: 'Beverages', cents: 229 },
  { upc: '049000028928', description: 'Lemon Soda 20oz', department: 'Beverages', cents: 229 },
  { upc: '012000001314', description: 'Spring Water 1L', department: 'Beverages', cents: 199 },
  { upc: '012000809972', description: 'Energy Drink 16oz', department: 'Beverages', cents: 319 },
  { upc: '028400090858', description: 'Potato Chips 3oz', department: 'Snacks', cents: 249 },
  { upc: '028400047033', description: 'Corn Chips 3oz', department: 'Snacks', cents: 249 },
  { upc: '040000422114', description: 'Peanut Candy Bar', department: 'Candy', cents: 189 },
  { upc: '040000497310', description: 'Chocolate Bar', department: 'Candy', cents: 189 },
  { upc: '034000001425', description: 'Gum Pack', department: 'Candy', cents: 149 },
  { upc: '070847811169', description: 'Beef Jerky 2.5oz', department: 'Snacks', cents: 699 },
  { upc: '078742370545', description: 'Hot Coffee 12oz', department: 'Coffee', cents: 199 },
  { upc: '078742370552', description: 'Hot Coffee 16oz', department: 'Coffee', cents: 249 },
  { upc: '078742370569', description: 'Iced Coffee 16oz', department: 'Coffee', cents: 329 },
  { upc: '021130126026', description: 'Breakfast Sandwich', department: 'Foodservice', cents: 449 },
  { upc: '021130126033', description: 'Hot Dog', department: 'Foodservice', cents: 249 },
  { upc: '021130126040', description: 'Pizza Slice', department: 'Foodservice', cents: 349 },
  { upc: '075720001316', description: 'Motor Oil 1qt', department: 'Automotive', cents: 899 },
  { upc: '075720001323', description: 'Windshield Washer 1gal', department: 'Automotive', cents: 399 },
  { upc: '041220576463', description: 'Milk 1/2 gal', department: 'Grocery', cents: 399 },
  { upc: '072250011311', description: 'White Bread', department: 'Grocery', cents: 349 },
  { upc: '041570054161', description: 'Ice Cream Pint', department: 'Grocery', cents: 549 },
  { upc: '073150005011', description: 'Lottery Scratch Ticket', department: 'Lottery', cents: 500 },
];

export const ITEMS: CatalogItem[] = [...FUEL, ...MERCH];

export interface StoreDef {
  id: string;
  name: string;
  city: string;
  state: string;
  vendor: Vendor;
  fuelOffsetCents: number;
}

export const STORES: StoreDef[] = [
  { id: 'RR-101', name: 'Demo Fuel & Go - Hartford', city: 'Hartford', state: 'CT', vendor: 'passport', fuelOffsetCents: 0 },
  { id: 'RR-102', name: 'Demo Fuel & Go - New Haven', city: 'New Haven', state: 'CT', vendor: 'commander', fuelOffsetCents: 2 },
  { id: 'RR-103', name: 'Demo Fuel & Go - Providence', city: 'Providence', state: 'RI', vendor: 'passport', fuelOffsetCents: -4 },
  { id: 'RR-104', name: 'Demo Fuel & Go - Warwick', city: 'Warwick', state: 'RI', vendor: 'commander', fuelOffsetCents: -3 },
  { id: 'RR-105', name: 'Demo Fuel & Go - Stamford', city: 'Stamford', state: 'CT', vendor: 'passport', fuelOffsetCents: 5 },
];

export const basePriceCents = (store: StoreDef, item: CatalogItem) =>
  item.department === 'Fuel' ? item.cents + store.fuelOffsetCents : item.cents;
