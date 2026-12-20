import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db.js';

export async function emit(db: Db, event: string, payload: Record<string, unknown>): Promise<void> {
  await db.query(`insert into webhook_events(event, payload) values ($1, $2::jsonb)`, [event, JSON.stringify(payload)]);
}

export async function audit(
  db: Db,
  actor: string,
  action: string,
  storeId: string | null,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await db.query(`insert into audit_log(actor, action, store_id, detail) values ($1,$2,$3,$4::jsonb)`, [
    actor,
    action,
    storeId,
    JSON.stringify(detail),
  ]);
}

export const sign = (body: string, secret: string) =>
  'sha256=' + createHmac('sha256', secret).update(body).digest('hex');

/** Constant-time check of an `x-signature: sha256=<hmac>` header over the raw body. */
export function verifySignature(body: string, header: string | undefined, secret: string): boolean {
  if (!header) return false;
  const a = Buffer.from(sign(body, secret));
  const b = Buffer.from(header);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Outbound webhooks: signed POSTs to WEBHOOK_URL. Events stay queued until delivered. */
export async function deliverWebhooks(db: Db, url: string, secret: string): Promise<number> {
  if (!url) return 0;
  const { rows } = await db.query(
    `select id::int as id, event, payload from webhook_events where delivered = false and attempts < 5 order by id limit 20`,
  );
  let ok = 0;
  for (const ev of rows) {
    const body = JSON.stringify({ id: ev.id, event: ev.event, data: ev.payload });
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature': sign(body, secret) },
        body,
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await db.query(`update webhook_events set delivered = true, attempts = attempts + 1 where id = $1`, [ev.id]);
      ok++;
    } catch {
      await db.query(`update webhook_events set attempts = attempts + 1 where id = $1`, [ev.id]);
    }
  }
  return ok;
}
