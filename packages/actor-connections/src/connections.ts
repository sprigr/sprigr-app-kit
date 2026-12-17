/**
 * createActorConnections: one provider config in, every connection piece out.
 */

import {
  actorKey as actorKeyOf,
  decodeState,
  encodeState,
  encodeStateWithinEnvelope,
  isNotConnectedError,
  NotConnectedError,
  parseActor,
  parseActorRetiredArgs,
  randomHex,
  reportConnectionRestored,
  type Actor,
  type ActorRetired,
  type D1Like,
  type ExecutionContextLike,
  type OAuthState,
} from '@sprigr/apps-app-sdk';
import { exchangeAuthCode, type AuthCodeResponse, type OAuthError, type ProviderConfig } from '@sprigr/apps-oauth-utils';
import { makeOAuthCompletions, makeOAuthRefusals, makePendingOAuthStore } from '@sprigr/apps-pending-oauth';
import { agentBindRefusal, bouncerRedirectUri, buildAuthorizeUrl, isSharedAgentCaller, newPkce, reportConnectionState, reportLabel, resolveUrl, type ConnectionStateReport, type BouncerEnv } from './oauth';
import { connectionRows, parseSettings, type ConnectionRows } from './store';
import { tableNames } from './sql';
import { tokenSlot, REFRESH, REPORTED, REFRESH_TIMEOUT_MS, type FreshToken, type GetTokenOptions, type TokenSlot } from './tokens';
import {
  connectionLostHint,
  connectToolDescription,
  notConnectedHint,
  reconnectRequiredMessage,
  sharedAgentConnectHint,
  type HintNames,
} from './hints';
import type {
  AccountInfo,
  ActorConnectionsConfig,
  AuditEntry,
  CallbackDeps,
  CallbackResult,
  ConnectionRow,
  ConnectionSettings,
  PendingState,
  RefreshVerdict,
  RevokeOutcome,
  TableNames,
  ToolAnswer,
} from './types';

/** How long a minted connect link works. */
export const DEFAULT_PENDING_TTL_MS = 60 * 60 * 1000;

export interface ConnectResult {
  authorize_url: string;
  expires_at: number;
  already_connected: boolean;
  connected_email: string | null;
  /** Whose account the link binds: the calling person's own, or the agent's. */
  connects: 'user' | 'agent';
  hint: string;
  summary: string;
}

export interface MintedLink {
  url: string;
  csrf: string;
  expiresAt: number;
}

export interface DisconnectOutcome {
  /** The row before the disconnect; null when there was none. */
  row: ConnectionRow | null;
  outcome: RevokeOutcome | 'skipped';
  /** True when `keepOnFailedRevoke` kept everything for a retry. */
  kept: boolean;
}

export interface DisconnectOptions {
  refreshTimeoutMs?: number;
  revokeTimeoutMs?: number;
  /** Keep the tokens and row when the provider did not confirm the revoke. */
  keepOnFailedRevoke?: boolean;
  fetchImpl?: typeof fetch;
}

export interface ActorRetiredOutcome {
  done: boolean;
  remaining?: string[];
  actor_key: string;
  personal: { was_connected: boolean; revoke: RevokeOutcome | 'skipped'; kept: boolean };
  admin?: { was_connected: boolean; revoke: RevokeOutcome | 'skipped'; kept: boolean };
}

/**
 * Callback hooks passed per call, for an app whose hooks live in handler
 * modules its config module cannot import. They win over the config's.
 */
export interface CallbackHooks<Env> {
  afterConnect?: NonNullable<ActorConnectionsConfig<Env>['hooks']>['afterConnect'];
  adminCallback?: NonNullable<ActorConnectionsConfig<Env>['admin']>['onCallback'];
}

/** From this delivery of on_actor_retired on, an unconfirmed revoke no longer keeps the connection. */
export const KEEP_ON_FAILED_REVOKE_UNTIL = 4;

type Env0 = BouncerEnv & { DB?: D1Like; INSTALL_ID?: string };

function decodeOAuthState(state: unknown): OAuthState | null {
  if (!state) return null;
  if (typeof state === 'string') {
    try {
      return decodeState(state);
    } catch {
      return null;
    }
  }
  return typeof state === 'object' ? (state as OAuthState) : null;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function ttlWords(ms: number): string {
  const h = ms / 3_600_000;
  if (h === 1) return 'an hour';
  if (h >= 1 && Number.isInteger(h)) return `${h} hours`;
  return `${Math.round(ms / 60_000)} minutes`;
}

export function createActorConnections<Env extends object>(config: ActorConnectionsConfig<Env>) {
  const provider = config.provider;
  const prefix = config.tablePrefix ?? provider.id;
  const tables: Required<TableNames> = tableNames(prefix, config.tables ?? {});
  const tools = {
    connect: config.tools?.connect ?? `${provider.id.replace(/-/g, '_')}_connect`,
    disconnect: config.tools?.disconnect ?? `${provider.id.replace(/-/g, '_')}_disconnect`,
    status: config.tools?.status ?? `${provider.id.replace(/-/g, '_')}_connection_status`,
    callback: config.tools?.callback ?? `${provider.id.replace(/-/g, '_')}_oauth_callback`,
    connectAdmin: config.tools?.connectAdmin ?? `${provider.id.replace(/-/g, '_')}_connect_admin`,
  };
  const names: HintNames = { name: provider.name, connectTool: tools.connect };
  const logLabel = config.logLabel ?? `[${provider.id}]`;
  const pendingTtlMs = config.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS;
  const settingsColumn = !!provider.settings;
  const db = (env: Env): D1Like => (config.db ? config.db(env) : ((env as Env0).DB as D1Like));

  async function audit(env: Env, entry: AuditEntry): Promise<void> {
    if (!config.audit) return;
    try {
      await config.audit(env, entry);
    } catch (err) {
      console.warn(`${logLabel} audit write failed for ${entry.name}: ${errMessage(err)}`);
    }
  }

  const rows = (env: Env): ConnectionRows => connectionRows(db(env), tables.connections, { settingsColumn });
  const adminRows = (env: Env): ConnectionRows => connectionRows(db(env), tables.adminConnections, { settingsColumn });

  function clientCreds(env: Env, settings: ConnectionSettings = {}): { clientId: string; clientSecret: string } | null {
    const clientId = provider.clientId(env, settings);
    const clientSecret = provider.clientSecret(env, settings);
    if (!clientId || clientSecret == null || (clientSecret === '' && !provider.pkce)) return null;
    return { clientId, clientSecret };
  }

  function providerConfig(env: Env, settings: ConnectionSettings): ProviderConfig {
    const creds = clientCreds(env, settings);
    if (!creds) throw new Error(`${logLabel} the ${provider.name} client id or secret is not configured on this install`);
    return {
      provider: provider.id,
      tokenUrl: resolveUrl(provider.tokenUrl, settings),
      clientId: creds.clientId,
      clientSecret: creds.clientSecret,
      ...(provider.tokenAuth ? { clientAuth: provider.tokenAuth } : {}),
      ...(provider.classifyRefreshError ? { shouldRetryRefresh: (err: OAuthError) => noRetryVerdicts(provider.classifyRefreshError!(err)) } : {}),
    };
  }

  /** Retry a non-terminal refusal unless the provider reads it as final. */
  function noRetryVerdicts(verdict: RefreshVerdict): boolean {
    return verdict !== 'lost' && verdict !== 'app_credentials';
  }

  const refreshTimeoutMs = config.refreshTimeoutMs ?? REFRESH_TIMEOUT_MS;

  const personal: TokenSlot<Env> = tokenSlot<Env>({
    name: 'personal',
    db,
    kek: config.kek,
    secretsTable: tables.secrets,
    rows,
    prefix: (k) => `${k}:`,
    provider: providerConfig,
    reportLost: true,
    notConnected: () => new NotConnectedError(notConnectedHint(names)),
    reconnectRequired: (_env, _k, reason) => new NotConnectedError(reconnectRequiredMessage(names, reason)),
    audit: (env, e) => audit(env, { kind: 'oauth', name: e.name, status: 'error', detail: e.detail, actorKey: e.actorKey }),
    onRefreshed: config.hooks?.onRefreshed,
    afterUse: async (env, key) => {
      await reportOnce(env, key);
    },
    leaseTable: provider.rotatesRefreshToken ? tables.lease : null,
    leaseTtlMs: provider.refreshLeaseTtlMs,
    classify: provider.classifyRefreshError,
    minRefreshBudgetMs: provider.minRefreshBudgetMs,
    unansweredCooldownMs: provider.unansweredRefreshCooldownMs,
    refreshTimeoutMs,
    logLabel,
  });

  /**
   * Report a connection the platform has never been told about: one made
   * before the app moved onto this package, so its connect sent no
   * reportState. Once per connection (a marker beside its tokens); a no-op
   * when the platform cannot be reached at all, so it is tried again later.
   */
  async function reportOnce(env: Env, key: string, row?: ConnectionRow | null, filter?: (row: ConnectionRow) => boolean): Promise<boolean> {
    try {
      const p = personal.prefix(key);
      const store = personal.tokenStore(env);
      const marker = `${p}${REPORTED}`;
      if (await store.get(marker)) return false;
      const r = row ?? (await rows(env).get(key));
      if (!r) return false;
      // Never announce a dead connection as connected. Live is status()'s
      // test: a refresh token, or an access token that never expires.
      if (!(await personal.hasRefreshToken(env, key)) && (await personal.tokenExpiry(env, key)) !== 'never') return false;
      // markRefreshed clears the failure, so any failure here is the latest.
      if (r.last_refresh_failed_at != null) return false;
      if (filter && !filter(r)) return false;
      if (config.hooks?.reportable && !(await config.hooks.reportable(env, r))) return false;
      const fromHook = config.hooks?.reportLabel ? reportLabel({ label: await config.hooks.reportLabel(env, r) }) : null;
      const label = fromHook ?? reportLabel({ label: r.display_name ?? null, email: r.email ?? r.account_id ?? null });
      if (!(await reportConnectionState(env, key, { connected: true, label }, logLabel))) return false;
      await store.put(marker, '1');
      return true;
    } catch (err) {
      console.warn(`${logLabel} first state report for ${key} failed: ${errMessage(err)}`);
      return false;
    }
  }

  /**
   * Report every connection the platform has not been told about yet. For
   * an app that moved onto this package with connections in place: call it
   * from a scheduled tick so they show in the Connections panel without a
   * reconnect. Returns how many were reported.
   */
  async function reportUnreported(env: Env, opts: { filter?: (row: ConnectionRow) => boolean } = {}): Promise<number> {
    let n = 0;
    for (const r of await rows(env).list()) if (await reportOnce(env, r.actor_key, r, opts.filter)) n += 1;
    return n;
  }

  const adminSpec = config.admin;
  const adminSuffix = adminSpec?.tokenSuffix ?? ':admin:';
  const admin: TokenSlot<Env> | null = adminSpec
    ? tokenSlot<Env>({
        name: 'admin',
        db,
        kek: config.kek,
        secretsTable: tables.secrets,
        rows: adminRows,
        prefix: (k) => `${k}${adminSuffix}`,
        provider: providerConfig,
        // The admin grant shares the person's actor key: a report would hold
        // their own triggers while their own grant still works.
        reportLost: false,
        notConnected:
          adminSpec.notConnected ??
          (() => new NotConnectedError(`No ${provider.name} admin connection is held by this caller. Call ${tools.connectAdmin} and send the admin the link it returns.`)),
        reconnectRequired:
          adminSpec.reconnectRequired ??
          ((_env, _k, reason) => new NotConnectedError(`This ${provider.name} admin authorization is no longer valid (${reason}). Call ${tools.connectAdmin} to reconnect it.`)),
        audit: (env, e) => audit(env, { kind: 'oauth', name: e.name, status: 'error', detail: e.detail, actorKey: e.actorKey }),
        leaseTable: provider.rotatesRefreshToken ? tables.lease : null,
        leaseTtlMs: provider.refreshLeaseTtlMs,
        classify: provider.classifyRefreshError,
        refreshTimeoutMs,
        logLabel,
      })
    : null;

  const pendingStore = (env: Env) => makePendingOAuthStore<PendingState>({ db: db(env), table: tables.pending, ttlMs: pendingTtlMs });
  const completions = (env: Env) => makeOAuthCompletions({ db: db(env), table: tables.completions });
  const refusals = (env: Env) => (tables.refusals ? makeOAuthRefusals<CallbackResult & { ok: false }>({ db: db(env), table: tables.refusals }) : null);

  function redirectUri(env: Env, reqUrl?: string | null): string {
    return bouncerRedirectUri(provider.id, env as BouncerEnv, reqUrl);
  }

  /**
   * Mint a pending row and the authorize URL for this actor. Shared by the
   * connect tool and an app's `/oauth/start` route. Only the csrf travels in
   * the state; who is connecting is read back from the row.
   */
  async function mintAuthorizeUrl(
    env: Env,
    actor: Actor,
    opts: { kind?: 'admin'; settings?: ConnectionSettings; reqUrl?: string | null; returnTo?: string | null } = {},
  ): Promise<MintedLink> {
    const settings = opts.settings ?? {};
    const creds = clientCreds(env, settings);
    if (!creds) throw new Error(`${logLabel} the ${provider.name} client id or secret is not configured on this install`);
    const csrf = randomHex(16);
    const iat = Date.now();
    const pkce = provider.pkce ? await newPkce() : null;
    const returnTo = opts.returnTo?.trim() || undefined;
    await pendingStore(env).store({
      csrf,
      actorPlatformUserId: actor.platformUserId ?? null,
      actorAgentId: actor.platformUserId ? null : (actor.agentId ?? null),
      iat,
      ...(opts.kind ? { kind: opts.kind } : {}),
      ...(pkce ? { codeVerifier: pkce.verifier } : {}),
      ...(Object.keys(settings).length ? { settings } : {}),
      ...(returnTo ? { returnTo } : {}),
    });
    await pendingStore(env).trimExpired().catch(() => {});
    await completions(env).trimExpired().catch(() => {});
    await refusals(env)?.trimExpired().catch(() => {});
    const url = buildAuthorizeUrl(provider, {
      clientId: creds.clientId,
      redirectUri: redirectUri(env, opts.reqUrl),
      state: authorizeState(env, csrf, iat, returnTo),
      scopes: opts.kind === 'admin' && adminSpec ? adminSpec.scopes : provider.scopes,
      settings,
      codeChallenge: pkce?.challenge,
    });
    return { url, csrf, expiresAt: iat + pendingTtlMs };
  }

  /**
   * The state on the authorize URL: the install and the csrf, plus returnTo
   * for the bouncer when there is one. A returnTo too long for the platform
   * to sign is left out of the state whole (the pending row still has it),
   * so the person lands on the install's dashboard rather than a cut URL.
   */
  function authorizeState(env: Env, csrf: string, iat: number, returnTo: string | undefined): string {
    const installId = (env as Env0).INSTALL_ID ?? 'unknown';
    if (!returnTo) return encodeState({ installId, csrf, iat });
    return encodeStateWithinEnvelope({ installId, csrf, iat, returnTo }, { installId, appSlug: config.appSlug ?? provider.id }).state;
  }

  /** Connect args shared by the connect and admin connect tools. */
  function connectArgs(args: unknown): { settings: ConnectionSettings; returnTo: string | null } | { error: string; hint?: string } {
    const a = (args ?? {}) as Record<string, unknown>;
    let settings: ConnectionSettings = {};
    if (provider.settings?.fromConnectArgs) {
      const s = provider.settings.fromConnectArgs(a);
      if ('error' in s && typeof s.error === 'string') return { error: s.error, hint: (s as { hint?: string }).hint };
      settings = s as ConnectionSettings;
    }
    const returnTo = typeof a.return_to === 'string' && a.return_to.trim() ? a.return_to.trim() : null;
    return { settings, returnTo };
  }

  /** The connect tool: `(args, env) => { ok, result: ConnectResult }`. */
  async function connect(args: unknown, env: Env): Promise<ToolAnswer<ConnectResult>> {
    const actor = parseActor(args);
    const key = actorKeyOf(actor);
    if (!actor || !key) {
      return { ok: false, error: 'no_caller_identity', hint: 'The platform did not stamp a caller on this call. Retry from an agent conversation.', status: 412 };
    }
    const parsed = connectArgs(args);
    if ('error' in parsed) return { ok: false, error: parsed.error, hint: parsed.hint, status: 400 };
    const { settings, returnTo } = parsed;
    if (!clientCreds(env, settings)) {
      return {
        ok: false,
        error: 'app_credentials_missing',
        hint: `The ${provider.name} client id and secret are publisher-provided and have not been seeded on this environment. This is a packaging problem, not something the user can fix.`,
        status: 412,
      };
    }
    const link = await mintAuthorizeUrl(env, actor, { settings, returnTo });
    if (config.hooks?.onConnectStarted) {
      await config.hooks.onConnectStarted(env, actor, key).catch((err: unknown) => {
        console.warn(`${logLabel} connect-started hook failed for ${key}: ${errMessage(err)}`);
      });
    }
    const existing = await rows(env).get(key).catch(() => null);
    const shared = isSharedAgentCaller(actor);
    return {
      ok: true,
      result: {
        authorize_url: link.url,
        expires_at: link.expiresAt,
        already_connected: !!existing,
        connected_email: existing?.email ?? null,
        connects: shared ? 'agent' : 'user',
        hint: shared ? sharedAgentConnectHint(names) : 'Send this link to the user exactly as given.',
        summary: existing
          ? `Already connected${existing.email ? ` as ${existing.email}` : ''}. Opening this link re-approves and replaces that connection, for example after a scope change or to switch accounts.`
          : `Send this link to the user. They approve at ${provider.name} and land back connected; the link works once and expires in ${ttlWords(pendingTtlMs)}, and it connects only the ${shared ? 'agent' : 'person'} it was made for.`,
      },
    };
  }

  async function readAccountSafe(env: Env, grant: AuthCodeResponse, settings: ConnectionSettings, fetchImpl?: typeof fetch): Promise<AccountInfo | null> {
    try {
      return await provider.readAccount(grant.accessToken, { env, fetch: fetchImpl ?? fetch, settings, grant });
    } catch (err) {
      console.warn(`${logLabel} reading the signed-in account after the exchange failed: ${errMessage(err)}`);
      return null;
    }
  }

  /**
   * Revoke a grant at the provider with the token `provider.revokeWith`
   * names. No such token means there is nothing left to revoke.
   */
  async function revokeGrant(
    env: Env,
    tokens: { accessToken: string | null; refreshToken: string | null },
    actorKey: string | null,
    timeoutMs: number,
    fetchImpl?: typeof fetch,
    settings: ConnectionSettings = {},
  ): Promise<RevokeOutcome | 'skipped'> {
    if (!provider.revoke) return 'skipped';
    const token = provider.revokeWith === 'refresh_token' ? tokens.refreshToken : tokens.accessToken;
    if (!token) return 'already_invalid';
    try {
      return await provider.revoke(token, { env, fetch: fetchImpl ?? fetch, settings, timeoutMs, actorKey, refreshToken: tokens.refreshToken });
    } catch {
      return 'failed';
    }
  }

  /** The admin callback when the app gives none: store a generic admin row. */
  async function defaultAdminCallback(env: Env, pending: PendingState, grant: AuthCodeResponse, deps: CallbackDeps): Promise<CallbackResult> {
    if (!admin) return { ok: false, reason: 'admin_connections_not_supported' };
    if (!pending.actorPlatformUserId) return { ok: false, reason: 'admin_connection_needs_a_person' };
    const key = `u:${pending.actorPlatformUserId}`;
    const settings = { ...(pending.settings ?? {}) };
    const account = await readAccountSafe(env, grant, settings, deps.fetchImpl);
    await admin.persistGrant(env, key, grant);
    await adminRows(env).upsert({
      actorKey: key,
      platformUserId: pending.actorPlatformUserId,
      account,
      scopesGranted: grant.scope ?? adminSpec!.scopes.join(provider.scopeSeparator ?? ' '),
      settings,
    });
    await completions(env).record(pending.csrf);
    await audit(env, { kind: 'oauth', name: `${tools.callback}`, status: 'ok', detail: JSON.stringify({ admin: true, email: account?.email ?? null }), actorKey: key });
    return { ok: true, admin: true, email: account?.email ?? null, ...(pending.returnTo ? { returnTo: pending.returnTo } : {}) };
  }

  /**
   * The OAuth callback the bouncer dispatches (`internal` in the manifest).
   * A call without a pending csrf this install minted is refused before any
   * code is exchanged. The pending row, never the state blob, says who is
   * connecting and which kind of connection it is.
   */
  async function oauthCallback(args: unknown, env: Env, deps: CallbackDeps = {}, hooks: CallbackHooks<Env> = {}): Promise<CallbackResult> {
    const afterConnect = hooks.afterConnect ?? config.hooks?.afterConnect;
    const adminCallback = hooks.adminCallback ?? adminSpec?.onCallback;
    const a = (args ?? {}) as { code?: unknown; redirectUri?: unknown; state?: unknown } & Record<string, unknown>;
    let refuse: ((r: CallbackResult & { ok: false }) => Promise<CallbackResult & { ok: false }>) | null = null;
    try {
      const stateBag = decodeOAuthState(a.state);
      const csrf = typeof stateBag?.csrf === 'string' ? stateBag.csrf : null;
      const installId = (env as Env0).INSTALL_ID;
      // Decision 0190: the inner state must name this install. The csrf
      // check below would refuse it anyway; this says why.
      if (stateBag && typeof stateBag.installId === 'string' && installId && stateBag.installId !== 'unknown' && stateBag.installId !== installId) {
        await audit(env, { kind: 'oauth', name: tools.callback, status: 'error', detail: 'invalid_oauth_state: state names another install' });
        return { ok: false, reason: 'invalid_oauth_state' };
      }
      const pending = csrf ? await pendingStore(env).consume(csrf) : null;
      if (!pending) {
        if (csrf && (await completions(env).wasRecentlyCompleted(csrf))) {
          await audit(env, { kind: 'oauth', name: tools.callback, status: 'ok', detail: 'already_connected: replay of a completed callback' });
          return { ok: false, reason: 'already_connected' };
        }
        const prior = csrf ? await refusals(env)?.recent(csrf) : null;
        if (prior) return prior;
        await audit(env, { kind: 'oauth', name: tools.callback, status: 'error', detail: 'invalid_oauth_state: csrf missing, unknown, replayed or expired' });
        return { ok: false, reason: 'invalid_oauth_state' };
      }
      const marks = refusals(env);
      refuse = async (r) => {
        if (marks) await marks.record(pending.csrf, r).catch(() => {});
        return r;
      };

      const actor: Actor = {
        ...(pending.actorPlatformUserId ? { platformUserId: pending.actorPlatformUserId } : {}),
        ...(pending.actorAgentId && !pending.actorPlatformUserId ? { agentId: pending.actorAgentId } : {}),
      };
      const key = actorKeyOf(actor);
      if (!key) {
        await audit(env, { kind: 'oauth', name: tools.callback, status: 'error', detail: 'pending_row_missing_actor' });
        return await refuse({ ok: false, reason: 'pending_row_missing_actor' });
      }
      if (typeof a.code !== 'string' || !a.code) return await refuse({ ok: false, reason: 'missing_code' });

      const settings: ConnectionSettings = { ...(pending.settings ?? {}), ...(provider.settings?.fromCallbackArgs?.(a) ?? {}) };
      const grant = await exchangeAuthCode(providerConfig(env, settings), a.code, {
        redirectUri: typeof a.redirectUri === 'string' && a.redirectUri ? a.redirectUri : redirectUri(env),
        ...(pending.codeVerifier ? { extra: { code_verifier: pending.codeVerifier } } : {}),
        ...(provider.allowNoRefreshToken ? { allowNoRefreshToken: true } : {}),
      });

      if (pending.kind === 'admin') {
        const r = adminCallback ? await adminCallback(env, pending, grant, deps) : await defaultAdminCallback(env, pending, grant, deps);
        return r.ok ? r : await refuse(r as CallbackResult & { ok: false });
      }

      const account = await readAccountSafe(env, grant, settings, deps.fetchImpl);

      if (pending.actorAgentId && !pending.actorPlatformUserId) {
        const refusal = await agentBindRefusal(env, provider.name, pending.actorAgentId, account?.email ?? null);
        if (refusal) {
          // Nothing is stored, and the grant we will not keep is revoked so
          // it does not linger in the person's connected apps.
          await revokeGrant(env, { accessToken: grant.accessToken, refreshToken: grant.refreshToken }, null, 10_000, deps.fetchImpl, settings);
          await audit(env, {
            kind: 'oauth',
            name: 'agent_bind_refused',
            status: 'error',
            detail: JSON.stringify({ agent_id: pending.actorAgentId, email: account?.email ?? null, reason: refusal }),
            actorKey: key,
          });
          return await refuse({ ok: false, reason: `agent_bind_refused: ${refusal}` });
        }
      }

      const previous = await rows(env).get(key).catch(() => null);
      const connectedAt = Date.now();
      await personal.persistGrant(env, key, grant);
      await rows(env).upsert({
        actorKey: key,
        platformUserId: pending.actorPlatformUserId,
        agentId: pending.actorAgentId,
        account,
        // The scope echo is what the person actually granted.
        scopesGranted: grant.scope ?? provider.scopes.join(provider.scopeSeparator ?? ' '),
        settings,
      });
      // As soon as the tokens are written, so a replay reads as already_connected.
      await completions(env).record(pending.csrf);
      // The person's own grant is back: lift the hold its loss opened.
      await reportConnectionRestored(env as never, key);
      if (await reportConnectionState(env, key, { connected: true, label: reportLabel(account) }, logLabel)) {
        await personal.tokenStore(env).put(`${personal.prefix(key)}${REPORTED}`, '1').catch(() => {});
      }

      const extra = (await afterConnect?.({ env, actor, actorKey: key, account, previous, grant, pending, settings, connectedAt, deps })) || {};
      await audit(env, {
        kind: 'oauth',
        name: tools.callback,
        status: 'ok',
        detail: JSON.stringify({ email: account?.email ?? null, ...(extra.auditDetail ?? {}) }),
        actorKey: key,
      });
      return {
        ok: true,
        email: account?.email ?? null,
        account_id: account?.id ?? null,
        ...(pending.returnTo ? { returnTo: pending.returnTo } : {}),
        ...(extra.result ?? {}),
      };
    } catch (err) {
      const reason = errMessage(err);
      await audit(env, { kind: 'oauth', name: tools.callback, status: 'error', detail: reason });
      return refuse ? await refuse({ ok: false, reason }) : { ok: false, reason };
    }
  }

  /**
   * Disconnect ONE actor key's personal connection: refresh a stale token
   * (revoking an expired one revokes nothing), revoke at the provider,
   * delete the sealed tokens and the row, report the state. Never touches
   * anyone else's connection. Idempotent.
   */
  async function disconnectActor(env: Env, key: string, opts: DisconnectOptions = {}): Promise<DisconnectOutcome> {
    return disconnectSlot(env, key, personal, rows(env), true, opts);
  }

  async function disconnectAdmin(env: Env, key: string, opts: DisconnectOptions = {}): Promise<DisconnectOutcome> {
    if (!admin) return { row: null, outcome: 'skipped', kept: false };
    return disconnectSlot(env, key, admin, adminRows(env), false, opts, adminSpec?.isNotConnected);
  }

  async function disconnectSlot(
    env: Env,
    key: string,
    slot: TokenSlot<Env>,
    slotRows: ConnectionRows,
    report: boolean,
    opts: DisconnectOptions,
    gone: (err: unknown) => boolean = isNotConnectedError,
  ): Promise<DisconnectOutcome> {
    const row = await slotRows.get(key);
    if (!row) {
      await slot.deleteTokens(env, key);
      return { row, outcome: 'skipped', kept: false };
    }
    let outcome: RevokeOutcome | 'skipped' = 'skipped';
    if (provider.revoke) {
      try {
        const settings = parseSettings(row.settings);
        const revokeTimeoutMs = opts.revokeTimeoutMs ?? 10_000;
        const refreshToken = await slot.tokenStore(env).get(`${slot.prefix(key)}${REFRESH}`);
        if (provider.revokeWith === 'refresh_token') {
          // Revoking by refresh token needs no refresh first.
          outcome = await revokeGrant(env, { accessToken: null, refreshToken }, key, revokeTimeoutMs, opts.fetchImpl, settings);
        } else {
          const fresh = await slot.getAccessToken(env, key, { timeoutMs: opts.refreshTimeoutMs ?? 8_000 });
          // Read again: a rotating provider replaced it in that refresh.
          const current = await slot.tokenStore(env).get(`${slot.prefix(key)}${REFRESH}`);
          outcome = await revokeGrant(env, { accessToken: fresh.accessToken, refreshToken: current ?? refreshToken }, key, revokeTimeoutMs, opts.fetchImpl, settings);
        }
      } catch (err) {
        // A refresh refused for good means the grant is already gone: the end state a revoke wants.
        outcome = gone(err) ? 'already_invalid' : 'failed';
      }
    }
    if (outcome === 'failed' && opts.keepOnFailedRevoke) return { row, outcome, kept: true };
    await slot.deleteTokens(env, key);
    await slotRows.delete(key);
    if (report) await reportConnectionState(env, key, { connected: false }, logLabel);
    return { row, outcome, kept: false };
  }

  /** The disconnect tool, for an `actorTool`: `(env, actor) => result`. */
  async function disconnect(env: Env, actor: Actor) {
    const key = actorKeyOf(actor)!;
    const r = await disconnectActor(env, key);
    if (!r.row) return { disconnected: true, was_connected: false, summary: `There was no ${provider.name} connection to remove.` };
    await audit(env, { kind: 'tool', name: tools.disconnect, status: r.outcome === 'failed' ? 'error' : 'ok', detail: JSON.stringify({ email: r.row.email ?? null, revoke: r.outcome }), actorKey: key });
    const revoked = r.outcome === 'revoked' || r.outcome === 'already_invalid';
    return {
      disconnected: true,
      was_connected: true,
      email: r.row.email ?? null,
      revoked_at_provider: revoked,
      revoke_outcome: r.outcome,
      summary:
        revoked || r.outcome === 'skipped'
          ? `Disconnected ${r.row.email ?? `the ${provider.name} account`}${revoked ? ` and revoked the app's access at ${provider.name}` : ''}.`
          : `Disconnected ${r.row.email ?? `the ${provider.name} account`} here, but ${provider.name} did not confirm the revoke; the user can remove the app in their ${provider.name} connected-apps settings.`,
    };
  }

  /** The status tool, for an `actorTool`. `verify` reads the account live. */
  async function status(env: Env, actor: Actor, args?: { verify?: boolean }) {
    const key = actorKeyOf(actor)!;
    const row = await rows(env).get(key);
    if (!row || (!(await personal.hasRefreshToken(env, key)) && (await personal.tokenExpiry(env, key)) !== 'never')) {
      return { connected: false, summary: `Not connected. Call ${tools.connect} and send the user the link it returns.` };
    }
    await reportOnce(env, key, row);
    const granted = (row.scopes_granted ?? '').split(/\s+/).filter(Boolean);
    const out: Record<string, unknown> = {
      connected: true,
      email: row.email ?? null,
      display_name: row.display_name ?? null,
      account_id: row.account_id ?? null,
      ...(settingsColumn ? { settings: parseSettings(row.settings) } : {}),
      scopes_granted: granted,
      missing_scopes: provider.scopes.filter((s) => !granted.includes(s)),
      connected_at: new Date(row.created_at).toISOString(),
      last_refresh_at: row.last_refresh_at ? new Date(row.last_refresh_at).toISOString() : null,
      last_refresh_error: row.last_refresh_error,
    };
    if (args?.verify) {
      try {
        const fresh = await personal.getAccessToken(env, key);
        const acct = await provider.readAccount(fresh.accessToken, { env, fetch, settings: parseSettings(row.settings) });
        out.verified = true;
        out.email = acct.email ?? out.email;
      } catch (err) {
        if (!isNotConnectedError(err)) throw err;
        return { connected: false, email: row.email ?? null, reason: errMessage(err), summary: `The stored ${provider.name} authorization no longer works. Call ${tools.connect} to reconnect.` };
      }
    }
    out.summary = `Connected as ${row.email ?? row.display_name ?? `a ${provider.name} account`}.`;
    return out;
  }

  /**
   * on_actor_retired (decision 0154): the identity behind one actor key is
   * gone. Revoke and forget that key's connection (and admin connection), and
   * nothing else. A revoke the provider did not confirm keeps the row and
   * answers done:false, so the platform calls again, until delivery
   * KEEP_ON_FAILED_REVOKE_UNTIL.
   */
  async function onActorRetired(env: Env, retired: ActorRetired, opts: { revokeTimeoutMs?: number; refreshTimeoutMs?: number } = {}): Promise<ActorRetiredOutcome> {
    const key = retired.actorKey;
    const keepOnFailedRevoke = retired.attempt < KEEP_ON_FAILED_REVOKE_UNTIL;
    const t = { refreshTimeoutMs: opts.refreshTimeoutMs ?? 3_000, revokeTimeoutMs: opts.revokeTimeoutMs ?? 4_000, keepOnFailedRevoke };
    const p = await disconnectActor(env, key, t);
    const remaining: string[] = [];
    if (p.kept) remaining.push(`personal grant: ${provider.name} did not confirm the revoke`);
    let adminOut: ActorRetiredOutcome['admin'];
    if (admin) {
      const ad = await disconnectAdmin(env, key, t);
      adminOut = { was_connected: !!ad.row, revoke: ad.outcome, kept: ad.kept };
      if (ad.kept) remaining.push(`admin grant: ${provider.name} did not confirm the revoke`);
    }
    const result: ActorRetiredOutcome = {
      done: remaining.length === 0,
      ...(remaining.length ? { remaining } : {}),
      actor_key: key,
      personal: { was_connected: !!p.row, revoke: p.outcome, kept: p.kept },
      ...(adminOut ? { admin: adminOut } : {}),
    };
    await audit(env, {
      kind: 'tool',
      name: 'on_actor_retired',
      status: result.done ? 'ok' : 'error',
      detail: JSON.stringify({ reason: retired.reason, attempt: retired.attempt, personal: result.personal, admin: result.admin ?? null }),
      actorKey: key,
    });
    return result;
  }

  /** The person's access token, or NotConnectedError. Never another actor's. */
  function getAccessToken(env: Env, actorOrKey: Actor | string, opts?: GetTokenOptions): Promise<FreshToken> {
    const key = typeof actorOrKey === 'string' ? actorOrKey : actorKeyOf(actorOrKey);
    if (!key) return Promise.reject(new NotConnectedError(notConnectedHint(names)));
    return personal.getAccessToken(env, key, opts);
  }

  /**
   * The admin connection background work runs on (schedules, webhooks,
   * indexing), where no caller exists: the most recently refreshed admin
   * connection, trying those with no recorded refresh failure first. One
   * that failed is still tried after them, because a transient failure (a
   * provider 5xx) is recorded too and must not park the connection until
   * someone reconnects it. Never used for an agent-facing call, which
   * resolves its own caller's connection.
   */
  async function getBackgroundAccessToken(env: Env, opts?: GetTokenOptions): Promise<FreshToken & { actorKey: string }> {
    if (!admin) throw new NotConnectedError(`${provider.name} has no admin connection kind in this app.`);
    const all = (await adminRows(env).list()).reverse();
    const list = [...all.filter((r) => !r.last_refresh_error), ...all.filter((r) => r.last_refresh_error)];
    for (const r of list) {
      try {
        return { ...(await admin.getAccessToken(env, r.actor_key, opts)), actorKey: r.actor_key };
      } catch (err) {
        if (!(adminSpec?.isNotConnected ?? isNotConnectedError)(err)) throw err;
      }
    }
    throw new NotConnectedError(`No working ${provider.name} admin connection is held on this install. Ask an admin to call ${tools.connectAdmin}.`);
  }

  /**
   * The admin connect tool, for an `actorTool`. A person only: never an
   * unbound agent. Takes the same connect args as the connect tool
   * (settings, `return_to`).
   */
  async function connectAdmin(env: Env, actor: Actor, args?: unknown) {
    if (!admin) throw new Error(`${provider.name} has no admin connection kind in this app.`);
    if (!actor.platformUserId) {
      throw new Error(`A ${provider.name} admin connection belongs to a person, so an agent that is not working for a signed-in person cannot hold one.`);
    }
    const parsed = connectArgs(args);
    if ('error' in parsed) throw new Error(parsed.hint ? `${parsed.error}: ${parsed.hint}` : parsed.error);
    const link = await mintAuthorizeUrl(env, actor, { kind: 'admin', settings: parsed.settings, returnTo: parsed.returnTo });
    const existing = await adminRows(env).get(actorKeyOf(actor)!).catch(() => null);
    return {
      authorize_url: link.url,
      expires_at: link.expiresAt,
      already_connected: !!existing,
      summary: `Send this link to the person. They must be a ${provider.name} admin; their own connection is unchanged. The link works once and expires in ${ttlWords(pendingTtlMs)}.`,
    };
  }

  return {
    config,
    provider,
    tables,
    tools,
    names,
    /** Connection rows, for the app's own reads and extra columns. */
    rows,
    adminRows,
    /** The person's own token slot. */
    personal,
    /** The admin token slot, when configured. */
    admin,
    pendingStore,
    completions,
    redirectUri,
    providerConfig,
    mintAuthorizeUrl,
    getAccessToken,
    getBackgroundAccessToken,
    disconnectActor,
    disconnectAdmin,
    reportUnreported,
    reportState: (env: Env, key: string, report: ConnectionStateReport) => reportConnectionState(env, key, report, logLabel),
    hints: {
      notConnected: notConnectedHint(names),
      connectionLost: connectionLostHint(names),
      sharedAgentConnect: sharedAgentConnectHint(names),
      connectToolDescription: connectToolDescription(names),
    },
    /** Options for app-sdk's createToolWrappers. */
    toolWrapperOptions: () => ({ notConnectedHint: notConnectedHint(names), connectionLostHint: connectionLostHint(names) }),
    /** The functions behind the tools, for apps that compose their own. */
    run: { connect, oauthCallback, status, disconnect, onActorRetired, connectAdmin },
    /**
     * Ready handlers in the wrapper's `(args, env, ctx)` convention. Spread
     * into the app's handler map; per-actor ones go through actorTool.
     */
    handlers(wrap: { actorTool: <A, R>(fn: (env: Env, actor: Actor, args: A) => Promise<R>) => (args: A, env: Env) => Promise<unknown> }) {
      const h: Record<string, (args: never, env: Env, ctx?: ExecutionContextLike) => Promise<unknown>> = {
        [tools.connect]: (args: unknown, env: Env) => connect(args, env),
        [tools.callback]: (args: unknown, env: Env, ctx?: ExecutionContextLike) =>
          oauthCallback(args, env, { waitUntil: ctx && typeof ctx.waitUntil === 'function' ? (p) => ctx.waitUntil(p) : undefined }),
        [tools.status]: wrap.actorTool((env: Env, actor: Actor, args: { verify?: boolean }) => status(env, actor, args)) as never,
        [tools.disconnect]: wrap.actorTool((env: Env, actor: Actor) => disconnect(env, actor)) as never,
        on_actor_retired: (args: unknown, env: Env) => onActorRetired(env, parseActorRetiredArgs(args)),
      };
      if (admin) h[tools.connectAdmin] = wrap.actorTool((env: Env, actor: Actor, args: unknown) => connectAdmin(env, actor, args)) as never;
      return h;
    },
  };
}

export type ActorConnections<Env extends object> = ReturnType<typeof createActorConnections<Env>>;
