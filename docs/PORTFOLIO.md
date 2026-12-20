# Portfolio notes: how to present FuelSync

## CV entry

**FuelSync: POS Integration & Store Dashboard** | Node.js, TypeScript, PostgreSQL, REST/webhooks, Render | [GitHub](https://github.com/Ali-Khoso/fuelsync-pos-integration)

- Built a POS-to-web integration platform for multi-store fuel and convenience retail, with vendor adapters for Gilbarco Passport-style (NAXML/Conexxus-like) and Verifone Commander/Ruby2-style XML feeds, tested against a store simulator.
- Designed idempotent ingestion, a Postgres-backed retry queue with exponential backoff and dead-lettering, and POS sequence-gap detection so duplicate sends and offline stores never double-count or lose sales.
- Implemented safe price-book push to stores with validation, version-based conflict resolution (back office as system of record), audit logging and signed webhooks.
- Added card reconciliation (POS tenders vs processor settlement, fees, chargebacks) and PCI-aware handling that strips full card numbers and CVV before storage.
- Shipped a live operations dashboard, 20 automated tests and a Render blueprint (web service + Postgres).

## Be precise about what is real

- The stores are **simulated**. Say "tested against a vendor-format simulator", never "integrated with live Passport/Commander stores".
- The adapters parse simplified vendor-style XML. A real integration needs the vendor's actual schema, credentials and often a vendor certification process.
- Job applications with a screening question like "have you built or maintained a production POS integration?" should be answered honestly. This project is evidence of skill and design thinking, not of production POS experience.

## Interview talking points

1. **Why idempotency is a primary key, not a time window.** Rejecting requests "within 5 minutes" drops real sales. A unique `(store_id, txn_id)` makes every retry safe.
2. **Gap detection uses the POS's own sequence numbers.** A store that is silent looks the same as a store with no sales; contiguous journal numbers tell you what is actually missing.
3. **Conflict policy is a business decision.** Version numbers detect the conflict; a stated rule (system of record) resolves it; the conflicts table keeps humans in the loop.
4. **Reconciliation explains money.** POS card sales vs settled batch vs deposit (after fees and chargebacks) is how you find missing data, not just wrong data.
5. **PCI scope reduction.** Never store what you do not need: tokens or last-4 only, strip at the boundary, never log bodies.
6. **Why a Postgres queue.** `SKIP LOCKED` gives at-least-once delivery without another service; the handlers are idempotent so at-least-once is safe. Swap in Redis/BullMQ if throughput demands it.
