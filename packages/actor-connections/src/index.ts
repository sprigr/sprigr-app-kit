/**
 * @sprigr/apps-actor-connections
 *
 * Per-person (and per-agent) OAuth connections for a Sprigr app, from one
 * provider config: the connect tool, the bouncer callback (single-use csrf,
 * agent-bind gate, completion and refusal markers), sealed per-actor tokens
 * with refresh, status, disconnect, on_actor_retired, and an optional admin
 * connection for background work. See README.md.
 */

export { createActorConnections, DEFAULT_PENDING_TTL_MS, KEEP_ON_FAILED_REVOKE_UNTIL } from './connections';
export type { ActorConnections, CallbackHooks, ConnectResult, MintedLink, DisconnectOutcome, DisconnectOptions, ActorRetiredOutcome } from './connections';

export { tokenSlot, AppCredentialsError, isAppCredentialsError, appCredentialsOr, withoutLatchKey, RefreshDeferredError, isRefreshDeferredError, REFRESH_TIMEOUT_MS, TOKEN_FIELDS } from './tokens';
export type { TokenSlot, TokenSlotSpec, FreshToken, GetTokenOptions } from './tokens';

export { connectionRows, parseSettings, REFRESH_ERROR_MAX_CHARS } from './store';
export type { ConnectionRows, UpsertConnection } from './store';

export { migrationSql, tableNames } from './sql';
export type { MigrationSqlOptions } from './sql';

export {
  bouncerRedirectUri,
  buildAuthorizeUrl,
  bearerRevoker,
  newPkce,
  isSharedAgentCaller,
  agentBindRefusal,
  reportConnectionState,
  reportLabel,
  REPORT_LABEL_MAX,
  connectBridge,
} from './oauth';
export type { BouncerEnv, AuthorizeUrlArgs, ConnectBridge, ConnectionStateReport } from './oauth';

export { connectToolDescription, notConnectedHint, connectionLostHint, sharedAgentConnectHint, reconnectRequiredMessage } from './hints';
export type { HintNames } from './hints';

export type {
  AccountInfo,
  ActorConnectionsConfig,
  AdminSlotSpec,
  AuditEntry,
  CallbackDeps,
  CallbackResult,
  ConnectedEvent,
  ConnectionRow,
  ConnectionSettings,
  PendingState,
  ProviderContext,
  ProviderSpec,
  ReadAccountContext,
  RefreshVerdict,
  RevokeContext,
  RevokeOutcome,
  TableNames,
  ToolAnswer,
} from './types';
