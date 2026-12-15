/**
 * The non-secret connection rows: one per actor key, in the app's
 * connections table. Token values are never here (see tokens.ts).
 */

import type { D1Like } from '@sprigr/apps-app-sdk';
import { redactSecrets } from '@sprigr/apps-redact';
import { assertIdent } from './sql';
import type { AccountInfo, ConnectionRow, ConnectionSettings } from './types';

/** A label, not a log: long enough for any token-endpoint error. */
export const REFRESH_ERROR_MAX_CHARS = 300;

export interface UpsertConnection {
  actorKey: string;
  platformUserId?: string | null;
  agentId?: string | null;
  account: AccountInfo | null;
  scopesGranted: string | null;
  settings?: ConnectionSettings | null;
}

export interface ConnectionRows {
  readonly table: string;
  get(actorKey: string): Promise<ConnectionRow | null>;
  /**
   * Insert or replace after a successful code exchange. A reconnect is a
   * fresh grant: it clears any recorded refresh failure and keeps the
   * original connect time.
   */
  upsert(row: UpsertConnection): Promise<void>;
  markRefreshed(actorKey: string): Promise<void>;
  markRefreshFailed(actorKey: string, error: string): Promise<void>;
  delete(actorKey: string): Promise<void>;
  /** Least recently refreshed first (never refreshed first of all). */
  list(): Promise<ConnectionRow[]>;
  count(): Promise<number>;
  /** Merge into the row's settings. Only on a table with a settings column. */
  updateSettings(actorKey: string, patch: ConnectionSettings): Promise<ConnectionSettings | null>;
}

export function parseSettings(raw: unknown): ConnectionSettings {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: ConnectionSettings = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) if (typeof val === 'string') out[k] = val;
    return out;
  } catch {
    return {};
  }
}

export function connectionRows(db: D1Like, table: string, opts: { settingsColumn?: boolean } = {}): ConnectionRows {
  assertIdent(table);
  const settingsColumn = !!opts.settingsColumn;
  return {
    table,
    async get(actorKey) {
      return (await db.prepare(`SELECT * FROM ${table} WHERE actor_key = ?`).bind(actorKey).first<ConnectionRow>()) ?? null;
    },
    async upsert(row) {
      const now = Date.now();
      const a = row.account;
      const cols: Array<[string, unknown]> = [
        ['actor_key', row.actorKey],
        ['sprigr_user_id', row.platformUserId ?? null],
        ['sprigr_agent_id', row.platformUserId ? null : (row.agentId ?? null)],
        ['account_id', a?.id ?? null],
        ['email', a?.email ?? null],
        ['display_name', a?.label ?? null],
        ['scopes_granted', row.scopesGranted],
      ];
      if (settingsColumn) cols.push(['settings', JSON.stringify(row.settings ?? {})]);
      for (const [name, value] of Object.entries(a?.columns ?? {})) {
        if (cols.some(([c]) => c === name)) continue;
        cols.push([assertIdent(name, 'column'), value]);
      }
      cols.push(['created_at', now], ['updated_at', now], ['last_refresh_at', now]);
      const names = cols.map(([c]) => c);
      const updates = names
        .filter((c) => c !== 'actor_key' && c !== 'created_at')
        .map((c) => `${c} = excluded.${c}`)
        .concat(['last_refresh_error = NULL', 'last_refresh_failed_at = NULL']);
      await db
        .prepare(
          `INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})
           ON CONFLICT(actor_key) DO UPDATE SET ${updates.join(', ')}`,
        )
        .bind(...cols.map(([, v]) => v))
        .run();
    },
    async markRefreshed(actorKey) {
      const now = Date.now();
      await db
        .prepare(`UPDATE ${table} SET last_refresh_at = ?, updated_at = ?, last_refresh_error = NULL, last_refresh_failed_at = NULL WHERE actor_key = ?`)
        .bind(now, now, actorKey)
        .run();
    },
    async markRefreshFailed(actorKey, error) {
      const now = Date.now();
      await db
        .prepare(`UPDATE ${table} SET last_refresh_error = ?, last_refresh_failed_at = ?, updated_at = ? WHERE actor_key = ?`)
        .bind(redactSecrets(error).slice(0, REFRESH_ERROR_MAX_CHARS), now, now, actorKey)
        .run();
    },
    async delete(actorKey) {
      await db.prepare(`DELETE FROM ${table} WHERE actor_key = ?`).bind(actorKey).run();
    },
    async list() {
      const res = await db.prepare(`SELECT * FROM ${table} ORDER BY last_refresh_at ASC`).all<ConnectionRow>();
      return res.results ?? [];
    },
    async count() {
      const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
      return Number(row?.n ?? 0);
    },
    async updateSettings(actorKey, patch) {
      if (!settingsColumn) throw new Error(`actor-connections: ${table} has no settings column`);
      const row = await this.get(actorKey);
      if (!row) return null;
      const next = { ...parseSettings(row.settings), ...patch };
      await db.prepare(`UPDATE ${table} SET settings = ?, updated_at = ? WHERE actor_key = ?`).bind(JSON.stringify(next), Date.now(), actorKey).run();
      return next;
    },
  };
}
