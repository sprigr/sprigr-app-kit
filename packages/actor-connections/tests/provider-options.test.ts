import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeState, isNotConnectedError } from '@sprigr/apps-app-sdk';
import type { RevokeContext } from '../src';
import { call, fakeAcme, makeConnections, makeEnv, type TestEnv } from './fixture';

const ALICE = { platformUserId: 'usr_alice' };
const SHARED = { agentId: 'agt_ops' };

afterEach(() => {
  vi.unstubAllGlobals();
});

async function connectAs(c: ReturnType<typeof makeConnections>, env: TestEnv, actor: Record<string, unknown>, code: string, args: Record<string, unknown> = {}) {
  const res = await c.run.connect(call(actor, args), env);
  if (!res.ok) throw new Error(`connect refused: ${res.error}`);
  const state = new URL(res.result.authorize_url).searchParams.get('state')!;
  return { connect: res.result, state, callback: await c.run.oauthCallback({ code, state }, env) };
}

async function expireAlice(c: ReturnType<typeof makeConnections>, env: TestEnv) {
  await c.personal.tokenStore(env).put('u:usr_alice:expires_at', String(Date.now() + 60_000));
}

describe('revoke by refresh token', () => {
  it('disconnect revokes with the stored refresh token and refreshes nothing first', async () => {
    const acme = fakeAcme();
    const seen: Array<{ token: string; ctx: RevokeContext<TestEnv> }> = [];
    const c = makeConnections({}, { revokeWith: 'refresh_token', revoke: async (token, ctx) => (seen.push({ token, ctx }), 'revoked') });
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await expireAlice(c, env);
    const before = acme.tokenCalls().length;
    const r = await c.run.disconnect(env, ALICE);
    expect(r).toMatchObject({ was_connected: true, revoke_outcome: 'revoked' });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.token).toBe('rt-1');
    expect(seen[0]!.ctx).toMatchObject({ actorKey: 'u:usr_alice', refreshToken: 'rt-1' });
    expect(acme.tokenCalls().length).toBe(before);
  });

  it('the access-token revoke also gets the refresh token and the actor key', async () => {
    fakeAcme();
    const seen: Array<{ token: string; ctx: RevokeContext<TestEnv> }> = [];
    const c = makeConnections({}, { revoke: async (token, ctx) => (seen.push({ token, ctx }), 'revoked') });
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await c.run.disconnect(env, ALICE);
    expect(seen[0]).toMatchObject({ token: 'at-1', ctx: { actorKey: 'u:usr_alice', refreshToken: 'rt-1' } });
  });

  it('a refused agent bind revokes the new grant by its refresh token', async () => {
    fakeAcme();
    const seen: string[] = [];
    const c = makeConnections({}, { revokeWith: 'refresh_token', revoke: async (token) => (seen.push(token), 'revoked') });
    const env = makeEnv({ SPRIGR: { connect: { checkAgentBind: async () => ({ allowed: false, reason: 'no' }) } } });
    const { callback } = await connectAs(c, env, SHARED, 'code-shared');
    expect(callback.ok).toBe(false);
    expect(seen).toEqual(['rt-1']);
  });
});

describe('classifyRefreshError', () => {
  it('lets a provider read 403 unauthorized_client as the person\'s lost grant', async () => {
    const acme = fakeAcme();
    const c = makeConnections({}, { classifyRefreshError: (e) => (e.status === 403 && e.errorCode === 'unauthorized_client' ? 'lost' : undefined) });
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await expireAlice(c, env);
    acme.state.refreshStatus = 403;
    acme.state.refreshError = 'unauthorized_client';
    const err = await c.getAccessToken(env, ALICE).catch((e: unknown) => e);
    expect(isNotConnectedError(err)).toBe(true);
    expect((err as Error).name).not.toBe('AppCredentialsError');
  });

  it('without it, the same answer is the app\'s credentials', async () => {
    const acme = fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await expireAlice(c, env);
    acme.state.refreshStatus = 403;
    acme.state.refreshError = 'unauthorized_client';
    expect(((await c.getAccessToken(env, ALICE).catch((e: unknown) => e)) as Error).name).toBe('AppCredentialsError');
  });

  it('can keep a terminal reading transient', async () => {
    const acme = fakeAcme();
    const c = makeConnections({}, { classifyRefreshError: () => 'transient' });
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await expireAlice(c, env);
    acme.state.refreshStatus = 400;
    acme.state.refreshError = 'invalid_grant';
    const err = await c.getAccessToken(env, ALICE).catch((e: unknown) => e);
    expect(isNotConnectedError(err)).toBe(false);
    expect((err as Error).name).toBe('OAuthError');
  });
});

describe('return_to', () => {
  it('rides the pending row and the state, and the callback answers it', async () => {
    fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    const { state, callback } = await connectAs(c, env, ALICE, 'code-alice', { return_to: 'https://app.example/settings' });
    expect(decodeState(state)).toMatchObject({ csrf: expect.any(String), returnTo: 'https://app.example/settings' });
    expect(callback).toMatchObject({ ok: true, returnTo: 'https://app.example/settings' });
  });

  it('is absent when not asked for', async () => {
    fakeAcme();
    const { state, callback } = await connectAs(makeConnections(), makeEnv(), ALICE, 'code-alice');
    expect(decodeState(state).returnTo).toBeUndefined();
    expect(callback).not.toHaveProperty('returnTo');
  });

  it('the admin connect takes it, and the connect args', async () => {
    fakeAcme();
    const c = makeConnections({}, { settings: { fromConnectArgs: (a): Record<string, string> => (typeof a.company === 'string' ? { company: a.company } : {}) } });
    const env = makeEnv();
    const link = await c.run.connectAdmin(env, ALICE, { company: 'c-9', return_to: '/admin' });
    const state = new URL(link.authorize_url).searchParams.get('state')!;
    expect(decodeState(state).returnTo).toBe('/admin');
    expect(await c.run.oauthCallback({ code: 'code-alice', state }, env)).toMatchObject({ ok: true, admin: true, returnTo: '/admin' });
    expect(JSON.parse((await c.adminRows(env).get('u:usr_alice'))!.settings as string)).toEqual({ company: 'c-9' });
  });
});

describe('the token endpoint', () => {
  it('authenticates with HTTP Basic when the provider asks for it', async () => {
    const acme = fakeAcme();
    const c = makeConnections({}, { tokenAuth: 'basic' });
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await expireAlice(c, env);
    await c.getAccessToken(env, ALICE);
    const calls = acme.tokenCalls();
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.auth).toBe(`Basic ${btoa('client-1:secret-1')}`);
      expect(call.body!.has('client_secret')).toBe(false);
    }
  });

  it('gets the client credentials for the connection\'s settings', async () => {
    const acme = fakeAcme();
    const clientId = vi.fn((_e: TestEnv, s: Record<string, string>) => (s.env === 'sandbox' ? 'sandbox-id' : 'prod-id'));
    const c = makeConnections({}, { clientId, settings: { fromConnectArgs: (a): Record<string, string> => (a.sandbox ? { env: 'sandbox' } : {}) } });
    const env = makeEnv();
    const { connect } = await connectAs(c, env, ALICE, 'code-alice', { sandbox: true });
    expect(new URL(connect.authorize_url).searchParams.get('client_id')).toBe('sandbox-id');
    expect(acme.tokenCalls()[0]!.body!.get('client_id')).toBe('sandbox-id');
  });

  it('sends no scope parameter for a provider with no scopes', async () => {
    const res = await makeConnections({}, { scopes: [] }).run.connect(call(ALICE), makeEnv());
    expect(res.ok && new URL(res.result.authorize_url).searchParams.has('scope')).toBe(false);
  });
});

describe('readAccount', () => {
  it('gets the grant on a connect, tokens out of its fields', async () => {
    fakeAcme();
    const grants: unknown[] = [];
    const c = makeConnections({}, {
      readAccount: async (_t, ctx) => {
        grants.push(ctx.grant);
        return { id: 'x', email: 'alice@example.com', label: 'Alice' };
      },
    });
    await connectAs(c, makeEnv(), ALICE, 'code-alice');
    expect(grants[0]).toMatchObject({ accessToken: 'at-1', fields: { expires_in: 3600, scope: 'read write' } });
    expect((grants[0] as { fields: object }).fields).not.toHaveProperty('refresh_token');
  });
});

describe('getAccessToken', () => {
  it('keeps the refresh alive under waitUntil and returns the expiry', async () => {
    fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await expireAlice(c, env);
    const waitUntil = vi.fn();
    const t = await c.getAccessToken(env, ALICE, { ctx: { waitUntil } });
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(t.accessToken).toBe('at-2');
    expect(typeof t.expiresAt === 'number' && t.expiresAt > Date.now() + 3_000_000).toBe(true);
    const cached = await c.getAccessToken(env, ALICE, { ctx: { waitUntil } });
    expect(cached.expiresAt).toBe(t.expiresAt);
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it('background work still uses an admin connection whose last refresh failed', async () => {
    const acme = fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    const link = await c.run.connectAdmin(env, ALICE);
    await c.run.oauthCallback({ code: 'code-alice', state: new URL(link.authorize_url).searchParams.get('state')! }, env);
    await c.admin!.tokenStore(env).put('u:usr_alice:admin:expires_at', String(Date.now() + 60_000));
    acme.state.refreshStatus = 503;
    await expect(c.getBackgroundAccessToken(env)).rejects.toThrow();
    expect((await c.adminRows(env).get('u:usr_alice'))!.last_refresh_error).toBeTruthy();
    acme.state.refreshStatus = 200;
    expect((await c.getBackgroundAccessToken(env)).actorKey).toBe('u:usr_alice');
  });
});
