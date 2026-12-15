/**
 * Sealed per-actor tokens and their refresh: one engine, used for the
 * person's own connection and, when the app has one, the admin slot.
 *
 * Values live in the app's secrets table, sealed under the install KEK by
 * `@sprigr/apps-d1-kv`, under `<prefix><field>` where the prefix is
 * `<actorKey>:` (or `<actorKey>:admin:` for the admin slot). That is the
 * layout `@sprigr/apps-oauth-utils`' refreshAndPersist drives, so its write
 * ordering (refresh token first) and its invalid_grant streak apply as is.
 *
 * THE RULE: a token is resolved for the actor that asked, or refused. There
 * is no fallback to another actor's connection or to a shared token.
 */

import { NotConnectedError, reportConnectionLost } from '@sprigr/apps-app-sdk';
import type { D1Like } from '@sprigr/apps-app-sdk';
import { OAuthError, refreshAndPersist, type AuthCodeResponse, type ProviderConfig } from '@sprigr/apps-oauth-utils';
import { makeD1TokenStore } from '@sprigr/apps-d1-kv';
import { ActorRefreshLatch, REFRESH_BUFFER_MS, RefreshJoinTimeoutError, RefreshLeaseBusyError } from '@sprigr/apps-actor-token-refresh';
import type { ConnectionRows } from './store';
import { parseSettings } from './store';
import type { ConnectionRow, ConnectionSettings, RefreshVerdict } from './types';

export const ACCESS = 'access_token';
export const REFRESH = 'refresh_token';
export const EXPIRES = 'expires_at';
export const STREAK = 'invalid_grant_streak';
/** When a redemption of the stored refresh token last went out and got no answer (epoch ms). */
export const UNANSWERED = 'refresh_unanswered_at';
/** Set once this connection's state has been reported to the platform. */
export const REPORTED = 'state_reported';
export const TOKEN_FIELDS = [ACCESS, REFRESH, EXPIRES, STREAK, UNANSWERED, REPORTED] as const;

/**
 * A refresh was not started, on purpose: too little of the caller's budget
 * was left to see it through, or the last redemption of this refresh token
 * got no answer and it is being left alone. Retry later; nothing is wrong
 * with the connection.
 */
export class RefreshDeferredError extends Error {
  readonly retryable = true;
  constructor(message: string, readonly why: 'budget' | 'cooldown') {
    super(message);
    this.name = 'RefreshDeferredError';
  }
}

export function isRefreshDeferredError(err: unknown): err is RefreshDeferredError {
  return err instanceof Error && err.name === 'RefreshDeferredError';
}

/** Default bound on the caller's wait for one refresh. */
export const REFRESH_TIMEOUT_MS = 20_000;

/**
 * The provider refused the app's OWN registration (`invalid_client`,
 * `unauthorized_client`: a rotated or revoked client secret, a disabled
 * app). It affects every person and no reconnect fixes it. Deliberately not
 * named `OAuthError`, so app-sdk's actorTool never reports it as the
 * caller's lost connection.
 */
export class AppCredentialsError extends Error {
  readonly cause: OAuthError;
  constructor(cause: OAuthError) {
    super(cause.message);
    this.name = 'AppCredentialsError';
    this.cause = cause;
  }
}

export function isAppCredentialsError(err: unknown): err is AppCredentialsError {
  return err instanceof Error && err.name === 'AppCredentialsError';
}

/** The app's own credentials refused, as AppCredentialsError; anything else unchanged. */
/** Codes that mean the app's own client is refused (GitHub's `incorrect_client_credentials`). */
const APP_CREDENTIAL_CODES = new Set(['invalid_client', 'unauthorized_client', 'incorrect_client_credentials']);

/** Codes that mean this person's grant is gone (GitHub's `bad_refresh_token`). */
const LOST_GRANT_CODES = new Set(['invalid_grant', 'bad_refresh_token']);

export function appCredentialsOr(err: unknown): unknown {
  return err instanceof OAuthError && APP_CREDENTIAL_CODES.has(err.errorCode)
    ? new AppCredentialsError(err)
    : err;
}

/** A refresh another caller started outlived its wait. The latch's own error names the actor key. */
export function withoutLatchKey(err: unknown, what: string, logLabel: string): unknown {
  if (!(err instanceof RefreshJoinTimeoutError)) return err;
  console.warn(`${logLabel} ${what} outwaited a pending refresh and its replacement; not refreshing again`);
  return new Error(`${logLabel} ${what} did not finish in time`);
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export interface FreshToken<Row extends ConnectionRow = ConnectionRow> {
  accessToken: string;
  connection: Row;
  /** When the access token expires: epoch ms, 'never', or null when unknown. For a caller that caches it. */
  expiresAt: number | 'never' | null;
}

export interface GetTokenOptions {
  /** Refresh even when the cached token is fresh. */
  force?: boolean;
  /** Bound on the caller's wait. */
  timeoutMs?: number;
  /** The dispatch deadline, for the refresh lease's wait. */
  deadline?: { readonly at: number };
  /**
   * The invocation's execution context. With it, a refresh that outlives
   * the caller's wait keeps running under `waitUntil` until the new tokens
   * are stored. Pass it for a provider with single-use refresh tokens: a
   * redemption cut off after the provider rotated loses the only valid one.
   */
  ctx?: { waitUntil(p: Promise<unknown>): void };
}

export interface TokenSlotSpec<Env> {
  /** 'personal' | 'admin', for logs and latch keys. */
  name: string;
  db(env: Env): D1Like;
  kek(env: Env): string | undefined;
  secretsTable: string;
  rows(env: Env): ConnectionRows;
  prefix(actorKey: string): string;
  provider(env: Env, settings: ConnectionSettings): ProviderConfig;
  /** Report a lost grant (invalid_grant) to the platform. Off for a slot that shares the person's key. */
  reportLost: boolean;
  notConnected(env: Env, actorKey: string): Error | Promise<Error>;
  reconnectRequired(env: Env, actorKey: string, reason: string): Error;
  audit(env: Env, entry: { name: string; detail: string; actorKey: string }): Promise<void>;
  onLost?(env: Env, actorKey: string): Promise<void>;
  onRefreshed?(env: Env, actorKey: string, accessToken: string): Promise<unknown>;
  /** After every successful refresh, before onRefreshed. Never throws out. */
  afterUse?(env: Env, actorKey: string): Promise<void>;
  /** Durable lease table, for providers that rotate refresh tokens. */
  leaseTable?: string | null;
  /** How long one refresh holds the lease. Default actor-token-refresh's. */
  leaseTtlMs?: number;
  /** The provider's own reading of a refused refresh. */
  classify?(err: OAuthError): RefreshVerdict;
  /** Do not start a redemption with less than this left before `opts.deadline`. */
  minRefreshBudgetMs?: number;
  /** Leave a refresh token alone this long after a redemption of it got no answer. */
  unansweredCooldownMs?: number;
  refreshTimeoutMs: number;
  logLabel: string;
}

export interface TokenSlot<Env> {
  readonly name: string;
  tokenStore(env: Env): ReturnType<typeof makeD1TokenStore>;
  prefix(actorKey: string): string;
  /** Persist a fresh grant, refresh token first. */
  persistGrant(env: Env, actorKey: string, grant: AuthCodeResponse): Promise<void>;
  deleteTokens(env: Env, actorKey: string): Promise<void>;
  hasRefreshToken(env: Env, actorKey: string): Promise<boolean>;
  /** Epoch ms, 'never', or null when unknown. */
  tokenExpiry(env: Env, actorKey: string): Promise<number | 'never' | null>;
  /**
   * A usable access token for exactly this actor, refreshed when within
   * REFRESH_BUFFER_MS of expiry. Throws the slot's not-connected error when
   * the actor has no connection of its own.
   */
  getAccessToken(env: Env, actorKey: string, opts?: GetTokenOptions): Promise<FreshToken>;
}

export function tokenSlot<Env>(spec: TokenSlotSpec<Env>): TokenSlot<Env> {
  const latch = new ActorRefreshLatch<string>();
  const store = (env: Env) =>
    makeD1TokenStore({ db: spec.db(env), table: spec.secretsTable, encryption: { mode: 'encrypt', kek: spec.kek(env) as string } });

  async function redeem(env: Env, actorKey: string, settings: ConnectionSettings, deadline?: { readonly at: number }): Promise<string> {
    const rows = spec.rows(env);
    const s = store(env);
    const p = spec.prefix(actorKey);
    // Inside the latch and the lease. The guards below are for single-use
    // refresh tokens, where a redemption cut off after the provider rotated
    // loses the connection (simPRO, sprigr-apps#4765).
    if (spec.unansweredCooldownMs) {
      const at = Number((await s.get(`${p}${UNANSWERED}`)) ?? '');
      if (Number.isFinite(at) && at > 0 && Date.now() - at < spec.unansweredCooldownMs) {
        const usable = await cachedIfUsable(env, actorKey, 0);
        if (usable) return usable;
        throw new RefreshDeferredError(`${spec.logLabel} the last refresh of this connection got no answer; leaving it alone for now, retry shortly`, 'cooldown');
      }
    }
    if (spec.minRefreshBudgetMs && deadline && deadline.at - Date.now() < spec.minRefreshBudgetMs) {
      const usable = await cachedIfUsable(env, actorKey, 0);
      if (usable) return usable;
      throw new RefreshDeferredError(`${spec.logLabel} too little time left to refresh this connection safely; retry`, 'budget');
    }
    const presented = await s.get(`${p}${REFRESH}`);
    let accessToken: string;
    try {
      accessToken = await refreshAndPersist(spec.provider(env, settings), s, p, false);
    } catch (err) {
      if (!(err instanceof OAuthError)) {
        // No answer from the provider (network error, abort): it may have
        // rotated the token on a reply we never read. Hold off re-presenting.
        if (spec.unansweredCooldownMs) await s.put(`${p}${UNANSWERED}`, String(Date.now())).catch(() => {});
        throw err;
      }
      if (err.terminal && presented) {
        // A sibling rotated the chain while this redemption was out: the
        // refusal was for a superseded token, and the stored one is fine.
        const now = await s.get(`${p}${REFRESH}`).catch(() => null);
        if (now && now !== presented) {
          throw new RefreshDeferredError(`${spec.logLabel} this refresh raced another that already rotated the token; retry`, 'cooldown');
        }
      }
      const message = err instanceof Error ? err.message : String(err);
      await rows.markRefreshFailed(actorKey, message).catch(() => {});
      const verdict = err instanceof OAuthError ? spec.classify?.(err) : undefined;
      if (verdict === 'transient') throw err;
      if (err instanceof OAuthError && (err.terminal || verdict === 'lost' || verdict === 'app_credentials')) {
        await spec.audit(env, { name: spec.name === 'personal' ? 'token_refresh' : `${spec.name}_token_refresh`, detail: message, actorKey });
        if (verdict === 'app_credentials') throw new AppCredentialsError(err);
        const appCreds = verdict === 'lost' ? err : appCredentialsOr(err);
        if (appCreds !== err) throw appCreds;
        // The grant itself is gone: the platform asks a person to reconnect
        // and holds this actor's triggered workflows (decisions 0388, 0404).
        // Inside the latch, so callers sharing one refresh send one report.
        if (spec.reportLost && (verdict === 'lost' || LOST_GRANT_CODES.has(err.errorCode))) {
          await reportConnectionLost(env as never, actorKey);
          await spec.onLost?.(env, actorKey).catch(() => {});
        }
        throw spec.reconnectRequired(env, actorKey, err.reason);
      }
      throw err;
    }
    if (spec.unansweredCooldownMs) await s.delete(`${p}${UNANSWERED}`).catch(() => {});
    await rows.markRefreshed(actorKey);
    await spec.afterUse?.(env, actorKey);
    if (spec.onRefreshed) {
      try {
        await spec.onRefreshed(env, actorKey, accessToken);
      } catch (err) {
        console.warn(`${spec.logLabel} after-refresh hook failed for ${actorKey}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return accessToken;
  }

  function parseExpiry(raw: string | null): number | 'never' | null {
    if (raw === 'never') return 'never';
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) ? n : null;
  }

  async function cachedWithExpiry(env: Env, actorKey: string, buffer: number): Promise<{ token: string; expiresAt: number | 'never' } | null> {
    const s = store(env);
    const p = spec.prefix(actorKey);
    const cached = await s.get(`${p}${ACCESS}`);
    const expiresAt = parseExpiry(await s.get(`${p}${EXPIRES}`));
    if (!cached || expiresAt == null) return null;
    if (expiresAt === 'never') return { token: cached, expiresAt };
    return expiresAt - Date.now() > buffer ? { token: cached, expiresAt } : null;
  }

  async function cachedIfUsable(env: Env, actorKey: string, buffer: number): Promise<string | null> {
    return (await cachedWithExpiry(env, actorKey, buffer))?.token ?? null;
  }

  return {
    name: spec.name,
    tokenStore: store,
    prefix: spec.prefix,
    async persistGrant(env, actorKey, grant) {
      const s = store(env);
      const p = spec.prefix(actorKey);
      // A grant with no refresh token must not leave the previous grant's
      // one beside the new access token, or the next refresh redeems it.
      if (grant.refreshToken) await s.put(`${p}${REFRESH}`, grant.refreshToken);
      else await s.delete(`${p}${REFRESH}`);
      await s.put(`${p}${ACCESS}`, grant.accessToken);
      await s.put(`${p}${EXPIRES}`, grant.expiresIn == null ? 'never' : String(Date.now() + grant.expiresIn * 1000));
      await s.put(`${p}${STREAK}`, '0');
      await s.delete(`${p}${UNANSWERED}`);
    },
    async deleteTokens(env, actorKey) {
      const p = spec.prefix(actorKey);
      for (const field of TOKEN_FIELDS) {
        await spec.db(env).prepare(`DELETE FROM ${spec.secretsTable} WHERE key = ?`).bind(`${p}${field}`).run();
      }
    },
    async hasRefreshToken(env, actorKey) {
      return !!(await store(env).get(`${spec.prefix(actorKey)}${REFRESH}`));
    },
    async tokenExpiry(env, actorKey) {
      return parseExpiry(await store(env).get(`${spec.prefix(actorKey)}${EXPIRES}`));
    },
    async getAccessToken(env, actorKey, opts = {}) {
      const rows = spec.rows(env);
      const connection = await rows.get(actorKey);
      if (!connection) throw await spec.notConnected(env, actorKey);
      const s = store(env);
      const p = spec.prefix(actorKey);
      if (!(await s.get(`${p}${REFRESH}`))) {
        // A non-expiring grant has no refresh token: its access token is the connection.
        const never = (await s.get(`${p}${EXPIRES}`)) === 'never' ? await s.get(`${p}${ACCESS}`) : null;
        if (never) return { accessToken: never, connection, expiresAt: 'never' };
        throw await spec.notConnected(env, actorKey);
      }
      if (!opts.force) {
        const cached = await cachedWithExpiry(env, actorKey, REFRESH_BUFFER_MS);
        if (cached) return { accessToken: cached.token, connection, expiresAt: cached.expiresAt };
      }

      const settings = parseSettings(connection.settings);
      const timeoutMs = opts.timeoutMs ?? spec.refreshTimeoutMs;
      const lease = spec.leaseTable
        ? {
            db: spec.db(env) as never,
            table: spec.leaseTable,
            logLabel: spec.logLabel,
            deadline: opts.deadline,
            ...(spec.leaseTtlMs != null ? { ttlMs: spec.leaseTtlMs } : {}),
            // Usable RIGHT NOW: the buffer decides when to start a refresh, not whether a token works.
            cachedToken: () => cachedIfUsable(env, actorKey, 0),
          }
        : undefined;
      const what = spec.name === 'personal' ? 'token refresh' : `${spec.name} token refresh`;
      let accessToken: string;
      try {
        const run = latch.run(`${spec.name}:${actorKey}`, () => redeem(env, actorKey, settings, opts.deadline), lease);
        // The timeout below bounds only the caller's wait. Under waitUntil
        // the redemption itself runs on until its tokens are stored.
        if (opts.ctx) opts.ctx.waitUntil(run.catch(() => {}));
        accessToken = await withTimeout(
          run,
          timeoutMs,
          `${spec.logLabel} ${what} exceeded ${timeoutMs}ms`,
        );
      } catch (err) {
        if (isRefreshDeferredError(err)) throw err;
        if (err instanceof RefreshLeaseBusyError) {
          throw new Error(`${spec.logLabel} another call is refreshing this connection; retry in a moment`);
        }
        throw withoutLatchKey(err, what, spec.logLabel);
      }
      return {
        accessToken,
        connection: (await rows.get(actorKey)) ?? connection,
        expiresAt: parseExpiry(await s.get(`${p}${EXPIRES}`)),
      };
    },
  };
}

/** The personal slot's default not-connected error. */
export function notConnectedError(message?: string): NotConnectedError {
  return new NotConnectedError(message);
}
