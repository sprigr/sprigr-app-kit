/**
 * sprigr/sprigr-app-kit#353: `invalid_client` and `unauthorized_client` refuse
 * the app's own OAuth client, not the caller's grant. oauth-utils marks them
 * terminal, but no reconnect can fix them, so `actorTool` must not report the
 * caller as connection-lost (a reconnect email and a trigger hold per person).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { actorTool, tool } from '../src/tool-wrappers';
import { isConnectionLostError } from '../src/connection-lost';

/** The shape `@sprigr/apps-oauth-utils` throws, without depending on it. */
class OAuthError extends Error {
  readonly name = 'OAuthError';
  constructor(readonly terminal: boolean, readonly errorCode: string, message = 'token refresh failed (401)') {
    super(message);
  }
}

const BRIDGE = { SPRIGR_PLATFORM_BASE: 'https://webhooks.test/', SPRIGR_INSTALL_TOKEN: 'v2.tok' };
let posts: string[];

beforeEach(() => {
  posts = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    posts.push(String(input));
    return new Response(JSON.stringify({ ok: true, notified: true }), { status: 200 });
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const failWith = (err: Error) => actorTool<typeof BRIDGE, unknown, unknown>(async () => { throw err; });

/** What the operator must see: the app's own credentials, not a person's connection. */
const APP_CREDENTIALS = { ok: false, error: 'app_credentials_rejected', status: 503 };

describe('an app-credential refusal is not the caller losing their connection', () => {
  it.each(['invalid_client', 'unauthorized_client'])('%s: no connection-lost report; answered as app_credentials_rejected', async (code) => {
    const res = await failWith(new OAuthError(true, code))({ actor: { platformUserId: 'pu_alice', agentId: 'agt_1' } }, BRIDGE);
    expect(posts).toEqual([]);
    expect(res).toMatchObject(APP_CREDENTIALS);
    expect(res).not.toHaveProperty('scope');
    expect((res as { hint?: string }).hint).toMatch(/credentials/i);
  });

  it('an actor-less tool answers it the same way', async () => {
    const res = await tool<typeof BRIDGE, unknown, unknown>(async () => { throw new OAuthError(true, 'invalid_client'); })({}, BRIDGE);
    expect(res).toMatchObject(APP_CREDENTIALS);
  });

  it("an app's own mapError still wins", async () => {
    const res = await actorTool<typeof BRIDGE, unknown, unknown>(
      async () => { throw new OAuthError(true, 'invalid_client'); },
      { mapError: () => ({ error: 'app_specific', status: 500 }) },
    )({ actor: { platformUserId: 'pu_alice' } }, BRIDGE);
    expect(posts).toEqual([]);
    expect(res).toEqual({ ok: false, error: 'app_specific', status: 500 });
  });

  it('isConnectionLostError is false for both codes', () => {
    expect(isConnectionLostError(new OAuthError(true, 'invalid_client'))).toBe(false);
    expect(isConnectionLostError(new OAuthError(true, 'unauthorized_client'))).toBe(false);
  });

  it("an app mapError that handles every OAuthError does not stop an invalid_grant report", async () => {
    const res = await actorTool<typeof BRIDGE, unknown, unknown>(
      async () => { throw new OAuthError(true, 'invalid_grant'); },
      { mapError: (err) => ((err as Error).name === 'OAuthError' ? { error: 'app_oauth', status: 502 } : null) },
    )({ actor: { platformUserId: 'pu_alice' } }, BRIDGE);
    expect(res).toMatchObject({ ok: false, error: 'connection_lost', status: 412 });
    expect(posts).toEqual(['https://webhooks.test/internal/wfp/connection-lost']);
  });

  it("a terminal refusal of the caller's grant is still reported", async () => {
    const res = await failWith(new OAuthError(true, 'invalid_grant'))({ actor: { platformUserId: 'pu_alice' } }, BRIDGE);
    expect(res).toMatchObject({ ok: false, error: 'connection_lost', status: 412 });
    expect(posts).toEqual(['https://webhooks.test/internal/wfp/connection-lost']);
  });
});
