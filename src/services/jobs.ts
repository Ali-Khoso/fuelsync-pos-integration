import { createHash } from 'node:crypto';
import type { Db } from '../db.js';
import { emit } from './events.js';

/** Thrown by handlers when retrying can never help (malformed file, unknown store). */
export class PermanentError extends Error {}

export interface Job {
  id: number;
  kind: string;
  store_id: string | null;
  payload: any;
  attempts: number;
  max_attempts: number;
}
export type Handler = (db: Db, job: Job) => Promise<void>;
export type Handlers = Record<string, Handler>;

export const hash = (s: string) => createHash('sha256').update(s).digest('hex');

export async function enqueue(
  db: Db,
  kind: string,
  storeId: string | null,
  payload: unknown,
  opts: { dedupeKey?: string; maxAttempts?: number } = {},
): Promise<{ id: number; duplicate: boolean }> {
  const ins = await db.query(
    `insert into jobs(kind, store_id, payload, dedupe_key, max_attempts)
     values ($1,$2,$3::jsonb,$4,$5)
     on conflict (dedupe_key) do nothing
     returning id::int as id`,
    [kind, storeId, JSON.stringify(payload), opts.dedupeKey ?? null, opts.maxAttempts ?? 6],
  );
  if (ins.rows[0]) return { id: ins.rows[0].id, duplicate: false };
  const ex = await db.query(`select id::int as id from jobs where dedupe_key = $1`, [opts.dedupeKey]);
  return { id: ex.rows[0].id, duplicate: true };
}

async function claim(db: Db): Promise<Job | null> {
  const r = await db.query<Job>(
    `update jobs set status = 'running', attempts = attempts + 1, started_at = now()
     where id = (
       select id from jobs where status = 'queued' and run_after <= now()
       order by id for update skip locked limit 1
     )
     returning id::int as id, kind, store_id, payload, attempts, max_attempts`,
  );
  return r.rows[0] ?? null;
}

/** Exponential backoff: base * 2^(attempt-1), capped at 60s. */
export const backoffSeconds = (attempt: number, base: number) => Math.min(60, base * 2 ** (attempt - 1));

export async function runPending(db: Db, handlers: Handlers, backoffBaseSec = 5, limit = 200): Promise<number> {
  // Recover jobs whose worker died mid-run.
  await db.query(`update jobs set status = 'queued' where status = 'running' and started_at < now() - interval '5 minutes'`);
  let done = 0;
  for (let i = 0; i < limit; i++) {
    const job = await claim(db);
    if (!job) break;
    try {
      const h = handlers[job.kind];
      if (!h) throw new PermanentError(`no handler for job kind ${job.kind}`);
      await h(db, job);
      await db.query(`update jobs set status = 'done', finished_at = now(), last_error = null where id = $1`, [job.id]);
      done++;
    } catch (e) {
      const msg = (e as Error).message.slice(0, 500);
      const dead = e instanceof PermanentError || job.attempts >= job.max_attempts;
      if (dead) {
        await db.query(`update jobs set status = 'dead', finished_at = now(), last_error = $2 where id = $1`, [job.id, msg]);
        await emit(db, 'job.dead', { jobId: job.id, kind: job.kind, storeId: job.store_id, error: msg });
      } else {
        const delay = backoffSeconds(job.attempts, backoffBaseSec);
        await db.query(
          `update jobs set status = 'queued', last_error = $2, run_after = now() + ($3 || ' seconds')::interval where id = $1`,
          [job.id, msg, String(delay)],
        );
      }
    }
  }
  return done;
}

export function startWorker(
  db: Db,
  handlers: Handlers,
  opts: { backoffBaseSec: number; intervalMs?: number; onTick?: () => Promise<void>; log?: (m: string) => void },
) {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await runPending(db, handlers, opts.backoffBaseSec);
      await opts.onTick?.();
    } catch (e) {
      opts.log?.(`worker tick failed: ${(e as Error).message}`);
    } finally {
      busy = false;
    }
  }, opts.intervalMs ?? 1000);
  return () => clearInterval(timer);
}
