import type { Db } from './db.js';

/** Idempotent schema. Money is integer cents; business dates are ISO text. */
export const SCHEMA = `
create table if not exists stores (
  id text primary key,
  name text not null,
  city text,
  state text not null,
  pos_vendor text not null check (pos_vendor in ('passport','commander')),
  last_seen_at timestamptz,
  last_seq int not null default 0,
  forced_offline boolean not null default false,
  offline_notified boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists items (
  upc text primary key,
  description text not null,
  department text not null,
  base_price_cents int not null
);

create table if not exists store_prices (
  store_id text not null references stores(id),
  upc text not null references items(upc),
  price_cents int not null,
  version int not null default 1,
  updated_at timestamptz not null default now(),
  primary key (store_id, upc)
);

create table if not exists transactions (
  store_id text not null references stores(id),
  txn_id text not null,
  seq int not null,
  business_date text not null,
  occurred_at timestamptz not null,
  total_cents int not null,
  created_at timestamptz not null default now(),
  primary key (store_id, txn_id)
);
create index if not exists idx_txn_store_date on transactions (store_id, business_date);
create index if not exists idx_txn_store_seq on transactions (store_id, seq);

create table if not exists transaction_lines (
  id serial primary key,
  store_id text not null,
  txn_id text not null,
  kind text not null check (kind in ('merch','fuel')),
  upc text,
  department text,
  description text,
  qty double precision not null,
  unit_price double precision not null,
  amount_cents int not null,
  grade text,
  dispenser int,
  foreign key (store_id, txn_id) references transactions (store_id, txn_id) on delete cascade
);
create index if not exists idx_lines_txn on transaction_lines (store_id, txn_id);

-- PCI: only brand, first6 and last4 are ever stored. No CVV, no full PAN, no track data.
create table if not exists tenders (
  id serial primary key,
  store_id text not null,
  txn_id text not null,
  tender text not null check (tender in ('cash','card','other')),
  amount_cents int not null,
  card_brand text,
  card_first6 text,
  card_last4 text,
  foreign key (store_id, txn_id) references transactions (store_id, txn_id) on delete cascade
);
create index if not exists idx_tenders_txn on tenders (store_id, txn_id);

create table if not exists tank_readings (
  store_id text not null,
  tank int not null,
  grade text not null,
  read_at timestamptz not null,
  gallons double precision not null,
  capacity double precision not null,
  primary key (store_id, tank, read_at)
);

create table if not exists settlements (
  store_id text not null,
  batch_id text not null,
  business_date text not null,
  gross_cents int not null,
  fees_cents int not null,
  chargebacks_cents int not null default 0,
  primary key (store_id, batch_id)
);

create table if not exists jobs (
  id serial primary key,
  kind text not null,
  store_id text,
  payload jsonb not null,
  status text not null default 'queued' check (status in ('queued','running','done','dead')),
  attempts int not null default 0,
  max_attempts int not null default 6,
  run_after timestamptz not null default now(),
  last_error text,
  dedupe_key text unique,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create index if not exists idx_jobs_ready on jobs (status, run_after);

create table if not exists sync_runs (
  id serial primary key,
  store_id text not null,
  vendor text,
  kind text not null,
  status text not null,
  received int not null default 0,
  inserted int not null default 0,
  duplicates int not null default 0,
  rejected int not null default 0,
  sensitive_dropped int not null default 0,
  gaps text,
  error text,
  started_at timestamptz not null default now()
);

create table if not exists price_changes (
  id serial primary key,
  store_id text not null,
  upc text not null,
  old_cents int,
  new_cents int not null,
  base_version int,
  status text not null check (status in ('pending','pushed','failed')),
  attempts int not null default 0,
  requested_by text,
  error text,
  created_at timestamptz not null default now(),
  pushed_at timestamptz
);

create table if not exists conflicts (
  id serial primary key,
  store_id text not null,
  upc text not null,
  backoffice_cents int,
  backoffice_base_version int,
  store_cents int,
  store_version int,
  resolution text not null,
  created_at timestamptz not null default now()
);

create table if not exists audit_log (
  id serial primary key,
  at timestamptz not null default now(),
  actor text,
  action text not null,
  store_id text,
  detail jsonb
);

create table if not exists webhook_events (
  id serial primary key,
  event text not null,
  payload jsonb not null,
  delivered boolean not null default false,
  attempts int not null default 0,
  created_at timestamptz not null default now()
);
`;

export async function migrate(db: Db): Promise<void> {
  await db.exec(SCHEMA);
}
