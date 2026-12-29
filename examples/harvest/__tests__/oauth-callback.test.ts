/**
 * The OAuth callback requires the state that /oauth/start minted, as the
 * scaffolder template does. A missing, unknown or already used state is
 * refused before Harvest is called and before anything is stored.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeState, type D1Like } from '@sprigr/apps-app-sdk';
import callbackHandlers from '../src/handlers/oauth-callback';
import { ACCOUNTS_URL, ACCOUNT_ID_SETTING, ACCOUNT_NAME_SETTING } from '../src/lib/harvest';
import { TOKEN_URL } from '../src/lib/oauth';
import { getSetting, setSetting, tokens } from '../src/lib/store';
import type { HarvestEnv } from '../src/lib/env';

const callback = callbackHandlers.harvest_oauth_callback;

const CSRF = 'csrf-minted-by-oauth-start';
const REDIRECT_URI = 'https://oauth-bouncer.sprigr.com/harvest/oauth/callback';

/** In-memory D1 covering the settings and token stores' SQL, one Map per table. */
function fakeDb() {
  const tables: Record<string, Map<string, string>> = {
    harvest_settings: new Map(),
    harvest_secrets: new Map(),
  };
  const db = {
    prepare(sql: string) {
      const rows = tables[/harvest_\w+/.exec(sql)?.[0] ?? '']!;
      return {
        bind: (...args: unknown[]) => ({
          first: async () => {
            const value = rows.get(String(args[0]));
            return value === undefined ? null : { value };
          },
          all: async () => ({ results: [...rows].map(([key, value]) => ({ key, value })) }),
          run: async () => {
            if (/^\s*DELETE/i.test(sql)) rows.delete(String(args[0]));
            else rows.set(String(args[0]), String(args[1]));
            return { success: true };
          },
        }),
      };
    },
  };
  return { db: db as unknown as D1Like, tables };
}

/** Harvest's token and accounts endpoints. */
const harvest = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
  const body =
    String(input) === TOKEN_URL
      ? { access_token: 'access-new', refresh_token: 'refresh-new', expires_in: 3600 }
      : { accounts: [{ id: 42, name: 'Acme Co', product: 'harvest' }] };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
});

let env: HarvestEnv;
let tables: Record<string, Map<string, string>>;

beforeEach(async () => {
  const fake = fakeDb();
  tables = fake.tables;
  env = {
    DB: fake.db,
    HARVEST_CLIENT_ID: 'client-id',
    HARVEST_CLIENT_SECRET: 'client-secret',
    HARVEST_TOKEN_KEK: Buffer.alloc(32, 7).toString('base64'),
  };
  // As /oauth/start leaves it.
  await setSetting(env.DB, 'oauth_csrf', CSRF);
  harvest.mockClear();
  vi.stubGlobal('fetch', harvest);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const stateWith = (csrf: string) => encodeState({ installId: 'inst_test', csrf, iat: Date.now() });

const call = (state: string | undefined) =>
  callback({ code: 'code-1', redirectUri: REDIRECT_URI, state: state as string }, env);

/** Harvest was not called, no token or account was stored, the pending csrf is kept. */
function expectNothingHappened() {
  expect(harvest).not.toHaveBeenCalled();
  expect([...tables.harvest_secrets!.keys()]).toEqual([]);
  expect([...tables.harvest_settings!]).toEqual([['oauth_csrf', CSRF]]);
}

describe('harvest_oauth_callback', () => {
  it.each([
    ['no state', undefined],
    ['an empty state', ''],
  ])('refuses %s', async (_label, state) => {
    const res = await call(state);
    expect(res).toEqual({ ok: false, reason: 'missing state', error: 'expired_or_unknown_csrf' });
    expectNothingHappened();
  });

  it('refuses a csrf that does not match', async () => {
    const res = await call(stateWith('another-csrf'));
    expect(res).toEqual({ ok: false, reason: 'csrf mismatch', error: 'expired_or_unknown_csrf' });
    expectNothingHappened();
  });

  it('refuses a state when no connect is pending', async () => {
    tables.harvest_settings!.clear();
    const res = await call(stateWith(CSRF));
    expect(res).toEqual({ ok: false, reason: 'csrf mismatch', error: 'expired_or_unknown_csrf' });
    expect(harvest).not.toHaveBeenCalled();
    expect(tables.harvest_secrets!.size).toBe(0);
  });

  it('connects with the state /oauth/start minted, once', async () => {
    expect(await call(stateWith(CSRF))).toEqual({ ok: true, account: 'Acme Co' });
    expect(harvest.mock.calls.map(([url]) => String(url))).toEqual([TOKEN_URL, ACCOUNTS_URL]);
    expect(await tokens(env).get('access_token')).toBe('access-new');
    expect(await getSetting(env.DB, ACCOUNT_ID_SETTING)).toBe('42');
    expect(await getSetting(env.DB, ACCOUNT_NAME_SETTING)).toBe('Acme Co');
    expect(await getSetting(env.DB, 'oauth_csrf')).toBeNull();

    harvest.mockClear();
    expect(await call(stateWith(CSRF))).toMatchObject({ ok: false, reason: 'csrf mismatch' });
    expect(harvest).not.toHaveBeenCalled();
  });
});
