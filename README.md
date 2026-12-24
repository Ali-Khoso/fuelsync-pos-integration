# FuelSync: POS Integration Platform for Fuel & Convenience Stores

Back-office platform that connects store POS systems (Gilbarco Passport and Verifone Commander/Ruby2 style) to a web dashboard. It pulls sales, fuel, tank and card-settlement data, pushes price changes back to stores, and is built around the problems that make POS integrations hard: duplicate sends, offline stores, conflicting price edits, and card data that must never be stored.

**Live demo:** https://fuelsync-pos-integration.onrender.com (free Render instance: it sleeps when idle, so the first visit can take about a minute)  
**Demo video (47s, male voiceover):** [`demo/fuelsync-demo.mp4`](demo/fuelsync-demo.mp4)

> **About the data.** The POS systems in this repo are **simulated**. A store simulator produces vendor-style XML files (a simplified NAXML/Conexxus-like journal for Passport, a period-close XML for Commander) and plays the part of five stores in CT and RI. The adapters, ingestion pipeline, queue, price push and reconciliation are the real implementation; only the stores are fake. The XML formats are simplified for this project and are **not** certified vendor schemas, so connecting a real Passport or Commander means writing the vendor-specific adapter (see [Adding a POS vendor](#adding-a-pos-vendor)).

![Dashboard](docs/dashboard.png)

## What it does

| Problem in real POS integrations | How FuelSync handles it |
|---|---|
| POS resends the same sales after a timeout | Idempotent ingestion: `(store_id, txn_id)` is the primary key, inserts use `ON CONFLICT DO NOTHING`. A byte-identical file is also deduplicated before it becomes a job. Each sync run reports `received / new / duplicates / rejected`. |
| Store loses internet for hours | The simulated POS keeps recording locally and syncs on reconnect. The back office detects **sequence gaps** in the POS journal numbering, shows which transactions are missing, and a backfill closes them. |
| Price pushes to an offline store | Jobs retry with exponential backoff (5s, 10s, 20s, 40s, 60s), then go to a dead-letter state and the price change is marked `failed`. |
| Back office and store both edited a price | Version numbers detect it. Policy: the back office is the system of record; the store's edit is overwritten and written to a **conflicts** table for review. |
| Fat-finger prices | Validation rejects price moves above 50% unless `force=true`. Every request is audit-logged. |
| Card data | Only brand, first 6 and last 4 digits are stored. Full card numbers, CVV and track data are stripped in the adapter before any database write or log line. The simulator deliberately sends some unmasked PANs with CVV to prove it. |
| Sales don't match the bank | Reconciliation compares POS card tenders to the processor settlement batch per store per day, and shows fees, chargebacks and the expected deposit. Missing sales show up as variance. |
| Fuel vs merchandise | Modelled separately: fuel by grade, gallons, dispenser and price per gallon; merchandise by UPC/PLU, quantity and department. Tank readings are stored per tank. |
| Malformed vendor file | Rejected into a dead-letter job with a `rejected` sync run, without blocking other files. Invalid transactions inside an otherwise good file are rejected individually. |

## Architecture

```mermaid
flowchart LR
  subgraph Stores["Stores (simulated)"]
    P[Passport-style POS]
    C[Commander-style POS]
  end
  P -- "NAXML-style XML<br/>API or signed webhook" --> API
  C -- "period-close XML" --> API
  subgraph FuelSync
    API[Fastify REST API<br/>auth + HMAC webhooks] --> Q[(jobs table<br/>SKIP LOCKED queue)]
    Q --> W[Worker<br/>retries, backoff, dead-letter]
    W --> AD[Vendor adapters<br/>parse, validate, PCI strip]
    AD --> DB[(PostgreSQL)]
    W -- "price book XML" --> GW[POS gateway]
    DASH[Dashboard] --> API
  end
  GW -. "push / conflict check" .-> Stores
  API -. "signed events" .-> EXT[Your systems]
```

- **Adapters** (`src/adapters`): one per POS vendor, translating vendor files into a single internal model and back (price-book updates). Business logic never sees vendor XML.
- **Queue** (`src/services/jobs.ts`): a Postgres-backed job queue using `FOR UPDATE SKIP LOCKED`, so it needs no extra service and is safe with multiple workers. The same interface could sit on Redis/BullMQ.
- **Gateway** (`PosGateway` in `src/services/prices.ts`): the transport to a store. The demo uses the simulator; a production gateway would call the vendor API or drop a file.
- **Worker** runs inside the web process by default (fits Render's free tier). Set `WORKER_INLINE=false` to split it.

## API

| Method & path | Purpose |
|---|---|
| `POST /api/v1/ingest/:storeId` | Send a vendor XML file (`content-type: application/xml`). Auth: `x-api-key`. Returns `202` + job id. `?wait=1` processes inline. |
| `POST /api/v1/webhooks/pos/:storeId` | Same, for POS/middleware. Auth: `x-signature: sha256=<HMAC of raw body>`. |
| `POST /api/v1/price-changes` | `{ storeIds, upc, newPrice, force? }`. Validates, queues, audits. |
| `GET /api/v1/stores` | Status (online / gaps / offline), last data, sequence gaps, today's sales. |
| `GET /api/v1/sales/summary?days=7` | Daily fuel vs merchandise, gallons by grade, departments. |
| `GET /api/v1/reconciliation?days=7` | POS card tenders vs settlement batches. |
| `GET /api/v1/sync-runs`, `/price-changes`, `/conflicts`, `/audit`, `/events`, `/tanks`, `/jobs/stats` | Operations views. |
| `GET /api/v1/health` | Liveness + DB check (public). |

Outbound webhooks: set `WEBHOOK_URL` and events (`sync.completed`, `store.gap_detected`, `store.offline`, `price.pushed`, `price.conflict`, `job.dead`) are delivered as HMAC-signed JSON, with retries.

## Download the project

**Clone it with Git:**

```bash
git clone https://github.com/Ali-Khoso/fuelsync-pos-integration.git
cd fuelsync-pos-integration
```

**Or download it without Git:** click the green **Code** button at the top of this page, choose **Download ZIP**, extract it and open the `fuelsync-pos-integration-main` folder.


## Run locally

You need Node.js 20 or newer. Run these inside the project folder:

```bash
npm ci
npm run dev          # http://localhost:3000, embedded Postgres, simulated stores, no setup
```

The `dev` script already enables the demo settings (`DEMO_MODE`, `SIM_ENABLED`, `SEED_ON_EMPTY`; see `.env.example`). With a real Postgres set `DATABASE_URL`.

On Windows, `npm run dev` needs a Unix-style shell. In PowerShell, use this instead:

```powershell
$env:DEMO_MODE="true"; $env:SIM_ENABLED="true"; $env:SEED_ON_EMPTY="true"
npx tsx watch src/server.ts
```

```bash
npm test             # 20 tests: adapters, idempotency, gaps, PCI stripping, price push, API auth
npm run simulate     # write sample Passport/Commander XML files to ./out
```

## Deploy on Render

`render.yaml` is a Blueprint: one Node web service + one Postgres database.

1. Push this repo to GitHub.
2. Render Dashboard, **New, Blueprint**, pick the repo, **Apply**.
3. First boot seeds simulated stores and 7 days of history through the real ingestion pipeline (about 5 seconds).

Free-tier notes: the web service sleeps after inactivity (first request takes about a minute to wake), and free Postgres databases expire after 30 days. The free 512 MB instance cannot hold the embedded PGlite database used for local runs, so the deployed demo uses Render Postgres through `DATABASE_URL` (the blueprint wires this up; if you create the service by hand, add the database's Internal Database URL as `DATABASE_URL`).

**Production hardening** is intentionally out of scope for a demo: keep `DEMO_MODE=false`, set a long `API_KEY`, put the dashboard behind SSO, use per-store webhook secrets, and add the vendor-specific authentication (e.g. OAuth 2.0 client credentials: access token in the `Authorization` header, secrets in env vars, refresh on expiry) inside the vendor gateway.

## Adding a POS vendor

Implement `PosAdapter` (`parse`, `build`, `buildPriceUpdate`) in `src/adapters/<vendor>.ts`, register it in `src/adapters/index.ts`, and add the vendor to the `pos_vendor` check constraint. Clover or NCR would typically be REST-based, so their adapter would translate JSON orders instead of XML.

## Project layout

```
src/
  adapters/    passport.ts, commander.ts, common.ts (PCI sanitizer, validation)
  services/    ingest, jobs (queue + worker), prices (push + conflicts), queries, events (webhooks, audit)
  sim/         store simulator, deterministic generator, demo seed
  app.ts       REST API and dashboard hosting
  server.ts    boot, seed, in-process worker
public/        dashboard (vanilla JS, no build step)
tests/         vitest + embedded Postgres (PGlite), no external services needed
```

## Tech

Node.js 22, TypeScript, Fastify, PostgreSQL (`pg`; PGlite for tests and local), zod, fast-xml-parser, vitest, GitHub Actions, Render.
