/**
 * Reading values that name their key (sprigr-app-kit#283). Writers still
 * produce v1, so the v2 values here are fixed strings plus a small sealer
 * written from the documented format, not from the code under test.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ENVELOPE_PREFIX,
  decryptValue,
  encryptValue,
  isEncryptedValue,
  makeD1TokenStore,
  type TokenStoreEncryption,
} from '../src/index';
import { __resetDerivedKeyCacheForTests } from '../src/token-crypto';
import { makeMockD1, type DbState } from './mock-d1';

const KEY_A = btoa('0123456789abcdef0123456789abcdef');
const KEY_B = btoa('fedcba9876543210fedcba9876543210');
const KEY_C = btoa('00112233445566778899aabbccddeeff');
const TOKEN = 'refresh-token-value';
const T = 'acme_secrets';

const utf8 = (s: string) => new TextEncoder().encode(s);
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const sha256 = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', b as BufferSource));

/** The v2 format from the README: header `sprigr.enc.v2.<key id>`, authenticated. */
async function sealV2(kek: string, plaintext: string): Promise<string> {
  const material = Uint8Array.from(atob(kek), (c) => c.charCodeAt(0));
  const idBytes = await sha256(new Uint8Array([...utf8('sprigr.enc.key-id:'), ...material]));
  const id = [...idBytes.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const header = `sprigr.enc.v2.${id}`;
  const key = await crypto.subtle.importKey(
    'raw', (await sha256(material)) as BufferSource, 'AES-GCM', false, ['encrypt'],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8(header) }, key, utf8(plaintext));
  return `${header}.${b64(iv)}.${b64(new Uint8Array(ct))}`;
}

function setup(initial: DbState, encryption: TokenStoreEncryption) {
  const db = makeMockD1(initial);
  const raw = async (key: string) =>
    (await db.prepare(`SELECT value FROM ${T} WHERE key = ?`).bind(key).first<{ value: string }>())?.value;
  return { raw, store: makeD1TokenStore({ db, table: T, encryption }) };
}

beforeEach(() => {
  __resetDerivedKeyCacheForTests();
});

describe('replacing an install key (#283)', () => {
  it('a token stored under key A cannot be read once only key B is bound', async () => {
    const sealed = await encryptValue(KEY_A, TOKEN);
    const { store } = setup({ [T]: { refresh_token: sealed } }, { mode: 'encrypt', kek: KEY_B });

    await expect(store.get('refresh_token')).rejects.toThrow(/could not decrypt acme_secrets\.refresh_token/);
  });

  it('reads it when key A is still supplied as the second key, and leaves the row as it was', async () => {
    const sealed = await encryptValue(KEY_A, TOKEN);
    for (const mode of ['encrypt', 'decrypt-only'] as const) {
      const { raw, store } = setup({ [T]: { refresh_token: sealed } }, { mode, kek: KEY_B, secondaryKek: KEY_A });

      expect(await store.get('refresh_token')).toBe(TOKEN);
      expect(await raw('refresh_token')).toBe(sealed);
    }
  });

  it('seals new values under the current key only', async () => {
    const { raw, store } = setup({ [T]: {} }, { mode: 'encrypt', kek: KEY_B, secondaryKek: KEY_A });

    await store.put('refresh_token', TOKEN);

    const stored = (await raw('refresh_token')) as string;
    expect(stored.startsWith(ENVELOPE_PREFIX)).toBe(true);
    expect(await decryptValue(KEY_B, stored, 'x')).toBe(TOKEN);
    await expect(decryptValue(KEY_A, stored, 'x')).rejects.toThrow(/could not decrypt/);
  });

  it('a blank second key counts as none', async () => {
    const sealed = await encryptValue(KEY_A, TOKEN);

    expect(await decryptValue(KEY_A, sealed, 'x', { secondaryKek: '' })).toBe(TOKEN);
    await expect(decryptValue(KEY_B, sealed, 'x', { secondaryKek: '  ' })).rejects.toThrow(/could not decrypt x/);
  });
});

describe('a second key that is not usable', () => {
  const BAD = 'tooshort';

  it('does not stop a value the install key opens, in either format', async () => {
    const sealed = await encryptValue(KEY_A, TOKEN);
    const { store } = setup({ [T]: { refresh_token: sealed } }, { mode: 'encrypt', kek: KEY_A, secondaryKek: BAD });

    expect(await store.get('refresh_token')).toBe(TOKEN);
    expect(await decryptValue(KEY_A, await sealV2(KEY_A, TOKEN), 'x', { secondaryKek: BAD })).toBe(TOKEN);
  });

  it('is reported when a value needs it', async () => {
    for (const sealed of [await encryptValue(KEY_B, TOKEN), await sealV2(KEY_B, TOKEN)]) {
      await expect(decryptValue(KEY_A, sealed, 'x', { secondaryKek: BAD })).rejects.toThrow(/decoded to 8 bytes/);
    }
  });

  it('an unusable install key is still refused, whatever the second key opens', async () => {
    const sealed = await encryptValue(KEY_A, TOKEN);

    await expect(decryptValue(BAD, sealed, 'x', { secondaryKek: KEY_A })).rejects.toThrow(/decoded to 8 bytes/);
  });
});

describe('values that name their key (v2)', () => {
  it('reads a fixed v2 value, so the format cannot drift', async () => {
    expect(await decryptValue(KEY_A, FIXED_V2, 'users.refresh_token')).toBe(TOKEN);
  });

  it('opens with whichever supplied key it names', async () => {
    const sealed = await sealV2(KEY_A, TOKEN);

    expect(isEncryptedValue(sealed)).toBe(true);
    expect(await decryptValue(KEY_A, sealed, 'x')).toBe(TOKEN);
    expect(await decryptValue(KEY_B, sealed, 'x', { secondaryKek: KEY_A })).toBe(TOKEN);
  });

  it('says the key is not held, naming the label and not the value', async () => {
    const sealed = await sealV2(KEY_A, TOKEN);

    const err = (await decryptValue(KEY_B, sealed, 'users.refresh_token', { secondaryKek: KEY_C }).catch(
      (e: Error) => e,
    )) as Error;

    expect(err.message).toMatch(/users\.refresh_token .*key this install does not hold/);
    expect(err.message).not.toContain(sealed);
  });

  it('throws on a changed key id, a changed body and a malformed value', async () => {
    const sealed = await sealV2(KEY_A, TOKEN);
    const [, , , , iv, ct] = sealed.split('.');
    const otherId = (await sealV2(KEY_B, TOKEN)).split('.')[3];

    // The id is authenticated: relabelling a value for another held key fails.
    await expect(
      decryptValue(KEY_A, `sprigr.enc.v2.${otherId}.${iv}.${ct}`, 'x', { secondaryKek: KEY_B }),
    ).rejects.toThrow(/could not decrypt x/);
    await expect(decryptValue(KEY_A, `${sealed.slice(0, -4)}AAAA`, 'x')).rejects.toThrow(/could not decrypt x/);
    for (const bad of ['sprigr.enc.v2.', 'sprigr.enc.v2.abc', `sprigr.enc.v2.${iv}.${ct}`, `${sealed}.more`]) {
      await expect(decryptValue(KEY_A, bad, 'x')).rejects.toThrow('d1-kv: x carries a malformed encryption envelope.');
    }
  });

  it('refuses a later version instead of handing it back as a token', async () => {
    const later = 'sprigr.enc.v3.something';

    expect(isEncryptedValue(later)).toBe(true);
    await expect(decryptValue(KEY_A, later, 'x')).rejects.toThrow(/x .*newer format/);
  });

  it('the store reads a v2 row and never seals it a second time', async () => {
    const sealed = await sealV2(KEY_A, TOKEN);
    const { raw, store } = setup({ [T]: { refresh_token: sealed } }, { mode: 'encrypt', kek: KEY_A });

    expect(await store.get('refresh_token')).toBe(TOKEN);
    expect(await store.sealLegacyRows()).toEqual({ sealed: 0, remaining: false });
    expect(await raw('refresh_token')).toBe(sealed);
  });

  it('a cleartext-mode store refuses a v2 row', async () => {
    const sealed = await sealV2(KEY_A, TOKEN);
    const { store } = setup({ [T]: { refresh_token: sealed } }, { mode: 'cleartext', reason: 'unit test' });

    await expect(store.get('refresh_token')).rejects.toThrow(/is encrypted but this store/);
  });
});

it('writers still produce v1', async () => {
  expect((await encryptValue(KEY_A, TOKEN)).startsWith('sprigr.enc.v1.')).toBe(true);
});

/** TOKEN under KEY_A. */
const FIXED_V2 =
  'sprigr.enc.v2.102eba9f0b4e23a3.Sgc6YA5fuukuI9WA.k0NRQJsDVbEHCulV+6EQme0ZgiqGnJe0UuXMKkkX9VdfQo8=';
