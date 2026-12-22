/**
 * The configuration an app writes once, and the shapes the factories return.
 */

import type { Actor, D1Like } from '@sprigr/apps-app-sdk';
import type { AuthCodeResponse, OAuthError } from '@sprigr/apps-oauth-utils';

/** How a revoke at the provider ended. */
export type RevokeOutcome = 'revoked' | 'already_invalid' | 'failed';

/** Per-connection settings chosen at connect time: realm, org, site, company file. */
export type ConnectionSettings = Record<string, string>;

/** Who signed in at the provider, as the app reads it with the new token. */
export interface AccountInfo {
  /** The provider's stable account id. */
  id: string | null;
  email: string | null;
  /** A display label: a name, or an org/site name for an org-shaped provider. */
  label: string | null;
  /**
   * Extra columns the app keeps on its connection row (added by the app's
   * own migration), written with the core columns on connect. Names must be
   * plain identifiers.
   */
  columns?: Record<string, string | number | null>;
}

export interface ProviderContext<Env> {
  env: Env;
  fetch: typeof fetch;
  settings: ConnectionSettings;
}

/** What `readAccount` gets besides the access token. */
export interface ReadAccountContext<Env> extends ProviderContext<Env> {
  /**
   * The grant just exchanged, on a connect only (absent on a status
   * `verify`). For a provider that names who signed in only in the token
   * response: `grant.idToken` (OpenID Connect) or `grant.fields` (the
   * response's other fields, tokens removed).
   */
  grant?: AuthCodeResponse;
}

/** What `revoke` gets besides the token it revokes. */
export interface RevokeContext<Env> extends ProviderContext<Env> {
  timeoutMs: number;
  /** The actor whose grant this is; null for a grant refused before it was stored. */
  actorKey: string | null;
  /** The stored or just-granted refresh token, when there is one. */
  refreshToken: string | null;
}

/**
 * How to read a refresh the token endpoint refused, when the default reading
 * is wrong for this provider:
 * - 'lost': the person's grant is gone; report it lost and ask them to reconnect.
 * - 'app_credentials': the app's own client id or secret is refused (AppCredentialsError).
 * - 'transient': retry later; nothing is reported.
 * - undefined: the default (oauth-utils' classification).
 */
export type RefreshVerdict = 'lost' | 'app_credentials' | 'transient' | undefined;

export interface ProviderSpec<Env> {
  /** Short id: oauth-utils' provider id and the bouncer path segment (`/<id>/oauth/callback`). */
  id: string;
  /** Human name for hints and summaries: "Dropbox". */
  name: string;
  /** The authorize endpoint, or a function of the connection settings (a per-tenant host). */
  authorizeUrl: string | ((settings: ConnectionSettings) => string);
  /** The token endpoint, or a function of the connection settings. */
  tokenUrl: string | ((settings: ConnectionSettings) => string);
  /** Scopes the per-person connect requests. Sent explicitly; an empty list sends no `scope` at all. */
  scopes: readonly string[];
  /** Joins `scopes`. Default a space. */
  scopeSeparator?: string;
  /** Send a PKCE S256 challenge and redeem with the verifier. */
  pkce?: boolean;
  /** Extra authorize parameters (`token_access_type=offline`, `prompt=consent`, `audience`). */
  authorizeParams?: Record<string, string>;
  /**
   * The client id. `settings` are the connection's (empty when there are
   * none yet), for a provider with a key pair per environment.
   */
  clientId(env: Env, settings: ConnectionSettings): string | undefined;
  /** Empty string for a public PKCE client. */
  clientSecret(env: Env, settings: ConnectionSettings): string | undefined;
  /**
   * How the client authenticates at the token endpoint: 'body' (default)
   * posts client_id and client_secret as form fields, 'basic' sends an HTTP
   * Basic header (Klaviyo, Gorgias).
   */
  tokenAuth?: 'body' | 'basic';
  /** The provider issues non-expiring access tokens and no refresh token. */
  allowNoRefreshToken?: boolean;
  /**
   * The provider rotates the refresh token on every redeem. Turns on the
   * durable cross-invocation refresh lease (needs the lease table).
   */
  rotatesRefreshToken?: boolean;
  /**
   * How long one refresh holds the durable lease, in ms (default 30 s, from
   * actor-token-refresh). A redemption that never answered keeps the lease
   * this long, so it is also the wait before a single-use refresh token is
   * tried again.
   */
  refreshLeaseTtlMs?: number;
  /**
   * Do not START a refresh with less than this many ms left before the
   * caller's `deadline` (simPRO: 5 s). A redemption cut off after a
   * single-use provider rotated loses the connection; a usable cached token
   * is served instead, else RefreshDeferredError.
   */
  minRefreshBudgetMs?: number;
  /**
   * After a redemption that got no answer (network error, abort), leave the
   * stored refresh token alone this long (simPRO: 5 min): the provider may
   * have rotated it on a reply nobody read. A usable cached token is served
   * meanwhile, else RefreshDeferredError.
   */
  unansweredRefreshCooldownMs?: number;
  /** Read the signed-in account with a fresh access token. */
  readAccount(accessToken: string, ctx: ReadAccountContext<Env>): Promise<AccountInfo>;
  /**
   * Which token `revoke` is given. 'access_token' (default): a FRESH access
   * token, refreshed first when stale, because revoking an expired token
   * revokes nothing. 'refresh_token': the stored refresh token, with no
   * refresh first (Xero, Asana revoke the grant by its refresh token).
   */
  revokeWith?: 'access_token' | 'refresh_token';
  /**
   * Revoke the grant at the provider, given the token `revokeWith` names.
   * Optional: without it a disconnect only forgets the tokens.
   */
  revoke?(token: string, ctx: RevokeContext<Env>): Promise<RevokeOutcome>;
  /**
   * Read a refused refresh the provider's own way. Atlassian answers a dead
   * refresh token with 403 `unauthorized_client`, which by default reads as
   * the app's credentials; return 'lost' for it.
   */
  classifyRefreshError?(err: OAuthError): RefreshVerdict;
  /** Per-connection settings. */
  settings?: {
    /**
     * Read and check settings from the connect tool's args, before the
     * authorize URL is built (a subdomain or region the URL depends on).
     * Return `{ error }` to refuse the connect.
     */
    fromConnectArgs?(args: Record<string, unknown>): ConnectionSettings | { error: string; hint?: string };
    /** Read settings the provider sends back on the callback (QuickBooks `realmId`). */
    fromCallbackArgs?(args: Record<string, unknown>): ConnectionSettings;
  };
}

export interface AuditEntry {
  kind: 'oauth' | 'schedule' | 'tool';
  name: string;
  status: 'ok' | 'error';
  detail?: string;
  actorKey?: string | null;
}

/** The pending row's payload. `kind` 'admin' routes the callback to the admin slot. */
export interface PendingState {
  csrf: string;
  /** OIDC sub of the person starting the flow. */
  actorPlatformUserId: string | null;
  /** Agent id when an agent with no bound person started it. */
  actorAgentId: string | null;
  iat: number;
  kind?: 'admin';
  /** PKCE verifier, when the provider uses PKCE. Never leaves this table. */
  codeVerifier?: string;
  settings?: ConnectionSettings;
  /** Where the bouncer sends the person after the callback; also in the state. */
  returnTo?: string;
}

export interface TableNames {
  /** One row per connected actor. */
  connections: string;
  /** Sealed token values (`@sprigr/apps-d1-kv` token store shape). */
  secrets: string;
  pending: string;
  completions: string;
  /** Refusal markers. Optional: without it a reload of a refused callback reads as invalid state. */
  refusals?: string | null;
  /** Durable refresh lease. Used only when `rotatesRefreshToken`. */
  lease?: string | null;
  /** The admin slot's rows. Used only with `admin`. */
  adminConnections?: string;
}

export interface CallbackDeps {
  fetchImpl?: typeof fetch;
  waitUntil?: (p: Promise<unknown>) => void;
}

export interface ConnectedEvent<Env> {
  env: Env;
  actor: Actor;
  actorKey: string;
  account: AccountInfo | null;
  /** The actor's row before this connect, for an account-switch check. */
  previous: ConnectionRow | null;
  grant: AuthCodeResponse;
  pending: PendingState;
  settings: ConnectionSettings;
  /** Epoch ms when the grant was written. */
  connectedAt: number;
  deps: CallbackDeps;
}

export interface AdminSlotSpec<Env> {
  /** Scopes the admin connect requests instead of `provider.scopes`. */
  scopes: readonly string[];
  /** Token key prefix after the actor key. Default `:admin:`. */
  tokenSuffix?: string;
  /**
   * The admin callback. Without it the package checks nothing beyond the
   * pending row, reads the account and stores a generic admin row.
   * With it, the app does everything after the code exchange (prove the
   * grant is an admin grant, store its own row) and uses the slot's
   * `persistGrant` for the tokens.
   */
  onCallback?(env: Env, pending: PendingState, grant: AuthCodeResponse, deps: CallbackDeps): Promise<CallbackResult>;
  /** The error for a caller holding no admin connection. Default a NotConnectedError naming the admin connect tool. */
  notConnected?(env: Env, actorKey: string): Error | Promise<Error>;
  /** The error when the provider refuses the admin grant for good. */
  reconnectRequired?(env: Env, actorKey: string, reason: string): Error;
  /** True for the two errors above, so a disconnect reads them as "already gone". Default isNotConnectedError. */
  isNotConnected?(err: unknown): boolean;
}

export interface ActorConnectionsConfig<Env> {
  provider: ProviderSpec<Env>;
  /** Table prefix (`dropbox` gives `dropbox_connections`). Default the provider id. */
  tablePrefix?: string;
  /** Override any table name; the rest follow `tablePrefix`. */
  tables?: Partial<TableNames>;
  /** The install database. Default `env.DB`. */
  db?(env: Env): D1Like;
  /** The app's marketplace slug, signed into the state envelope. Default the provider id. */
  appSlug?: string;
  /** The install's token KEK. A missing key refuses writes rather than storing cleartext. */
  kek(env: Env): string | undefined;
  /** Tool names, for hints and audit rows. Defaults `<id>_connect` and so on. */
  tools?: { connect?: string; disconnect?: string; status?: string; callback?: string; connectAdmin?: string };
  /** How long a minted link works. Default one hour. */
  pendingTtlMs?: number;
  /** Bound on one refresh round trip, as the caller's wait. Default 20 s. */
  refreshTimeoutMs?: number;
  /** Durable lifecycle audit. Never per call. Optional. */
  audit?(env: Env, entry: AuditEntry): Promise<void>;
  /** Log label. Default `[<id>]`. */
  logLabel?: string;
  admin?: AdminSlotSpec<Env>;
  hooks?: {
    /** After the connect tool minted a link, before it answers. Never throws out. */
    onConnectStarted?(env: Env, actor: Actor, actorKey: string): Promise<unknown>;
    /**
     * After the grant and row are stored and the completion recorded.
     * Return extra result fields and extra audit detail.
     */
    afterConnect?(event: ConnectedEvent<Env>): Promise<{ result?: Record<string, unknown>; auditDetail?: Record<string, unknown> } | void>;
    /** After every successful refresh of a personal token. Best-effort. */
    onRefreshed?(env: Env, actorKey: string, accessToken: string): Promise<unknown>;
    /**
     * Whether a connection made before the app moved onto this package may
     * be reported as connected (simPRO: not marked revoked in its own
     * column). On top of the default test: a refresh token is stored (or
     * the access token never expires) and no refresh has failed since the
     * last success. A row
     * this refuses is not marked, so it is reported once it recovers.
     */
    reportable?(env: Env, row: ConnectionRow): boolean | Promise<boolean>;
    /** The label such a connection is reported with. Null, or no hook: display_name, email, then account_id. */
    reportLabel?(env: Env, row: ConnectionRow): string | null | Promise<string | null>;
  };
}

export interface ConnectionRow {
  actor_key: string;
  sprigr_user_id?: string | null;
  sprigr_agent_id?: string | null;
  account_id?: string | null;
  email?: string | null;
  display_name?: string | null;
  /** JSON object, only on tables with a settings column. */
  settings?: string | null;
  scopes_granted?: string | null;
  created_at: number;
  updated_at: number;
  last_refresh_at: number | null;
  last_refresh_error: string | null;
  last_refresh_failed_at: number | null;
  [column: string]: unknown;
}

export type CallbackResult = { ok: true; [k: string]: unknown } | { ok: false; reason: string; [k: string]: unknown };

export type ToolAnswer<R> = { ok: true; result: R } | { ok: false; error: string; hint?: string; status?: number; scope?: 'actor' };
