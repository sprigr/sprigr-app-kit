/**
 * AES-GCM envelope for values held in a per-install D1 secrets table.
 *
 * This is the same construction `apps/email-imap-pop/src/lib/crypto.ts`
 * already uses for mailbox passwords and OAuth material, lifted so the
 * shared token store can use it too. Nothing novel is invented here: the
 * key derivation, the 96-bit per-record IV, and the base64 encoding are
 * deliberately identical to that precedent.
 *
 * Key derivation: SHA-256 of the install's KEK, giving a 256-bit AES-GCM
 * key. The KEK input may be a base64 random blob (what the platform mints
 * for an `auto_generate` secret) or a passphrase; both collapse to the
 * same shape after SHA-256.
 *
 * Envelopes:
 *   v1 (written): `sprigr.enc.v1.<base64 iv>.<base64 ciphertext+tag>`
 *   v2 (read only for now): `sprigr.enc.v2.<key id>.<base64 iv>.<base64 ciphertext+tag>`
 * The prefix is what lets a reader tell an encrypted value from a
 * pre-existing cleartext one without a schema change or a backfill, which
 * is the whole migration story (see token-store.ts). v2 names the key it was
 * sealed with (#283); its header is the AES-GCM additional data, so the id
 * cannot be changed without failing the open. Nothing writes v2 until every
 * reader understands it.
 *
 * WebCrypto only. This runs on Cloudflare Workers, so there is no
 * `node:crypto` available and none is imported.
 *
 * Nothing in this module logs. A decrypt failure throws a message that
 * names the field, never the ciphertext, never the key.
 */

const AES_KEY_BITS = 256;
const IV_BYTES = 12;
const KEK_MIN_BYTES = 16;

/** The envelope `encryptValue` writes. To test a stored value, use `isEncryptedValue`. */
export const ENVELOPE_PREFIX = 'sprigr.enc.v1.';

const V2_PREFIX = 'sprigr.enc.v2.';
const V2_BODY_RX = /^([0-9a-f]{16})\.([^.]+)\.([^.]+)$/;

/**
 * SQL LIKE pattern for a value sealed in any version, so a sweep for
 * cleartext rows cannot pick up a sealed one and seal it twice.
 */
export const ANY_ENVELOPE_LIKE = 'sprigr.enc.v%';
const ANY_ENVELOPE_RX = /^sprigr\.enc\.v\d+\./;

/** Hashed in front of the key for its id, so the id is never the AES key itself. */
const KEY_ID_DOMAIN = 'sprigr.enc.key-id:';
const KEY_ID_BYTES = 8;

interface DerivedKey {
  aes: CryptoKey;
  id: string;
}

/**
 * Per-isolate derived-key cache, keyed by the raw KEK string.
 *
 * A Worker isolate handles many requests, and SHA-256 + importKey on every
 * token read is pure overhead. The cache holds a non-extractable CryptoKey,
 * so the derived key cannot be read back out of it.
 */
const derivedKeys = new Map<string, Promise<DerivedKey>>();

/**
 * True when `value` carries our envelope, in any version, and must be
 * decrypted before use. A version this package cannot read still answers
 * true: `decryptValue` then throws, where false would pass it on as a token.
 */
export function isEncryptedValue(value: string): boolean {
  return ANY_ENVELOPE_RX.test(value);
}

/**
 * Derive the AES-GCM key for a KEK, and the id that names it.
 *
 * Throws when the KEK is absent or too short. Callers surface that as a
 * startup-shaped failure: an install with no KEK must fail loudly rather
 * than quietly writing cleartext.
 */
async function deriveKey(kek: string | undefined | null): Promise<DerivedKey> {
  if (typeof kek !== 'string' || kek.trim().length === 0) {
    throw new Error(
      'd1-kv: no key-encryption key was supplied for the token store. ' +
        'Set the install secret this app declares for it (32 random bytes, base64) ' +
        'and redeploy. The store refuses to write credentials in cleartext.',
    );
  }
  const cached = derivedKeys.get(kek);
  if (cached) return cached;

  const promise = (async () => {
    const material = decodeKekMaterial(kek);
    if (material.byteLength < KEK_MIN_BYTES) {
      throw new Error(
        `d1-kv: the key-encryption key decoded to ${material.byteLength} bytes; ` +
          `at least ${KEK_MIN_BYTES} are required. Generate one with: openssl rand -base64 32`,
      );
    }
    const digest = await crypto.subtle.digest('SHA-256', material as unknown as BufferSource);
    const aes = await crypto.subtle.importKey(
      'raw',
      digest,
      { name: 'AES-GCM', length: AES_KEY_BITS },
      /* extractable */ false,
      ['encrypt', 'decrypt'],
    );
    return { aes, id: await keyIdOf(material) };
  })();

  // Cache the promise, not the resolved key, so concurrent reads share one
  // derivation. Drop it on failure so a later call with a fixed KEK retries.
  derivedKeys.set(kek, promise);
  promise.catch(() => derivedKeys.delete(kek));
  return promise;
}

async function keyIdOf(material: Uint8Array): Promise<string> {
  const domain = new TextEncoder().encode(KEY_ID_DOMAIN);
  const input = new Uint8Array(domain.byteLength + material.byteLength);
  input.set(domain);
  input.set(material, domain.byteLength);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input as unknown as BufferSource));
  return Array.from(digest.subarray(0, KEY_ID_BYTES), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Encrypt `plaintext` into the v1 envelope. Takes one key: writes never use a second one. */
export async function encryptValue(kek: string | undefined | null, plaintext: string): Promise<string> {
  const { aes: key } = await deriveKey(kek);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const bytes = new TextEncoder().encode(plaintext);
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as unknown as BufferSource },
    key,
    bytes as unknown as BufferSource,
  );
  return `${ENVELOPE_PREFIX}${toB64(iv)}.${toB64(new Uint8Array(sealed))}`;
}

/**
 * Decrypt a value carrying the envelope, v1 or v2.
 *
 * A v2 value opens with the key it names. A v1 value names none, so it is
 * tried with `kek` and then with `secondaryKek`.
 *
 * `label` is used only to make the error message locatable (table.key). It
 * must never be the value itself: a thrown message can end up in an audit
 * row or a provider error body, and this repo has already been bitten by
 * raw material reaching durable columns that way.
 */
export async function decryptValue(
  kek: string | undefined | null,
  stored: string,
  label: string,
  opts: DecryptOptions = {},
): Promise<string> {
  if (!isEncryptedValue(stored)) return stored;
  const { keyId, iv, ct, header } = parseEnvelope(stored, label);
  const params = {
    name: 'AES-GCM',
    iv: iv as unknown as BufferSource,
    ...(header === null ? {} : { additionalData: new TextEncoder().encode(header) as unknown as BufferSource }),
  };
  let held = false;
  // The second key is derived only when `kek` did not open the value, so a
  // malformed one cannot stop the reads that do not need it.
  for (const candidate of hasKey(opts.secondaryKek) ? [kek, opts.secondaryKek] : [kek]) {
    const key = await deriveKey(candidate);
    if (keyId !== null && key.id !== keyId) continue;
    held = true;
    try {
      const plain = await crypto.subtle.decrypt(params, key.aes, ct as unknown as BufferSource);
      return new TextDecoder().decode(plain);
    } catch {
      // Wrong key or an altered value: try the next key, then throw below.
    }
  }
  if (!held) {
    throw new Error(
      `d1-kv: ${label} is sealed with a key this install does not hold. ` +
        'Reconnect the integration to mint fresh credentials.',
    );
  }
  // Deliberately no ciphertext and no key material in the message.
  throw new Error(
    `d1-kv: could not decrypt ${label}. The value is AES-GCM sealed but the ` +
      'install key does not match it, or the row was modified. ' +
      'Reconnect the integration to mint fresh credentials.',
  );
}

export interface DecryptOptions {
  /**
   * A second key to read with while the install's key is being replaced: the
   * next key before the switch, the previous one after it. Never used to
   * write. Absent or blank means there is none.
   */
  secondaryKek?: string | undefined | null;
}

function hasKey(kek: string | undefined | null): kek is string {
  return typeof kek === 'string' && kek.trim().length > 0;
}

interface ParsedEnvelope {
  /** Null for v1, which names no key and authenticates no header. */
  keyId: string | null;
  header: string | null;
  iv: Uint8Array;
  ct: Uint8Array;
}

function parseEnvelope(stored: string, label: string): ParsedEnvelope {
  const malformed = () => new Error(`d1-kv: ${label} carries a malformed encryption envelope.`);
  const decode = (iv: string, ct: string) => {
    try {
      return { iv: fromB64(iv), ct: fromB64(ct) };
    } catch {
      throw malformed();
    }
  };
  if (stored.startsWith(ENVELOPE_PREFIX)) {
    const body = stored.slice(ENVELOPE_PREFIX.length);
    const dot = body.indexOf('.');
    if (dot <= 0 || dot === body.length - 1) throw malformed();
    return { keyId: null, header: null, ...decode(body.slice(0, dot), body.slice(dot + 1)) };
  }
  if (stored.startsWith(V2_PREFIX)) {
    const parts = V2_BODY_RX.exec(stored.slice(V2_PREFIX.length));
    if (!parts) throw malformed();
    const [, keyId, iv, ct] = parts as unknown as [string, string, string, string];
    return { keyId, header: `${V2_PREFIX}${keyId}`, ...decode(iv, ct) };
  }
  throw new Error(
    `d1-kv: ${label} is sealed in a newer format than this version of @sprigr/apps-d1-kv reads. ` +
      'Update the package.',
  );
}

/**
 * Accept either a base64 blob (the recommended, and what `auto_generate`
 * mints) or a raw passphrase. Matches email-imap-pop's `decodeKek`.
 */
function decodeKekMaterial(raw: string): Uint8Array {
  const trimmed = raw.trim();
  try {
    const bin = atob(trimmed);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    if (out.byteLength >= KEK_MIN_BYTES) return out;
  } catch {
    /* not base64; fall through to the UTF-8 reading */
  }
  return new TextEncoder().encode(trimmed);
}

function toB64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i] as number);
  return btoa(s);
}

function fromB64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Test-only: drop the per-isolate derived-key cache. */
export function __resetDerivedKeyCacheForTests(): void {
  derivedKeys.clear();
}
