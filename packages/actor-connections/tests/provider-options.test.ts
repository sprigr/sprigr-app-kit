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

describe('single-use refresh guards (simPRO, sprigr-apps#4765)', () => {
  it('does not start a refresh with too little budget left: serves a usable token, else defers', async () => {
    const acme = fakeAcme();
    const c = makeConnections({}, { minRefreshBudgetMs: 5_000 });
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await expireAlice(c, env);
    const before = acme.tokenCalls().length;
    const t = await c.getAccessToken(env, ALICE, { deadline: { at: Date.now() + 2_000 } });
    expect(t.accessToken).toBe('at-1');
    await c.personal.tokenStore(env).put('u:usr_alice:expires_at', String(Date.now() - 1_000));
    const err = await c.getAccessToken(env, ALICE, { deadline: { at: Date.now() + 2_000 } }).catch((e: unknown) => e);
    expect((err as Error).name).toBe('RefreshDeferredError');
    expect(acme.tokenCalls().length).toBe(before);
    expect((await c.getAccessToken(env, ALICE, { deadline: { at: Date.now() + 30_000 } })).accessToken).toBe('at-2');
  });

  it('after a redemption that got no answer, leaves the refresh token alone for the cooldown', async () => {
    const acme = fakeAcme();
    const c = makeConnections({}, { unansweredRefreshCooldownMs: 300_000 });
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await c.personal.tokenStore(env).put('u:usr_alice:expires_at', String(Date.now() - 1_000));
    const real = acme.impl.getMockImplementation()!;
    acme.impl.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/oauth/token')) throw new TypeError('network connection lost');
      return real(input, init);
    });
    await expect(c.getAccessToken(env, ALICE)).rejects.toThrow(/network connection lost/);
    acme.impl.mockImplementation(real);
    const before = acme.tokenCalls().length;
    const err = await c.getAccessToken(env, ALICE).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'RefreshDeferredError', why: 'cooldown' });
    expect(acme.tokenCalls().length).toBe(before);
    expect(isNotConnectedError(err)).toBe(false);
    await c.personal.tokenStore(env).put('u:usr_alice:refresh_unanswered_at', String(Date.now() - 400_000));
    expect((await c.getAccessToken(env, ALICE)).accessToken).toBe('at-2');
    expect(await c.personal.tokenStore(env).get('u:usr_alice:refresh_unanswered_at')).toBeNull();
  });

  it('a refusal for a token a sibling already rotated does not end the connection', async () => {
    const acme = fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await expireAlice(c, env);
    const real = acme.impl.getMockImplementation()!;
    acme.impl.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/oauth/token')) {
        await c.personal.tokenStore(env).put('u:usr_alice:refresh_token', 'rt-rotated-by-sibling');
        return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'token revoked' }), { status: 400 });
      }
      return real(input, init);
    });
    const err = await c.getAccessToken(env, ALICE).catch((e: unknown) => e);
    expect((err as Error).name).toBe('RefreshDeferredError');
    expect(isNotConnectedError(err)).toBe(false);
    expect((await c.rows(env).get('u:usr_alice'))!.last_refresh_error).toBeNull();
  });
});

describe('connections made before the app moved onto the package', () => {
  async function seedUnreported(c: ReturnType<typeof makeConnections>, env: TestEnv) {
    fakeAcme();
    await connectAs(c, env, ALICE, 'code-alice');
    // As if connected by the app's old code: no report was ever made.
    await c.personal.tokenStore(env).delete('u:usr_alice:state_reported');
  }

  it('are reported once, by reportUnreported', async () => {
    const reportState = vi.fn(async () => ({ ok: true, changed: true }));
    const c = makeConnections();
    const env = makeEnv();
    await seedUnreported(c, env);
    env.SPRIGR = { connect: { reportState } };
    expect(await c.reportUnreported(env)).toBe(1);
    expect(reportState).toHaveBeenCalledWith('u:usr_alice', { connected: true, label: 'Alice' });
    expect(await c.reportUnreported(env)).toBe(0);
    expect(reportState).toHaveBeenCalledTimes(1);
  });

  it('are reported on the next refresh or status read, once', async () => {
    const reportState = vi.fn(async () => ({ ok: true, changed: true }));
    const c = makeConnections();
    const env = makeEnv();
    await seedUnreported(c, env);
    env.SPRIGR = { connect: { reportState } };
    await expireAlice(c, env);
    await c.getAccessToken(env, ALICE);
    await c.run.status(env, ALICE);
    expect(reportState).toHaveBeenCalledTimes(1);
  });

  it('a connect made on the package is not reported twice', async () => {
    fakeAcme();
    const reportState = vi.fn(async () => ({ ok: true, changed: true }));
    const c = makeConnections();
    const env = makeEnv({ SPRIGR: { connect: { reportState } } });
    await connectAs(c, env, ALICE, 'code-alice');
    expect(await c.reportUnreported(env)).toBe(0);
    expect(reportState).toHaveBeenCalledTimes(1);
  });
});

describe('GitHub-shaped refusals sent with a 200 (oauth-utils 0.6.1)', () => {
  function answer200(acme: ReturnType<typeof fakeAcme>, error: string) {
    const real = acme.impl.getMockImplementation()!;
    acme.impl.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/oauth/token')) {
        return new Response(JSON.stringify({ error, error_description: 'refused' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return real(input, init);
    });
  }

  it('bad_refresh_token at 200 is a lost connection', async () => {
    const acme = fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await expireAlice(c, env);
    answer200(acme, 'bad_refresh_token');
    const err = await c.getAccessToken(env, ALICE).catch((e: unknown) => e);
    expect(isNotConnectedError(err)).toBe(true);
  });

  it('incorrect_client_credentials at 200 is the app\'s credentials', async () => {
    const acme = fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await expireAlice(c, env);
    answer200(acme, 'incorrect_client_credentials');
    const err = await c.getAccessToken(env, ALICE).catch((e: unknown) => e);
    expect((err as Error).name).toBe('AppCredentialsError');
  });
});

describe('reporting older connections only when they are alive (0.1.4)', () => {
  async function seed(c: ReturnType<typeof makeConnections>, env: TestEnv) {
    fakeAcme();
    await connectAs(c, env, ALICE, 'code-alice');
    await c.personal.tokenStore(env).delete('u:usr_alice:state_reported');
  }
  const bridge = () => vi.fn(async () => ({ ok: true, changed: true }));

  it('skips a row whose last refresh failed, and reports it once it recovers', async () => {
    const reportState = bridge();
    const c = makeConnections();
    const env = makeEnv();
    await seed(c, env);
    await c.rows(env).markRefreshFailed('u:usr_alice', 'invalid_grant');
    env.SPRIGR = { connect: { reportState } };
    expect(await c.reportUnreported(env)).toBe(0);
    await c.rows(env).markRefreshed('u:usr_alice');
    expect(await c.reportUnreported(env)).toBe(1);
    expect(reportState).toHaveBeenCalledTimes(1);
  });

  it('skips a row with no refresh token stored', async () => {
    const reportState = bridge();
    const c = makeConnections();
    const env = makeEnv();
    await seed(c, env);
    await c.personal.tokenStore(env).delete('u:usr_alice:refresh_token');
    env.SPRIGR = { connect: { reportState } };
    expect(await c.reportUnreported(env)).toBe(0);
    expect(reportState).not.toHaveBeenCalled();
  });

  it('reports a row whose access token never expires and that stores no refresh token, as status() does', async () => {
    const reportState = bridge();
    const c = makeConnections();
    const env = makeEnv();
    await seed(c, env);
    await c.personal.tokenStore(env).delete('u:usr_alice:refresh_token');
    await c.personal.tokenStore(env).put('u:usr_alice:expires_at', 'never');
    env.SPRIGR = { connect: { reportState } };
    expect(await c.run.status(env, ALICE)).toMatchObject({ connected: true });
    expect(reportState).toHaveBeenCalledTimes(1);
    expect(reportState).toHaveBeenLastCalledWith('u:usr_alice', { connected: true, label: 'Alice' });
  });

  it('asks the app (hooks.reportable, or a one-off filter)', async () => {
    const reportState = bridge();
    const reportable = vi.fn(async () => false);
    const c = makeConnections({ hooks: { reportable } });
    const env = makeEnv();
    await seed(c, env);
    env.SPRIGR = { connect: { reportState } };
    expect(await c.reportUnreported(env)).toBe(0);
    expect(reportable).toHaveBeenCalledWith(env, expect.objectContaining({ actor_key: 'u:usr_alice' }));
    const c2 = makeConnections();
    expect(await c2.reportUnreported(env, { filter: () => false })).toBe(0);
    expect(reportState).not.toHaveBeenCalled();
  });

  it('labels from display_name, email, then account_id, or the app\'s hook', async () => {
    const reportState = bridge();
    const c = makeConnections();
    const env = makeEnv();
    await seed(c, env);
    await env.DB.prepare('UPDATE acme_connections SET display_name = NULL, email = NULL WHERE actor_key = ?').bind('u:usr_alice').run();
    env.SPRIGR = { connect: { reportState } };
    await c.reportUnreported(env);
    expect(reportState).toHaveBeenLastCalledWith('u:usr_alice', { connected: true, label: 'acct-alice' });
    await c.personal.tokenStore(env).delete('u:usr_alice:state_reported');
    const c2 = makeConnections({ hooks: { reportLabel: async () => 'Alice at Acme' } });
    await c2.reportUnreported(env);
    expect(reportState).toHaveBeenLastCalledWith('u:usr_alice', { connected: true, label: 'Alice at Acme' });
  });

  it('falls back to display_name, email, then account_id when the label hook returns null', async () => {
    const reportState = bridge();
    const c = makeConnections({ hooks: { reportLabel: async () => null } });
    const env = makeEnv();
    await seed(c, env);
    env.SPRIGR = { connect: { reportState } };
    await c.reportUnreported(env);
    expect(reportState).toHaveBeenLastCalledWith('u:usr_alice', { connected: true, label: 'Alice' });
  });
});

describe('a refusal the provider reads as final is sent once (0.1.4)', () => {
  // A bare invalid_grant (no description) is non-terminal in oauth-utils:
  // the rotation-race signature it retries once.
  function bareInvalidGrant(acme: ReturnType<typeof fakeAcme>) {
    const real = acme.impl.getMockImplementation()!;
    acme.impl.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/oauth/token')) {
        acme.calls.push({ url: String(input) } as never);
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      return real(input, init);
    });
  }

  it('no jittered retry of a dead refresh token', async () => {
    const acme = fakeAcme();
    const c = makeConnections({}, { classifyRefreshError: (e) => (e.errorCode === 'invalid_grant' ? 'lost' : undefined) });
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await expireAlice(c, env);
    bareInvalidGrant(acme);
    const before = acme.tokenCalls().length;
    const err = await c.getAccessToken(env, ALICE).catch((e: unknown) => e);
    expect(isNotConnectedError(err)).toBe(true);
    expect(acme.tokenCalls().length - before).toBe(1);
  });

  it('without a classifier the retry stays', async () => {
    const acme = fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await expireAlice(c, env);
    bareInvalidGrant(acme);
    const before = acme.tokenCalls().length;
    await c.getAccessToken(env, ALICE).catch(() => {});
    expect(acme.tokenCalls().length - before).toBe(2);
  });
});

describe('a GitHub-shaped refusal at the code exchange (oauth-utils 0.6.1)', () => {
  it('a 200 bad_verification_code fails the connect and stores nothing', async () => {
    const acme = fakeAcme();
    const real = acme.impl.getMockImplementation()!;
    acme.impl.mockImplementation(async (input, init) => {
      const body = typeof init?.body === 'string' ? new URLSearchParams(init.body) : init?.body instanceof URLSearchParams ? init.body : null;
      if (String(input).endsWith('/oauth/token') && body?.get('grant_type') === 'authorization_code') {
        return new Response(JSON.stringify({ error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return real(input, init);
    });
    const c = makeConnections();
    const env = makeEnv();
    const { callback } = await connectAs(c, env, ALICE, 'code-alice');
    expect(callback).toMatchObject({ ok: false });
    expect(await c.rows(env).get('u:usr_alice')).toBeNull();
    expect(await c.personal.tokenStore(env).get('u:usr_alice:access_token')).toBeNull();
  });
});
