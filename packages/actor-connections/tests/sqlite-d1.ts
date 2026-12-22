/** A real SQLite database (node:sqlite) behind D1Like, with the package's own schema applied. */

import { createRequire } from 'node:module';
import type { D1Like } from '@sprigr/apps-app-sdk';

interface Stmt {
  all(...p: unknown[]): unknown[];
  get(...p: unknown[]): unknown;
  run(...p: unknown[]): { changes: number | bigint };
}
interface Db {
  exec(sql: string): void;
  prepare(sql: string): Stmt;
}
// Through createRequire: vite strips the `node:` prefix while resolving.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (p: string) => Db };

export interface SqliteD1 extends D1Like {
  query<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[];
}

function coerce(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

export function makeSqliteD1(schema: string): SqliteD1 {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  const prepared = (sql: string, params: unknown[] = []) => ({
    bind: (...p: unknown[]) => prepared(sql, p.map(coerce)),
    async run() {
      const r = db.prepare(sql).run(...params);
      return { success: true, meta: { changes: Number(r.changes) } };
    },
    async first<T>() {
      return ((db.prepare(sql).get(...params) as T | undefined) ?? null) as T | null;
    },
    async all<T>() {
      return { results: db.prepare(sql).all(...params) as T[] };
    },
  });
  return {
    prepare: (sql: string) => prepared(sql) as never,
    query: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params.map(coerce)) as T[],
  };
}
