import { afterEach, describe, expect, it, vi } from 'vitest';
import { isNotConnectedError, type ActorRetired } from '@sprigr/apps-app-sdk';
import { connectToolDescription, reportLabel, REPORT_LABEL_MAX } from '../src';
import { call, fakeAcme, makeConnections, makeEnv, type TestEnv } from './fixture';

const ALICE = { platformUserId: 'usr_alice' };
const BOB = { platformUserId: 'usr_bob' };
const SHARED = { agentId: 'agt_ops' };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function connectAs(c: ReturnType<typeof makeConnections>, env: TestEnv, actor: Record<string, unknown>, code: string, extra: Record<string, unknown> = {}) {
  const res = await c.run.connect(call(actor), env);
  if (!res.ok) throw new Error(`connect refused: ${res.error}`);
  const state = new URL(res.result.authorize_url).searchParams.get('state')!;
  return { connect: res.result, state, callback: await c.run.oauthCallback({ code, state, ...extra }, env) };
}

describe('connect', () => {
  it('mints a link bound to the caller, with explicit scopes and only the csrf in state', async () => {
    const c = makeConnections();
    const env = makeEnv();
    const res = await c.run.connect(call(ALICE), env);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const url = new URL(res.result.authorize_url);
    expect(url.origin + url.pathname).toBe('https://acme.example/oauth/authorize');
    expect(url.searchParams.get('scope')).toBe('read write');
    expect(url.searchParams.get('redirect_uri')).toBe('https://staging-oauth-bouncer.sprigr.com/acme/oauth/callback');
    expect(res.result.connects).toBe('user');
    const rows = env.DB.query<{ payload: string }>('SELECT payload FROM acme_pending_oauth');
    expect(JSON.parse(rows[0]!.payload)).toMatchObject({ actorPlatformUserId: 'usr_alice', actorAgentId: null });
  });

  it('says a shared agent link binds the agent', async () => {
    const res = await makeConnections().run.connect(call(SHARED), makeEnv());
    expect(res.ok && res.result.connects).toBe('agent');
    expect(res.ok && res.result.hint).toMatch(/THIS AGENT/);
  });

  it('fails closed without a stamped caller', async () => {
    expect(await makeConnections().run.connect({}, makeEnv())).toMatchObject({ ok: false, error: 'no_caller_identity', status: 412 });
  });

  it('sends a PKCE challenge and redeems with the verifier', async () => {
    const acme = fakeAcme();
    const c = makeConnections({}, { pkce: true });
    const env = makeEnv();
    const { connect, callback } = await connectAs(c, env, ALICE, 'code-alice');
    expect(new URL(connect.authorize_url).searchParams.get('code_challenge_method')).toBe('S256');
    expect(callback.ok).toBe(true);
    expect(acme.tokenCalls()[0]!.body!.get('code_verifier')).toBeTruthy();
  });

  it('has a description the platform reads as a connect tool', () => {
    const description = connectToolDescription({ name: 'Acme', connectTool: 'acme_connect' });
    expect(/(authoriz\w*|consent)[\s_-]*(url|link)/i.test(description)).toBe(true);
  });
});

describe('callback', () => {
  it('stores the tokens sealed, on the row of the actor who started the flow', async () => {
    fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    const { callback } = await connectAs(c, env, ALICE, 'code-alice', { realmId: 'realm-9' });
    expect(callback).toMatchObject({ ok: true, email: 'alice@example.com', account_id: 'acct-alice' });
    const row = await c.rows(env).get('u:usr_alice');
    expect(row).toMatchObject({ email: 'alice@example.com', display_name: 'Alice', sprigr_user_id: 'usr_alice' });
    expect(JSON.parse(row!.settings as string)).toEqual({ realm: 'realm-9' });
    const secrets = env.DB.query<{ key: string; value: string }>('SELECT key, value FROM acme_secrets');
    expect(secrets.map((s) => s.key).sort()).toEqual(['u:usr_alice:access_token', 'u:usr_alice:expires_at', 'u:usr_alice:invalid_grant_streak', 'u:usr_alice:refresh_token']);
    expect(secrets.every((s) => s.value.startsWith('sprigr.enc.v1.'))).toBe(true);
  });

  it('refuses an unknown state before any exchange, and a replay of a completed one reads as already connected', async () => {
    const acme = fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    expect(await c.run.oauthCallback({ code: 'code-alice', state: 'garbage' }, env)).toEqual({ ok: false, reason: 'invalid_oauth_state' });
    expect(acme.tokenCalls()).toHaveLength(0);
    const { state } = await connectAs(c, env, ALICE, 'code-alice');
    expect(await c.run.oauthCallback({ code: 'code-alice', state }, env)).toEqual({ ok: false, reason: 'already_connected' });
  });

  it('reports the connection restored and its state when the bridge offers it', async () => {
    fakeAcme();
    const restored = vi.fn(async () => ({ ok: true, cleared: false }));
    const reportState = vi.fn(async () => ({ ok: true }));
    const env = makeEnv({ SPRIGR: { connect: { restored, reportState } } });
    await connectAs(makeConnections(), env, ALICE, 'code-alice');
    expect(restored).toHaveBeenCalledWith('u:usr_alice');
    expect(reportState).toHaveBeenCalledWith('u:usr_alice', { connected: true, label: 'Alice' });
  });

  it('a reportState that throws neither fails the connect nor the disconnect', async () => {
    fakeAcme();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reportState = vi.fn(async () => { throw new Error('404 actor_not_in_company'); });
    const c = makeConnections();
    const env = makeEnv({ SPRIGR: { connect: { reportState } } });
    await connectAs(c, env, ALICE, 'code-alice');
    expect(await c.rows(env).get('u:usr_alice')).not.toBeNull();
    expect(await c.run.disconnect(env, ALICE)).toMatchObject({ was_connected: true });
    expect(await c.rows(env).get('u:usr_alice')).toBeNull();
    expect(reportState).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('actor_not_in_company'));
    warn.mockRestore();
  });

  describe('agent bind', () => {
    it('is refused, and nothing written, when the bridge has no checkAgentBind', async () => {
      const acme = fakeAcme();
      const c = makeConnections();
      const env = makeEnv();
      const { callback } = await connectAs(c, env, SHARED, 'code-shared');
      expect(callback.ok).toBe(false);
      expect((callback as { reason: string }).reason).toMatch(/^agent_bind_refused: .*not available/);
      expect(await c.rows(env).get('a:agt_ops')).toBeNull();
      expect(env.DB.query('SELECT key FROM acme_secrets')).toHaveLength(0);
      expect(acme.calls.some((x) => x.url.endsWith('/oauth/revoke'))).toBe(true);
    });

    it('is refused when checkAgentBind refuses, and a reload repeats the refusal', async () => {
      fakeAcme();
      const checkAgentBind = vi.fn(async () => ({ allowed: false, detail: 'that is a person\'s own login' }));
      const c = makeConnections();
      const env = makeEnv({ SPRIGR: { connect: { checkAgentBind } } });
      const { callback, state } = await connectAs(c, env, SHARED, 'code-shared');
      expect(checkAgentBind).toHaveBeenCalledWith('agt_ops', 'ops@example.com');
      expect(callback).toEqual({ ok: false, reason: "agent_bind_refused: that is a person's own login" });
      expect(await c.run.oauthCallback({ code: 'code-shared', state }, env)).toEqual(callback);
      expect(await c.rows(env).get('a:agt_ops')).toBeNull();
    });

    it('is refused when checkAgentBind throws', async () => {
      fakeAcme();
      const env = makeEnv({ SPRIGR: { connect: { checkAgentBind: async () => { throw new Error('down'); } } } });
      const { callback } = await connectAs(makeConnections(), env, SHARED, 'code-shared');
      expect((callback as { reason: string }).reason).toMatch(/check failed/);
    });

    it('binds the account to the agent when the platform allows it', async () => {
      fakeAcme();
      const c = makeConnections();
      const env = makeEnv({ SPRIGR: { connect: { checkAgentBind: async () => ({ allowed: true }) } } });
      const { callback } = await connectAs(c, env, SHARED, 'code-shared');
      expect(callback.ok).toBe(true);
      expect(await c.rows(env).get('a:agt_ops')).toMatchObject({ sprigr_agent_id: 'agt_ops', sprigr_user_id: null });
    });
  });
});

describe('getAccessToken', () => {
  it('refuses an actor with no connection of its own, with the connect hint, and never falls back', async () => {
    fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    const err = await c.getAccessToken(env, BOB).catch((e: unknown) => e);
    expect(isNotConnectedError(err)).toBe(true);
    expect((err as Error).message).toMatch(/acme_connect/);
    expect(await c.getAccessToken(env, {}).catch((e: unknown) => isNotConnectedError(e))).toBe(true);
  });

  it('keeps two actors on separate tokens', async () => {
    fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await connectAs(c, env, BOB, 'code-bob');
    const a = await c.getAccessToken(env, ALICE);
    const b = await c.getAccessToken(env, BOB);
    expect(a.accessToken).not.toBe(b.accessToken);
    expect(a.connection.email).toBe('alice@example.com');
    expect(b.connection.email).toBe('bob@example.com');
  });

  it('refreshes near expiry, rotates the refresh token, and one refresh serves concurrent callers', async () => {
    const acme = fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    const store = c.personal.tokenStore(env);
    await store.put('u:usr_alice:expires_at', String(Date.now() + 60_000));
    const before = await store.get('u:usr_alice:refresh_token');
    const [x, y] = await Promise.all([c.getAccessToken(env, ALICE), c.getAccessToken(env, ALICE)]);
    expect(x.accessToken).toBe(y.accessToken);
    expect(acme.tokenCalls().filter((t) => t.body!.get('grant_type') === 'refresh_token')).toHaveLength(1);
    expect(await store.get('u:usr_alice:refresh_token')).not.toBe(before);
    expect((await c.rows(env).get('u:usr_alice'))!.last_refresh_error).toBeNull();
  });

  it('takes the durable lease when the provider rotates refresh tokens', async () => {
    fakeAcme();
    const c = makeConnections({}, { rotatesRefreshToken: true });
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await c.personal.tokenStore(env).put('u:usr_alice:expires_at', String(Date.now() + 60_000));
    const spy = vi.spyOn(env.DB, 'prepare');
    await c.getAccessToken(env, ALICE);
    expect(spy.mock.calls.some(([sql]) => String(sql).includes('acme_refresh_lease'))).toBe(true);
  });

  it('a revoked grant becomes not_connected and is recorded on the row', async () => {
    const acme = fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await c.personal.tokenStore(env).put('u:usr_alice:expires_at', String(Date.now() + 60_000));
    acme.state.refreshStatus = 400;
    acme.state.refreshError = 'invalid_grant';
    const err = await c.getAccessToken(env, ALICE).catch((e: unknown) => e);
    expect(isNotConnectedError(err)).toBe(true);
    expect((await c.rows(env).get('u:usr_alice'))!.last_refresh_error).toBeTruthy();
  });

  it('turns a refused client secret into AppCredentialsError, not the caller\'s lost connection', async () => {
    const acme = fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await c.personal.tokenStore(env).put('u:usr_alice:expires_at', String(Date.now() + 60_000));
    acme.state.refreshStatus = 401;
    acme.state.refreshError = 'invalid_client';
    const err = await c.getAccessToken(env, ALICE).catch((e: unknown) => e);
    expect((err as Error).name).toBe('AppCredentialsError');
  });
});

describe('disconnect and retirement', () => {
  it('disconnect revokes, forgets only the caller, and reports the state', async () => {
    const acme = fakeAcme();
    const reportState = vi.fn(async () => ({ ok: true }));
    const c = makeConnections();
    const env = makeEnv({ SPRIGR: { connect: { reportState } } });
    await connectAs(c, env, ALICE, 'code-alice');
    await connectAs(c, env, BOB, 'code-bob');
    const r = await c.run.disconnect(env, ALICE);
    expect(r).toMatchObject({ was_connected: true, revoke_outcome: 'revoked' });
    expect(acme.calls.some((x) => x.url.endsWith('/oauth/revoke'))).toBe(true);
    expect(await c.rows(env).get('u:usr_alice')).toBeNull();
    expect(await c.rows(env).get('u:usr_bob')).not.toBeNull();
    expect(reportState).toHaveBeenCalledWith('u:usr_alice', { connected: false });
  });

  it('retirement purges only that actor\'s rows and tokens', async () => {
    fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    await connectAs(c, env, BOB, 'code-bob');
    const retired = { actorKey: 'u:usr_alice', actor: ALICE, reason: 'member_removed', attempt: 1, requestedAt: Date.now(), storageOwnerRef: 'x' } as unknown as ActorRetired;
    const out = await c.run.onActorRetired(env, retired);
    expect(out).toMatchObject({ done: true, actor_key: 'u:usr_alice', personal: { was_connected: true, revoke: 'revoked' } });
    const keys = env.DB.query<{ key: string }>('SELECT key FROM acme_secrets').map((r) => r.key);
    expect(keys.some((k) => k.startsWith('u:usr_alice:'))).toBe(false);
    expect(keys.filter((k) => k.startsWith('u:usr_bob:'))).toHaveLength(4);
    expect(await c.rows(env).get('u:usr_bob')).not.toBeNull();
  });

  it('retirement keeps a connection whose revoke was not confirmed, until the later deliveries', async () => {
    const acme = fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    acme.state.revokeStatus = 500;
    const base = { actorKey: 'u:usr_alice', actor: ALICE, reason: 'member_removed', requestedAt: Date.now(), storageOwnerRef: 'x' };
    const first = await c.run.onActorRetired(env, { ...base, attempt: 1 } as unknown as ActorRetired);
    expect(first.done).toBe(false);
    expect(await c.rows(env).get('u:usr_alice')).not.toBeNull();
    const late = await c.run.onActorRetired(env, { ...base, attempt: 4 } as unknown as ActorRetired);
    expect(late.done).toBe(true);
    expect(await c.rows(env).get('u:usr_alice')).toBeNull();
  });
});

describe('admin connection', () => {
  it('is a person\'s second grant beside their own, and background work uses it', async () => {
    fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    const link = await c.run.connectAdmin(env, ALICE);
    const state = new URL(link.authorize_url).searchParams.get('state')!;
    expect(new URL(link.authorize_url).searchParams.get('scope')).toBe('admin');
    expect(await c.run.oauthCallback({ code: 'code-bob', state }, env)).toMatchObject({ ok: true, admin: true });
    expect((await c.rows(env).get('u:usr_alice'))!.email).toBe('alice@example.com');
    const bg = await c.getBackgroundAccessToken(env);
    expect(bg.actorKey).toBe('u:usr_alice');
    expect(bg.accessToken).not.toBe((await c.getAccessToken(env, ALICE)).accessToken);
  });

  it('is refused for an agent with no person', async () => {
    await expect(makeConnections().run.connectAdmin(makeEnv(), SHARED)).rejects.toThrow(/belongs to a person/);
  });

  it('background work without an admin connection is refused, not borrowed from a person', async () => {
    fakeAcme();
    const c = makeConnections();
    const env = makeEnv();
    await connectAs(c, env, ALICE, 'code-alice');
    expect(await c.getBackgroundAccessToken(env).catch((e: unknown) => isNotConnectedError(e))).toBe(true);
  });
});

describe('reportLabel', () => {
  it('uses the label, else the email, cut to the platform limit', () => {
    expect(reportLabel({ label: 'Alice', email: 'a@x' })).toBe('Alice');
    expect(reportLabel({ label: '  ', email: 'a@x' })).toBe('a@x');
    expect(reportLabel(null)).toBeNull();
    expect(reportLabel({ label: 'x'.repeat(400) })).toHaveLength(REPORT_LABEL_MAX);
  });
});

describe('persistGrant', () => {
  it('a grant with no refresh token drops the previous one', async () => {
    const c = makeConnections();
    const env = makeEnv();
    await c.personal.persistGrant(env, 'u:usr_alice', { accessToken: 'a1', refreshToken: 'r1', expiresIn: 3600 } as never);
    expect(await c.personal.hasRefreshToken(env, 'u:usr_alice')).toBe(true);
    await c.personal.persistGrant(env, 'u:usr_alice', { accessToken: 'a2', expiresIn: 3600 } as never);
    expect(await c.personal.hasRefreshToken(env, 'u:usr_alice')).toBe(false);
  });
});
