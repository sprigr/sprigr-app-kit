/**
 * D1-backed `TokenStore` for @sprigr/apps-oauth-utils.
 *
 * The structural shape (get / put / delete) matches `TokenStore` in
 * oauth-utils so this can be passed directly to `getValidAccessToken`,
 * `exchangeAuthorizationCode`, etc. We intentionally do NOT import
 * the type from oauth-utils so this package stays self-contained when
 * vendored.
 *
 * Schema this expects (mirrors the settings store):
 *   CREATE TABLE <app>_secrets (
 *     key        TEXT PRIMARY KEY,
 *     value      TEXT NOT NULL,
 *     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
 *   );
 *
 * Why D1 instead of `env.SECRETS`: the marketplace runtime doesn't
 * yet expose handler-side secret rotation. Manifest `secrets[]`
 * binds at install time and is read-only. OAuth refresh-rotation
 * needs writes from the running handler. Per-install D1 is the
 * isolated, transactional alternative. When `env.SPRIGR.secrets.set()`
 * ships, migrate to that API and keep this as the legacy adapter for
 * older apps.
 *
 * ── At-rest encryption ─────────────────────────────────────────────
 *
 * The rows this table holds are long-lived provider credentials:
 * OAuth refresh tokens, access tokens, and in a few apps the OAuth
 * client secret itself. They used to be written as plain TEXT.
 * `apps/email-imap-pop` already wraps its mailbox passwords in AES-GCM
 * under an install KEK, so the repo already treats per-install D1 as
 * insufficiently trusted for credential material; this store now uses
 * the same construction (see `token-crypto.ts`).
 *
 * `encryption` is a REQUIRED option with no default. There is no
 * silent cleartext fallback: an app either supplies a key, or states
 * in code why it is not encrypting. A missing key throws.
 *
 * Migration, and why nothing existing breaks:
 *
 *   - Encrypted values carry a `sprigr.enc.v<n>.` prefix. Anything
 *     without it is a pre-existing cleartext row.
 *   - `get` decrypts a prefixed value and returns an unprefixed one
 *     unchanged, so every currently-connected install keeps working
 *     with no backfill and no migration file.
 *   - In `encrypt` mode, `put` always writes sealed, and `get`
 *     lazily re-seals a legacy row it just read, so installs whose
 *     refresh token never rotates still migrate.
 *   - `decrypt-only` mode is the rollback-safe first release: it can
 *     read sealed values but keeps writing cleartext, so a rollback to
 *     a build that predates this file can still read every row. Flip an
 *     app to `encrypt` once the decrypt-capable build is the floor you
 *     would roll back to.
 */

import type { D1Like } from './types';
import { ANY_ENVELOPE_LIKE, decryptValue, encryptValue, isEncryptedValue } from './token-crypto';

export interface TokenStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete?(key: string): Promise<void>;
}

/** What `makeD1TokenStore` returns: a `TokenStore` plus a legacy-row sweep. */
export interface D1TokenStore extends TokenStore {
  delete(key: string): Promise<void>;
  /**
   * Seal up to `limit` (default 50) legacy cleartext rows. `get` re-seals
   * only a row it reads, so a credential that is never read would stay
   * cleartext; call this from a cron until `remaining` is false. Counts
   * only, never values. Throws unless the store is in `encrypt` mode.
   */
  sealLegacyRows(opts?: { limit?: number }): Promise<{ sealed: number; remaining: boolean }>;
}

/**
 * How this store treats value material. Explicit, and required, because
 * the failure mode of a default is silent: a store that quietly wrote
 * cleartext would look identical to one that worked.
 */
export type TokenStoreEncryption =
  /**
   * Seal every write, read both sealed and legacy-cleartext rows, and
   * re-seal a legacy row on read. The end state for every app.
   * `kek` is the install's key-encryption secret; an absent or empty
   * one throws on first use rather than degrading to cleartext.
   * `secondaryKek` is a second key to read with while the install's key is
   * being replaced; writes use `kek` alone.
   */
  | { mode: 'encrypt'; kek: string | undefined; secondaryKek?: string | undefined }
  /**
   * Read sealed rows, keep writing cleartext. The rollback-safe step
   * between "nothing understands the envelope" and `encrypt`: after
   * this ships, a build that reads sealed values is everywhere, so
   * flipping to `encrypt` can no longer be rolled back into a reader
   * that would hand ciphertext to a provider.
   */
  | { mode: 'decrypt-only'; kek: string | undefined; secondaryKek?: string | undefined }
  /**
   * No crypto. Reserved for stores that hold no credential material.
   * `reason` is mandatory and exists to make this a decision somebody
   * wrote down, never something that happened by omission.
   */
  | { mode: 'cleartext'; reason: string };

export interface MakeD1TokenStoreOpts {
  db: D1Like;
  /** Table name. Must already exist via the app's migration. */
  table: string;
  /** Required. See `TokenStoreEncryption`; there is no default. */
  encryption: TokenStoreEncryption;
}

export function makeD1TokenStore(opts: MakeD1TokenStoreOpts): D1TokenStore {
  const { db, table, encryption } = opts;
  assertIdent(table);
  assertEncryption(table, encryption);

  const kek = encryption.mode === 'cleartext' ? undefined : encryption.kek;
  const secondaryKek = encryption.mode === 'cleartext' ? undefined : encryption.secondaryKek;
  const sealsWrites = encryption.mode === 'encrypt';
  const readsSealed = encryption.mode !== 'cleartext';

  async function readRaw(key: string): Promise<string | null> {
    const row = await db
      .prepare(`SELECT value FROM ${table} WHERE key = ?`)
      .bind(key)
      .first<{ value: string }>();
    return row?.value ?? null;
  }

  async function writeRaw(key: string, value: string): Promise<void> {
    await db
      .prepare(
        `INSERT INTO ${table} (key, value, updated_at)
             VALUES (?, ?, datetime('now'))
           ON CONFLICT(key) DO UPDATE SET
             value = excluded.value,
             updated_at = datetime('now')`,
      )
      .bind(key, value)
      .run();
  }

  return {
    async get(key) {
      const stored = await readRaw(key);
      if (stored === null) return null;

      if (!isEncryptedValue(stored)) {
        // A pre-existing cleartext row. Hand it back, and in encrypt mode
        // take the opportunity to seal it so an install whose token never
        // rotates does not stay in cleartext forever.
        if (sealsWrites) await reseal(key, stored);
        return stored;
      }

      if (!readsSealed) {
        // Configured for cleartext but the row is sealed: this store was
        // pointed at data written by an encrypting build. Returning the
        // envelope verbatim would ship ciphertext to a provider as if it
        // were a token, so fail instead.
        throw new Error(
          `d1-kv: ${table}.${key} is encrypted but this store is configured ` +
            'mode "cleartext". Supply the install key-encryption key.',
        );
      }

      return decryptValue(kek, stored, `${table}.${key}`, { secondaryKek });
    },

    async put(key, value) {
      await writeRaw(key, sealsWrites ? await encryptValue(kek, value) : value);
    },

    async delete(key) {
      await db.prepare(`DELETE FROM ${table} WHERE key = ?`).bind(key).run();
    },

    async sealLegacyRows({ limit = 50 } = {}) {
      if (!sealsWrites) {
        throw new Error(`d1-kv: ${table} can seal legacy rows only in mode "encrypt", not "${encryption.mode}".`);
      }
      const n = Math.max(1, Math.floor(limit));
      // One row past the limit tells the caller whether another call is needed.
      const { results } = await db
        .prepare(`SELECT key, value FROM ${table} WHERE value NOT LIKE ? LIMIT ?`)
        .bind(ANY_ENVELOPE_LIKE, n + 1)
        .all<{ key: string; value: string }>();
      let sealed = 0;
      for (const row of results.slice(0, n)) {
        if (await sealIfUnchanged(row.key, row.value)) sealed++;
      }
      return { sealed, remaining: results.length > n };
    },
  };

  /**
   * Seal one legacy row with a compare-and-set, not an upsert: the row is
   * sealed only if it still holds the cleartext value read. A token refresh
   * can rotate the row in between; an unconditional upsert would write the
   * stale token back over the rotated one, and for a provider with
   * single-use refresh tokens that strands the install (sprigr/sprigr-apps#2613,
   * S017-06). Answers whether this write sealed the row.
   */
  async function sealIfUnchanged(key: string, plaintext: string): Promise<boolean> {
    const sealed = await encryptValue(kek, plaintext);
    const res = await db
      .prepare(
        `UPDATE ${table} SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?`,
      )
      .bind(sealed, key, plaintext)
      .run();
    // D1 reports meta.changes; a binding that does not is counted as sealed.
    const changes = (res as { meta?: { changes?: number } } | null)?.meta?.changes;
    return changes === undefined ? true : changes > 0;
  }

  /**
   * Best-effort lazy migration of one legacy row, through `sealIfUnchanged`.
   *
   * Failure here must not fail the read: the caller already has a usable
   * token, and an install that cannot write (a read-replica hiccup, a
   * transient D1 error) should still be able to call its provider. The
   * next `put` re-seals it anyway. The warning names the row, never the
   * value.
   */
  async function reseal(key: string, plaintext: string): Promise<void> {
    try {
      await sealIfUnchanged(key, plaintext);
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'unknown error';
      console.warn(`[d1-kv] could not re-encrypt ${table}.${key} in place: ${detail}`);
    }
  }
}

const IDENT_RX = /^[A-Za-z_][A-Za-z0-9_]*$/;
function assertIdent(name: string): void {
  if (!IDENT_RX.test(name)) {
    throw new Error(
      `d1-kv: table name "${name}" is not a plain SQL identifier`,
    );
  }
}

/**
 * Reject a malformed `encryption` option at construction time.
 *
 * Construction is the closest thing a Worker has to startup, and it is
 * where an operator can still act on the message. Discovering a missing
 * KEK on the first token refresh instead would surface as an opaque
 * provider auth failure hours later.
 */
function assertEncryption(table: string, encryption: TokenStoreEncryption): void {
  if (encryption.mode === 'cleartext') {
    if (typeof encryption.reason !== 'string' || encryption.reason.trim().length === 0) {
      throw new Error(
        `d1-kv: ${table} was constructed with encryption mode "cleartext" and no reason. ` +
          'State why this table holds no credential material.',
      );
    }
    return;
  }
  if (typeof encryption.kek !== 'string' || encryption.kek.trim().length === 0) {
    throw new Error(
      `d1-kv: ${table} needs a key-encryption key for mode "${encryption.mode}" and none was set ` +
        'on this install. Set the install secret this app declares for it ' +
        '(32 random bytes, base64) and reconnect. The store will not fall back to cleartext.',
    );
  }
}
