/**
 * Per-install D1 key-value settings store.
 *
 * The standard shape every app's `<app>_settings` table follows:
 *   CREATE TABLE <app>_settings (
 *     key        TEXT PRIMARY KEY,
 *     value      TEXT NOT NULL,
 *     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
 *   );
 *
 * Apps pick their own table name. The store is structural: it expects
 * the `key`, `value`, `updated_at` columns named exactly that.
 *
 * Use this for non-sensitive install-scoped state: selected environment,
 * external company id pinned by the brand, webhook secrets the app
 * registered itself, sync cursors, feature toggles. For OAuth tokens
 * (refresh-rotated), use `makeD1TokenStore` instead so the shape is
 * compatible with @sprigr/apps-oauth-utils.
 */

import type { D1Like } from './types';

export interface SettingsStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  getAll(): Promise<Record<string, string>>;
}

export interface MakeSettingsStoreOpts {
  db: D1Like;
  /** Table name. Must already exist via the app's migration. */
  table: string;
  /**
   * Remember what `get` read, a missing key included, for `ttlMs` in this
   * isolate. For settings read on every request. A write through any store on
   * the same `db` and table is seen at once here; other isolates may serve the
   * old value until their `ttlMs` passes. Leave it out for a sync cursor or
   * anything two isolates must agree on.
   */
  cached?: { ttlMs: number };
}

/** What this isolate has read of one table. `writes` tells a read that a write overtook it. */
interface TableCache {
  writes: number;
  values: Map<string, { value: string | null; expires: number }>;
}

/** Keyed by the binding, so stores built per request share it and two databases never do. */
const caches = new WeakMap<D1Like, Map<string, TableCache>>();
/** Settings tables hold a few dozen keys. This only stops a caller-made key from growing the map for ever. */
const MAX_CACHED_KEYS = 1_000;

function cacheFor(db: D1Like, table: string): TableCache {
  let tables = caches.get(db);
  if (!tables) caches.set(db, (tables = new Map()));
  let cache = tables.get(table);
  if (!cache) tables.set(table, (cache = { writes: 0, values: new Map() }));
  return cache;
}

export function makeSettingsStore(opts: MakeSettingsStoreOpts): SettingsStore {
  const { db, table, cached } = opts;
  if (cached && !(Number.isFinite(cached.ttlMs) && cached.ttlMs > 0)) {
    throw new Error('d1-kv: cached.ttlMs must be a number of milliseconds above 0');
  }
  // Table name comes from the app's own manifest-declared migrations,
  // never from user input. SQLite cannot parameterise identifiers, so
  // direct interpolation is the only option. Reject anything that
  // isn't a plain identifier to keep this safe even when callers get
  // sloppy about constants.
  assertIdent(table);

  const read = async (key: string): Promise<string | null> => {
    const row = await db
      .prepare(`SELECT value FROM ${table} WHERE key = ?`)
      .bind(key)
      .first<{ value: string }>();
    return row?.value ?? null;
  };

  // Forgets the key before the write and again after it, so a read that ran
  // beside the write never leaves the old value behind. A failed write forgets
  // it too: D1 may have applied it.
  const write = async (key: string, run: () => Promise<unknown>): Promise<void> => {
    const forget = (): void => {
      const cache = caches.get(db)?.get(table);
      if (!cache) return;
      cache.writes += 1;
      cache.values.delete(key);
    };
    forget();
    try {
      await run();
    } finally {
      forget();
    }
  };

  return {
    async get(key) {
      if (!cached) return read(key);
      const cache = cacheFor(db, table);
      const hit = cache.values.get(key);
      if (hit && hit.expires > Date.now()) return hit.value;
      const { writes } = cache;
      const value = await read(key);
      if (cache.writes === writes) {
        if (cache.values.size >= MAX_CACHED_KEYS) cache.values.clear();
        cache.values.set(key, { value, expires: Date.now() + cached.ttlMs });
      }
      return value;
    },
    async set(key, value) {
      await write(key, () =>
        db
          .prepare(
            `INSERT INTO ${table} (key, value, updated_at)
             VALUES (?, ?, datetime('now'))
           ON CONFLICT(key) DO UPDATE SET
             value = excluded.value,
             updated_at = datetime('now')`,
          )
          .bind(key, value)
          .run(),
      );
    },
    async delete(key) {
      await write(key, () => db.prepare(`DELETE FROM ${table} WHERE key = ?`).bind(key).run());
    },
    async getAll() {
      const rows = await db
        .prepare(`SELECT key, value FROM ${table}`)
        .all<{ key: string; value: string }>();
      const out: Record<string, string> = {};
      for (const r of rows.results ?? []) out[r.key] = r.value;
      return out;
    },
  };
}

const IDENT_RX = /^[A-Za-z_][A-Za-z0-9_]*$/;
function assertIdent(name: string): void {
  if (!IDENT_RX.test(name)) {
    throw new Error(
      `d1-kv: table name "${name}" is not a plain SQL identifier`,
    );
  }
}
