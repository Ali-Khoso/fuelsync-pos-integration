import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';

export type Row = Record<string, any>;
export interface QueryResult<T> {
  rows: T[];
  rowCount: number;
}

/**
 * Tiny DB abstraction: node-postgres in production (Render Postgres), PGlite
 * (real Postgres compiled to WASM) for tests and zero-setup local runs.
 */
export interface Db {
  kind: 'pg' | 'pglite';
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  exec(sql: string): Promise<void>;
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function pgDb(url: string, ssl = false): Db {
  const pool = new pg.Pool({
    connectionString: url,
    max: 8,
    ssl: ssl ? { rejectUnauthorized: false } : undefined,
  });
  const wrap = (c: { query: (s: string, p?: unknown[]) => Promise<any> }, kind: 'pg'): Omit<Db, 'tx' | 'close'> => ({
    kind,
    async query(sql, params) {
      const r = await c.query(sql, params as unknown[]);
      return { rows: r.rows, rowCount: r.rowCount ?? r.rows.length };
    },
    async exec(sql) {
      await c.query(sql);
    },
  });
  const base = wrap(pool, 'pg');
  return {
    ...base,
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const inner: Db = {
          ...wrap(client, 'pg'),
          tx: (f) => f(inner), // nested = same transaction
          close: async () => {},
        };
        const out = await fn(inner);
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

export async function pgliteDb(dataDir?: string): Promise<Db> {
  const lite = dataDir ? new PGlite(dataDir) : new PGlite();
  await lite.waitReady;
  const wrap = (c: { query: (s: string, p?: unknown[]) => Promise<any>; exec: (s: string) => Promise<any> }) => ({
    kind: 'pglite' as const,
    async query(sql: string, params?: unknown[]) {
      const r = await c.query(sql, params as unknown[]);
      return { rows: r.rows as any[], rowCount: (r.affectedRows ?? r.rows.length) as number };
    },
    async exec(sql: string) {
      await c.exec(sql);
    },
  });
  const base = wrap(lite);
  const db: Db = {
    ...base,
    async tx(fn) {
      return lite.transaction(async (t) => {
        const inner: Db = { ...wrap(t as any), tx: (f) => f(inner), close: async () => {} };
        return fn(inner);
      });
    },
    close: () => lite.close(),
  };
  return db;
}

export async function openDb(databaseUrl: string | undefined, ssl: boolean): Promise<Db> {
  if (databaseUrl) return pgDb(databaseUrl, ssl);
  return pgliteDb();
}
