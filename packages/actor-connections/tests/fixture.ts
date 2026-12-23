import { vi } from 'vitest';
import { createActorConnections, migrationSql, type ActorConnectionsConfig } from '../src';
import { makeSqliteD1, type SqliteD1 } from './sqlite-d1';

export const KEK = Buffer.alloc(32, 7).toString('base64');

export interface TestEnv {
  DB: SqliteD1;
  INSTALL_ID: string;
  SPRIGR_PLATFORM_BASE: string;
  ACME_CLIENT_ID?: string;
  ACME_CLIENT_SECRET?: string;
  ACME_TOKEN_KEK?: string;
  SPRIGR?: { connect?: Record<string, unknown> };
}

export function makeEnv(over: Partial<TestEnv> = {}): TestEnv {
  return {
    DB: makeSqliteD1(migrationSql('acme', { settings: true, lease: true, admin: true })),
    INSTALL_ID: 'inst_test',
    SPRIGR_PLATFORM_BASE: 'https://staging-webhooks.sprigr.com',
    ACME_CLIENT_ID: 'client-1',
    ACME_CLIENT_SECRET: 'secret-1',
    ACME_TOKEN_KEK: KEK,
    ...over,
  };
}

export function makeConnections(over: Partial<ActorConnectionsConfig<TestEnv>> = {}, provider: Partial<ActorConnectionsConfig<TestEnv>['provider']> = {}) {
  return createActorConnections<TestEnv>({
    provider: {
      id: 'acme',
      name: 'Acme',
      authorizeUrl: 'https://acme.example/oauth/authorize',
      tokenUrl: 'https://acme.example/oauth/token',
      scopes: ['read', 'write'],
      clientId: (e) => e.ACME_CLIENT_ID,
      clientSecret: (e) => e.ACME_CLIENT_SECRET,
      readAccount: async (token, ctx) => {
        const res = await ctx.fetch('https://acme.example/me', { headers: { Authorization: `Bearer ${token}` } });
        const me = (await res.json()) as { id: string; email: string; name: string };
        return { id: me.id, email: me.email, label: me.name };
      },
      revoke: async (token, ctx) => {
        const res = await ctx.fetch('https://acme.example/oauth/revoke', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
        return res.ok ? 'revoked' : 'failed';
      },
      settings: { fromCallbackArgs: (a): Record<string, string> => (typeof a.realmId === 'string' ? { realm: a.realmId } : {}) },
      ...provider,
    },
    kek: (e) => e.ACME_TOKEN_KEK,
    admin: { scopes: ['admin'] },
    ...over,
  });
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/**
 * A fake Acme: each code and refresh token maps to an account. Refresh
 * rotates the refresh token. Records every token-endpoint call.
 */
export function fakeAcme() {
  const calls: Array<{ url: string; body: URLSearchParams | null; auth: string | null }> = [];
  const accounts: Record<string, { id: string; email: string; name: string }> = {
    'code-alice': { id: 'acct-alice', email: 'alice@example.com', name: 'Alice' },
    'code-bob': { id: 'acct-bob', email: 'bob@example.com', name: 'Bob' },
    'code-shared': { id: 'acct-shared', email: 'ops@example.com', name: 'Ops' },
  };
  const tokenOwner = new Map<string, string>();
  let n = 0;
  const state = { refreshStatus: 200 as number, refreshError: '' as string, revokeStatus: 200 };
  const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = init?.body instanceof URLSearchParams ? init.body : typeof init?.body === 'string' ? new URLSearchParams(init.body) : null;
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
    calls.push({ url, body, auth });
    if (url.endsWith('/oauth/token')) {
      const grant = body?.get('grant_type');
      if (grant === 'authorization_code') {
        const code = body!.get('code')!;
        const acct = accounts[code];
        if (!acct) return json({ error: 'invalid_grant' }, 400);
        n += 1;
        tokenOwner.set(`at-${n}`, code);
        tokenOwner.set(`rt-${n}`, code);
        return json({ access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: 3600, scope: 'read write' });
      }
      if (state.refreshStatus !== 200) return json({ error: state.refreshError || 'invalid_grant', error_description: 'refresh token is invalid or revoked' }, state.refreshStatus);
      const rt = body!.get('refresh_token')!;
      const owner = tokenOwner.get(rt);
      if (!owner) return json({ error: 'invalid_grant', error_description: 'refresh token is invalid or revoked' }, 400);
      tokenOwner.delete(rt);
      n += 1;
      tokenOwner.set(`at-${n}`, owner);
      tokenOwner.set(`rt-${n}`, owner);
      return json({ access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: 3600 });
    }
    if (url.endsWith('/me')) {
      const token = (auth ?? '').replace('Bearer ', '');
      const owner = tokenOwner.get(token);
      return owner ? json(accounts[owner]) : json({ error: 'invalid' }, 401);
    }
    if (url.endsWith('/oauth/revoke')) return new Response(null, { status: state.revokeStatus });
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', impl);
  return { calls, state, impl, tokenCalls: () => calls.filter((c) => c.url.endsWith('/oauth/token')) };
}

export function call(actor: Record<string, unknown>, args: Record<string, unknown> = {}) {
  return { ...args, actor };
}
