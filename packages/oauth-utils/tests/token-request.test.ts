import { afterEach, describe, expect, it, vi } from 'vitest';
import { exchangeAuthCode } from '../src/exchange';
import { refreshAndPersist } from '../src/refresh';
import { OAuthError } from '../src/errors';
import { basicClientAuth } from '../src/token-request';
import type { ProviderConfig, TokenStore } from '../src/types';

const body: ProviderConfig = { provider: 'p', tokenUrl: 'https://example.com/token', clientId: 'cid', clientSecret: 'sec' };
const basic: ProviderConfig = { ...body, clientAuth: 'basic' };

function store(initial: Record<string, string> = {}): TokenStore & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    async get(k) { return data[k] ?? null; },
    async put(k, v) { data[k] = v; },
    async delete(k) { delete data[k]; },
  };
}

function answer(json: Record<string, unknown>) {
  const spy = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(json), { status: 200 }));
  vi.stubGlobal('fetch', spy);
  return spy;
}

function sent(spy: ReturnType<typeof answer>) {
  const init = spy.mock.calls[0]![1];
  return { headers: init.headers as Record<string, string>, form: new URLSearchParams(String(init.body)) };
}

afterEach(() => vi.unstubAllGlobals());

describe('client authentication', () => {
  it('posts the client credentials in the body by default', async () => {
    const spy = answer({ access_token: 'at', refresh_token: 'rt', expires_in: 60 });
    await exchangeAuthCode(body, 'code', { redirectUri: 'https://cb' });
    const { headers, form } = sent(spy);
    expect(headers.Authorization).toBeUndefined();
    expect(form.get('client_id')).toBe('cid');
    expect(form.get('client_secret')).toBe('sec');
  });

  it('sends HTTP Basic and keeps the credentials out of the body, on exchange and refresh', async () => {
    let spy = answer({ access_token: 'at', refresh_token: 'rt', expires_in: 60 });
    await exchangeAuthCode(basic, 'code', { redirectUri: 'https://cb', extra: { code_verifier: 'v' } });
    let s = sent(spy);
    expect(s.headers.Authorization).toBe(`Basic ${btoa('cid:sec')}`);
    expect(s.form.has('client_id')).toBe(false);
    expect(s.form.has('client_secret')).toBe(false);
    expect(s.form.get('code_verifier')).toBe('v');

    spy = answer({ access_token: 'at2', expires_in: 60 });
    await refreshAndPersist(basic, store({ refresh_token: 'rt' }), '', false);
    s = sent(spy);
    expect(s.headers.Authorization).toBe(`Basic ${btoa('cid:sec')}`);
    expect(s.form.get('refresh_token')).toBe('rt');
    expect(s.form.has('client_secret')).toBe(false);
  });

  it('form-encodes each part before joining them', () => {
    expect(basicClientAuth('a b', 'x:y+z')).toBe(`Basic ${btoa('a+b:x%3Ay%2Bz')}`);
  });
});

describe('a 200 with no access token', () => {
  it('is refused on refresh as transient, and nothing is stored', async () => {
    answer({ token_type: 'bearer' });
    const s = store({ refresh_token: 'rt', access_token: 'old' });
    const err = await refreshAndPersist(body, s, '', true).catch((e) => e);
    expect(err).toBeInstanceOf(OAuthError);
    expect(err).toMatchObject({ terminal: false, reason: 'transient' });
    expect(s.data).toEqual({ refresh_token: 'rt', access_token: 'old' });
  });

  it('is refused on the code exchange', async () => {
    answer({ refresh_token: 'rt' });
    await expect(exchangeAuthCode(body, 'code', { redirectUri: 'https://cb' })).rejects.toBeInstanceOf(OAuthError);
  });
});

describe('what the exchange returns besides the tokens', () => {
  it('passes the id_token and the non-secret fields, never the tokens in fields', async () => {
    answer({ access_token: 'at', refresh_token: 'rt', id_token: 'idt', expires_in: 60, user: { username: 'pat@example.com' } });
    const res = await exchangeAuthCode(body, 'code', { redirectUri: 'https://cb' });
    expect(res.idToken).toBe('idt');
    expect(res.fields).toEqual({ expires_in: 60, user: { username: 'pat@example.com' } });
  });
});

describe('GitHub-shaped replies', () => {
  function reply(body: string, contentType: string) {
    const spy = vi.fn(async (_url: string, _init: RequestInit) => new Response(body, { status: 200, headers: { 'content-type': contentType } }));
    vi.stubGlobal('fetch', spy);
    return spy;
  }

  it('asks for JSON', async () => {
    const spy = answer({ access_token: 'at', refresh_token: 'rt', expires_in: 60 });
    await exchangeAuthCode(body, 'code', { redirectUri: 'https://cb' });
    expect(sent(spy).headers.Accept).toBe('application/json');
  });

  it('a 200 bad_refresh_token is a terminal OAuthError carrying the code, and nothing is stored', async () => {
    reply(JSON.stringify({ error: 'bad_refresh_token', error_description: 'The refresh token passed is incorrect or expired.' }), 'application/json');
    const s = store({ refresh_token: 'rt', access_token: 'old' });
    const err = await refreshAndPersist(body, s, '', true).catch((e) => e);
    expect(err).toBeInstanceOf(OAuthError);
    expect(err).toMatchObject({ terminal: true, errorCode: 'bad_refresh_token', status: 200 });
    expect(s.data).toEqual({ refresh_token: 'rt', access_token: 'old' });
  });

  it('a 200 bad_verification_code fails the exchange with its code', async () => {
    reply(JSON.stringify({ error: 'bad_verification_code' }), 'application/json');
    await expect(exchangeAuthCode(body, 'code', { redirectUri: 'https://cb' })).rejects.toMatchObject({ errorCode: 'bad_verification_code', terminal: true });
  });

  it('reads a form-encoded grant, lifetimes as numbers', async () => {
    reply('access_token=at&refresh_token=rt&expires_in=28800&token_type=bearer', 'application/x-www-form-urlencoded; charset=utf-8');
    const res = await exchangeAuthCode(body, 'code', { redirectUri: 'https://cb' });
    expect(res).toMatchObject({ accessToken: 'at', refreshToken: 'rt', expiresIn: 28800 });
  });
});

describe('a 200 with a rotated refresh token but no access token', () => {
  it('keeps the new refresh token, so the retry presents it', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: RequestInit) => {
      seen.push(new URLSearchParams(String(init.body)).get('refresh_token')!);
      return seen.length === 1
        ? new Response(JSON.stringify({ refresh_token: 'rt-new' }), { status: 200 })
        : new Response(JSON.stringify({ access_token: 'at', refresh_token: 'rt-newer', expires_in: 60 }), { status: 200 });
    }));
    const s = store({ refresh_token: 'rt-old' });
    expect(await refreshAndPersist(body, s, '', false)).toBe('at');
    expect(seen).toEqual(['rt-old', 'rt-new']);
    expect(s.data.refresh_token).toBe('rt-newer');
  });
});
