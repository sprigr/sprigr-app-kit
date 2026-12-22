/**
 * Table names and the schema an app copies into its own migration.
 *
 * The package never runs DDL. Migrations are the app's, numbered and
 * immutable once published, so `migrationSql` is a generator to paste from,
 * not something to call at runtime.
 */

import type { TableNames } from './types';

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function assertIdent(name: string, what = 'table'): string {
  if (!IDENT.test(name)) throw new Error(`actor-connections: ${what} name "${name}" is not a plain identifier`);
  return name;
}

/** `dropbox` gives dropbox_connections, dropbox_secrets, ... */
export function tableNames(prefix: string, overrides: Partial<TableNames> = {}): Required<TableNames> {
  const p = prefix.replace(/-/g, '_');
  const t: Required<TableNames> = {
    connections: `${p}_connections`,
    secrets: `${p}_secrets`,
    pending: `${p}_pending_oauth`,
    completions: `${p}_oauth_completions`,
    refusals: `${p}_oauth_refusals`,
    lease: `${p}_refresh_lease`,
    adminConnections: `${p}_admin_connections`,
    ...overrides,
  };
  for (const [k, v] of Object.entries(t)) if (v != null) assertIdent(v, k);
  return t;
}

export interface MigrationSqlOptions {
  /** Add the `settings` column (per-connection realm, org, site, company file). */
  settings?: boolean;
  /** Add the refresh lease table (providers that rotate refresh tokens). */
  lease?: boolean;
  /** Add the admin connections table. */
  admin?: boolean;
}

function connectionsTable(name: string, settings: boolean): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
  actor_key              TEXT PRIMARY KEY,   -- u:<platform user id> | a:<agent id>
  sprigr_user_id         TEXT,
  sprigr_agent_id        TEXT,
  account_id             TEXT,
  email                  TEXT,
  display_name           TEXT,${settings ? '\n  settings               TEXT,               -- JSON object' : ''}
  scopes_granted         TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  last_refresh_at        INTEGER,
  last_refresh_error     TEXT,
  last_refresh_failed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_${name}_refresh ON ${name}(last_refresh_at);`;
}

/** The whole schema for a new app, in one migration file. */
export function migrationSql(prefix: string, opts: MigrationSqlOptions = {}): string {
  const t = tableNames(prefix);
  const parts = [
    `-- Per-actor connections (@sprigr/apps-actor-connections). Token VALUES are\n-- sealed in ${t.secrets} under '<actor_key>:<field>'; nothing secret is in ${t.connections}.`,
    connectionsTable(t.connections, !!opts.settings),
    `CREATE TABLE IF NOT EXISTS ${t.secrets} (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);`,
    `CREATE TABLE IF NOT EXISTS ${t.pending} (
  csrf        TEXT PRIMARY KEY,
  payload     TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);`,
    `CREATE TABLE IF NOT EXISTS ${t.completions} (
  csrf_hash     TEXT PRIMARY KEY,
  completed_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_${t.completions}_at ON ${t.completions}(completed_at);`,
    `CREATE TABLE IF NOT EXISTS ${t.refusals} (
  csrf_hash  TEXT PRIMARY KEY,
  reason     TEXT NOT NULL,
  refused_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_${t.refusals}_at ON ${t.refusals}(refused_at);`,
  ];
  if (opts.lease) {
    parts.push(`CREATE TABLE IF NOT EXISTS ${t.lease} (
  actor_key   TEXT PRIMARY KEY,
  claimed_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);`);
  }
  if (opts.admin) parts.push(connectionsTable(t.adminConnections, !!opts.settings));
  return parts.join('\n\n') + '\n';
}
