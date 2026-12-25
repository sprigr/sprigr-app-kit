/**
 * @sprigr/apps-app-sdk
 *
 * Shared types and helpers for marketplace-app handlers in this repo.
 */

export { constantTimeEqual, hmacSha256Hex, randomHex } from './crypto';
export { encodeState, decodeState, encodeStateWithinEnvelope, oauthStateEnvelopeOverhead, OAUTH_STATE_ENVELOPE_MAX_CHARS } from './state';
export type { OAuthState, EncodeStateWithinEnvelopeOptions, EncodedStateWithinEnvelope } from './state';
export { fetchWithRetry, FetchDeadlineError, isFetchDeadlineError } from './fetch';
export type { FetchWithRetryOptions } from './fetch';
export { invokeWithBusyRetry, isPlatformBusyError, PLATFORM_D1_EXPORT_BUSY_CODE } from './invoke-retry';
export type { InvokeWithBusyRetryOptions, SprigrInvokeEnv, SprigrInvokeOptions } from './invoke-retry';
export {
  bytesToBase64,
  base64ToBytes,
  fetchFileBytes,
  fetchFileAsBase64,
  assertFetchableFileUrl,
  FileUrlRefusedError,
  DEFAULT_MAX_FILE_BYTES,
  MAX_FILE_REDIRECTS,
} from './file';
export type { FetchFileResult, FetchFileOptions, AllowedFileHosts, FileUrlRefusal } from './file';
export { readBodyCapped, BodyTooLargeError } from './read-body-capped';
export {
  resolveFileRef,
  readFileRef,
  openFileRef,
  FileRefError,
  SPRIGR_FILE_HOSTS,
  DEFAULT_FILE_READ_TIMEOUT_MS,
  WORKSPACE_FILE_HOW_TO,
  FILE_REF_SOURCES_HELP,
} from './file-ref';
export type {
  FileRef,
  FileRefErrorCode,
  ResolveFileRefOptions,
  ResolvedFileRef,
  FileRefEnv,
  ReadFileRefOptions,
  FileRefContent,
  FileRefStream,
  FileRefVia,
} from './file-ref';
export {
  resolvePlatformWebhookBase,
  buildMarketplaceWebhookUrl,
  isStagingHost,
  resolveOAuthBouncerBase,
  resolveOAuthBouncerCallbackUrl,
  publicBaseUrl,
} from './platform-host';
export type { PlatformHostEnv, OAuthBouncerSignals, PublicBaseUrlEnv } from './platform-host';
export {
  emitMarketplaceEvent,
  createMarketplaceEmitter,
  canEmit,
  withSprigrEmitFallback,
  resolveInstallBridge,
  describeMissingBridge,
  installTokenPost,
  overlaySprigr,
  DEFAULT_EMIT_TIMEOUT_MS,
} from './wfp-bridge';
export type {
  EmitResult,
  EmitSettled,
  EmitTransport,
  EmitMarketplaceEventOptions,
  InstallBridge,
  WfpBridgeEnv,
  WfpEmitReply,
} from './wfp-bridge';
export {
  logToPlatform,
  logQuietly,
  withSprigrLogFallback,
  canLog,
  validateLogEntry,
  validateLogEntries,
  SprigrLogValidationError,
  SPRIGR_LOG_LEVELS,
  SPRIGR_LOG_LIMITS,
  DEFAULT_LOG_TIMEOUT_MS,
} from './platform-log';
export type {
  SprigrLogLevel,
  SprigrLogEntry,
  SprigrLogResult,
  SprigrLogFn,
  LogToPlatformOptions,
} from './platform-log';
export {
  reportToPlatform,
  canReport,
  SPRIGR_REPORT_SEVERITIES,
  SPRIGR_REPORT_LIMITS,
  DEFAULT_REPORT_TIMEOUT_MS,
} from './platform-report';
export type {
  SprigrReportSeverity,
  SprigrReportInput,
  SprigrReportResult,
  SprigrReportFn,
  ReportToPlatformOptions,
} from './platform-report';
export {
  partialUpdateData,
  canPartialUpdate,
  buildPartialUpdateBody,
  SprigrDataValidationError,
  DATA_PARTIAL_UPDATE_PATH,
  SPRIGR_DATA_MAX_OBJECTS_PER_CALL,
} from './platform-data';
export type {
  SprigrDataPatch,
  SprigrDataPartialUpdateBody,
  PartialUpdateDataOptions,
} from './platform-data';
export { parseActor, actorKey, ownerFromActorKey, CALLER_SURFACES, PERSON_SOURCES } from './actor';
export type { Actor, InboxOwner, CallerSurface, PersonSource } from './actor';
export { refuseUnlessConnectionAdminActor, gateConnectionAdminTools, CONNECTION_ADMIN_ROLES } from './connection-admin';
export type { ConnectionAdminRefusal } from './connection-admin';
export {
  resolveViewerContext,
  resolveViewerUserId,
  verifyViewerToken,
  VIEWER_CONTEXT_HEADER,
  VIEWER_PLATFORM_USER_ID_HEADER,
  VIEWER_USER_ID_HEADER,
  VIEWER_ROLE_HEADER,
  VIEWER_ANONYMOUS,
} from './viewer';
export type {
  ViewerContext,
  ViewerEnv,
  ResolveViewerOptions,
  ViewerContextFailure,
  ViewerContextVerification,
} from './viewer';
export { isCrossOriginWrite, crossOriginWriteSource } from './same-origin';
export type { CrossOriginWriteSource } from './same-origin';
export {
  tool,
  actorTool,
  createToolWrappers,
  NotConnectedError,
  isNotConnectedError,
} from './tool-wrappers';
export type { ToolResult, ToolWrapperOptions } from './tool-wrappers';
export { isAppCredentialsRejectedError, isConnectionLostError, reportConnectionLost, reportConnectionRestored } from './connection-lost';
export type { SprigrConnectApi } from './connection-lost';
export { reportConnectionState } from './connection-state';
export type { ConnectionState, ReportConnectionStateOptions } from './connection-state';
export {
  actorRetiredHook,
  parseActorRetiredArgs,
  ACTOR_RETIRED_HOOK_TOOL,
  ACTOR_RETIRE_REASONS,
} from './lifecycle';
export type {
  ActorRetired,
  ActorRetiredHookBody,
  ActorRetiredResult,
  ActorRetireReason,
} from './lifecycle';
export {
  putAppFile,
  putAppFileStream,
  appFileUrl,
  getAppFile,
  listAppFiles,
  deleteAppFile,
} from './app-files';
export type {
  AppFilesEnv,
  AppFilesCallOptions,
  PutAppFileArgs,
  PutAppFileResult,
  PutAppFileStreamArgs,
  AppFileUrlArgs,
  AppFileUrlResult,
  GetAppFileResult,
  AppFileListItem,
} from './app-files';

/**
 * Identifies the upstream third-party integration that sourced a
 * bridged marketplace event. Apps that wrap a provider webhook
 * (Shopify orders, Procore RFI updates, ...) stamp this on each
 * emit so subscribers can call write-backs through the platform's
 * per-integration forwarder.
 *
 * Mirrors the platform-side `MarketplaceEventSourceIntegration`
 * type in the Sprigr platform source. Keep
 * the field set + nullability in sync — the queue-consumer's
 * marketplace-event-handler reads these unconditionally on the
 * dispatch path, so a missing `integrationId` or `integrationType`
 * is a hard error (400 from /internal/wfp/emit).
 */
export interface MarketplaceEventSourceIntegration {
  /** Stable identifier for the source integration. For marketplace-
   *  bridged events, this is typically the source app's INSTALL_ID. */
  integrationId: string;
  /** Integration type / slug (e.g. 'shopify'). Matches the manifest's
   *  `integration_dependencies[].integration_type` so the platform
   *  forwarder can route write-backs by type. */
  integrationType: string;
  /** Optional human-friendly identifier (e.g. Shopify shop domain
   *  `brand-a.myshopify.com`). Useful for app-side logging / display;
   *  use `integrationId` for routing. */
  shopDomain?: string;
  /** Opaque service key the marketplace app supplied when it
   *  registered a FulfillmentService (or equivalent per-resource
   *  partition). Set ONLY when the event is scoped to one
   *  registration; absent for shop-wide events. */
  fulfillmentServiceKey?: string;
}

/**
 * Optional metadata forwarded with `env.SPRIGR.emit`. The platform-
 * side `/internal/wfp/emit` endpoint passes each field through to
 * `emitMarketplaceEvent`.
 */
export interface MarketplaceEventEmitOpts {
  /** Stable identifier for the source integration; see
   *  MarketplaceEventSourceIntegration. */
  sourceIntegration?: MarketplaceEventSourceIntegration;
  /** Pin delivery to a single install in the receiving tenant.
   *  Omit for broadcast (the default). */
  targetAppInstallationId?: string;
  /** Provider-stable id for this event (e.g. the webhook delivery id). The
   *  platform drops a repeat of the same `dedupId` from the same install to the
   *  same target within 48 h of the first queued emit, answering
   *  `{ queued: true, settled: 'deduped', eventId: <first emit's id> }`. A failed
   *  emit is not remembered, so retrying it is safe. A value that is not a
   *  non-empty string of at most 512 chars is ignored. Two copies emitted within
   *  about a second can both pass (the store is eventually consistent). */
  dedupId?: string;
}

/**
 * Options for `env.SPRIGR.data.search`. Mirrors the platform's
 * /internal/wfp/data/search body (the platform provisioning worker). All fields optional; an
 * empty call returns the first page of everything.
 */
export interface SprigrDataSearchOpts {
  /** Full-text query. Combine with `semantic: true` for hybrid search. */
  query?: string;
  /** Facet filter string, e.g. 'status:active,type:customer'. */
  filters?: string;
  /** Hybrid keyword + vector search. Best for fuzzy human references. */
  semantic?: boolean;
  /** Sort expression, e.g. 'updatedAt:desc'. */
  sortBy?: string;
  /** Facet names to count in the response. */
  facets?: string[];
  /** Restrict returned fields to keep responses lean. */
  attributesToRetrieve?: string[];
  /** Zero-based page. Default 0. */
  page?: number;
  /** Results per page. Default 20, platform-clamped to 100. */
  hitsPerPage?: number;
  /**
   * LOGICAL index name — a key of the manifest's `data_indexes` map.
   * Required for apps that declare `data_indexes` (the platform rejects a
   * call without it, naming the declared indexes); must be OMITTED for
   * legacy single-`data_index` apps. An undeclared name is rejected with
   * `unknown_data_index`, never auto-created.
   */
  index?: string;
  /**
   * Explicit shard subset for a sharded logical index: `['2026']` for
   * `shard_by: 'year'`, `['2026-05', '2026-06']` for `'month'`. Omit to
   * search every existing shard (newest first). Narrowing here is also the
   * escape hatch when merged pagination hits the per-shard page cap.
   */
  shards?: string[];
  /**
   * Server-side aggregations computed over ALL matching docs (not just the
   * returned page). On a sharded logical index the platform merges shard
   * results exactly (sum/count add, min/max take extremes, avg re-derives
   * count-weighted).
   */
  aggregations?: SprigrDataAggregationSpec[];
}

/** One server-side aggregation. Wire fields are snake_case (platform decision 0013). */
export interface SprigrDataAggregationSpec {
  /** Response key for this aggregation's result block. */
  name: string;
  /** Fold operation. `count` ignores `field`. */
  op: 'sum' | 'avg' | 'min' | 'max' | 'count';
  /** Numeric field to fold. Required for sum/avg/min/max. */
  field?: string;
  /** Bucket by this field; omit for one whole-result-set value. */
  group_by?: string;
}

/** One aggregation result cell: the op value plus (for non-count ops) the numeric-value count. */
export interface SprigrDataAggregationCell {
  sum?: number | null;
  avg?: number | null;
  min?: number | null;
  max?: number | null;
  count?: number;
}

export interface SprigrDataAggregationResult {
  op: 'sum' | 'avg' | 'min' | 'max' | 'count';
  field: string | null;
  group_by: string | null;
  /** Present for ungrouped specs. */
  value?: SprigrDataAggregationCell;
  /** Present for grouped specs: bucket value -> cell. */
  groups?: Record<string, SprigrDataAggregationCell>;
}

export interface SprigrDataSearchResult {
  ok: boolean;
  hits: Array<{ objectID: string; [key: string]: unknown }>;
  nbHits: number;
  page: number;
  facetCounts?: Record<string, Record<string, number>>;
  /** Present when the request carried `aggregations`. */
  aggregations?: Record<string, SprigrDataAggregationResult>;
  /**
   * The logical index name for multi-index apps, else the physical index
   * that was queried (informational).
   */
  index: string;
  /** Multi-index apps: the physical index/shard names this read covered. */
  physical_indexes?: string[];
  /**
   * Filter attributes the engine ignored because the index has not taken them
   * as facetable yet (a sharded read gives the union). Present only when
   * something was dropped. A non-empty list means this answer ignored part of
   * the request, not that the hits matched it.
   */
  dropped_filters?: string[];
  /** Facet attributes the engine ignored, on the same terms as `dropped_filters`. */
  dropped_facets?: string[];
}

/** Options shared by data methods that can target a logical index. */
export interface SprigrDataIndexOpts {
  /** LOGICAL index name (a `data_indexes` key). See {@link SprigrDataSearchOpts.index}. */
  index?: string;
}

/**
 * Opt-in bound for one data write (`import`, `partialUpdate`, `delete`),
 * the same knob `data.search` takes (sprigr/sprigr-team#11950).
 */
export interface SprigrDataWriteTimeoutOpts {
  /**
   * Abort the call after this many ms and throw a named error
   * (`data_import_timeout`, `data_partial_update_timeout`,
   * `data_delete_timeout`) whose message names the index. Omit it and the
   * call is unbounded as before (`import` keeps the platform's 100 s
   * backstop). The abort is client-side only: the platform call may still
   * complete, so retry only idempotent writes. Ignored by wrapper builds
   * older than sprigr/sprigr-team#11950.
   */
  timeoutMs?: number;
}

/** Options for `env.SPRIGR.data.import`. */
export interface SprigrDataImportOpts extends SprigrDataIndexOpts, SprigrDataWriteTimeoutOpts {
  /**
   * Write to the app's reserved ACL file index
   * (`<companyId>-app-<slug>-acl-files`) instead of its data index. Every
   * object must then carry `acl_principals`, a non-empty list of valid
   * principals, or the platform rejects the WHOLE batch. Cannot be combined
   * with `index` (the platform answers 400
   * `acl_index_combination_unsupported`), and is refused for apps that
   * declare `data_indexes`. Reads of that index (`search` / `get` with
   * `withAcl`) are refused over the install bridge (403 `acl_actor_required`),
   * so they are not modelled here; `delete` and `partialUpdate` accept it.
   */
  withAcl?: boolean;
}

/** Options for `env.SPRIGR.data.partialUpdate`. */
export interface SprigrDataPartialUpdateOpts extends SprigrDataIndexOpts, SprigrDataWriteTimeoutOpts {
  /**
   * Create an object that does not exist yet from the patch alone. Default
   * `false`: a patch never creates half an object unless asked, and a
   * missing target is counted in `skippedMissing` instead of being written.
   */
  createIfNotExists?: boolean;
  /**
   * Patch rows already in the app's `-acl-files` index without rewriting
   * the rest of each row. Each object carries `objectID` plus
   * `acl_principals` (a non-empty, valid list: re-stamps who may see it)
   * and/or label fields the manifest declares in
   * `data_index.acl_patchable_fields` (for example `tags`, `properties`).
   * An object that omits `acl_principals` keeps its stored ones. `content`
   * is never patchable, and `createIfNotExists` and `index` are refused. Use
   * it when the source changes who may see an item, or only its labels,
   * without changing its content (OneDrive's delta omits sharing-only
   * changes; a Dropbox tag edit leaves the file's text as it was). The
   * re-stamp needs a platform with sprigr/sprigr-team#9843, label fields one
   * with #10371 (an older one answers `acl_partial_update_fields`: fall back
   * to a whole-row import). Older wrappers drop the flag, which
   * `partialUpdateData` detects and throws on.
   */
  withAcl?: boolean;
}

/** Reply of `env.SPRIGR.data.partialUpdate` (`POST /internal/wfp/data/partial-update`). */
export interface SprigrDataPartialUpdateResult {
  ok: true;
  /** Objects whose stored copy changed. */
  updated: number;
  /** Objects that did not exist. Only non-zero when `createIfNotExists` is false. */
  skippedMissing: number;
  /**
   * The logical index name for multi-index apps, else the physical index
   * that was patched (informational).
   */
  index: string;
  /** Multi-index apps: what was patched per physical index/shard. */
  physical_indexes?: Array<{ index: string; shard?: string; updated: number }>;
}

/**
 * The marketplace install's per-company datastore on Sprigr search,
 * injected on `env.SPRIGR` by the platform wrapper for /__sprigr/*
 * dispatch.
 *
 * Single-index apps (manifest `data_index`) get the fixed
 * `<companyId>-app-<slug>` index and never pass `index`. Multi-index apps
 * (manifest `data_indexes`, a map of logical name -> config) pass
 * `{ index: '<logical name>' }` on EVERY call; the platform derives the
 * physical name(s) server-side, including per-year/per-month shards for
 * logical indexes that declare `shard_by` + an immutable ISO-date
 * `shard_field`. Every physical index is registered with the company at
 * creation, so agents can discover it via `sprigr_list_my_indexes`.
 *
 * Intended pattern: the app syncs lean provider objects via `import`,
 * its tool handlers call `search` to resolve a fuzzy human reference
 * ("customer Joe Bloggs") to an entity ID, then fetch live detail from
 * the provider REST API by that ID. The index is a resolver, not a
 * cache of record.
 */
export interface SprigrDataApi {
  /**
   * Upsert objects into the store. Each object MUST carry a unique string
   * `objectID`. Max 1000 objects per call. Indexes are auto-created on
   * first import from the manifest settings; re-imports upsert by
   * objectID.
   *
   * Sharded logical indexes route each object by its `shard_field` date;
   * an object whose value is missing or not an ISO-8601 date string fails
   * the WHOLE batch (`shard_field_invalid`) — fix the data, don't guess.
   * The response's `physical_indexes` lists what was written per shard.
   */
  import(
    objects: Array<{ objectID: string; [key: string]: unknown }>,
    opts?: SprigrDataImportOpts,
  ): Promise<{
    ok: boolean;
    indexed: number;
    index: string;
    physical_indexes?: Array<{ index: string; shard?: string; indexed: number }>;
  }>;
  /**
   * Search the store. A never-imported index yields an empty hit list,
   * not an error. Sharded logical indexes fan out across shards and merge
   * (nbHits sums, facet counts sum, aggregations merge exactly; without
   * `sortBy`, merged hits come newest shard first).
   */
  search(opts?: SprigrDataSearchOpts): Promise<SprigrDataSearchResult>;
  /**
   * Fetch one object by objectID. `object` is null when absent. On a
   * sharded logical index the platform probes shards newest-first.
   */
  get(
    objectID: string,
    opts?: SprigrDataIndexOpts,
  ): Promise<{ ok: boolean; object: Record<string, unknown> | null; index: string }>;
  /**
   * Merge fields into existing objects without reading them first. Each
   * patch MUST carry a string `objectID`. Max 1000 objects per call, the
   * same cap as `import`. The platform deep-merges each patch onto the
   * stored object: nested objects recurse, arrays and scalars replace
   * wholesale, keys you do not send survive. `null` is a value and
   * overwrites, so strip keys you do not mean to change rather than
   * sending them as `null` or `undefined`-then-serialised.
   *
   * `createIfNotExists` defaults to `false`: a patch never creates half an
   * object unless asked, and a missing target is counted in
   * `skippedMissing`. On a hash- or date-sharded logical index every patch
   * MUST carry the `shard_field` value, or the WHOLE batch fails with
   * `shard_field_invalid`: a patch cannot be routed to its shard otherwise,
   * and the platform will not probe every shard to find it. The response's
   * `physical_indexes` lists what was patched per shard.
   *
   * `?`-optional because wrapper builds older than the platform route
   * predate it. Feature-detect, or call this package's
   * `partialUpdateData(env, objects, opts)`, which uses this member when
   * present and the install-token bridge otherwise.
   */
  partialUpdate?(
    objects: Array<{ objectID: string; [key: string]: unknown }>,
    opts?: SprigrDataPartialUpdateOpts,
  ): Promise<SprigrDataPartialUpdateResult>;
  /**
   * Delete objects by objectID (mirror maintenance for source-side
   * deletions). Idempotent: unknown ids and never-imported indexes are a
   * no-op success. On a sharded logical index the delete fans out to
   * every shard. `?`-optional because older platform wrapper builds
   * predate it — feature-detect and degrade (never delete on
   * uncertainty), per the mirror-maintenance guidance in
   * docs/platform-reference.md.
   */
  delete?(
    objectIDs: string[],
    opts?: SprigrDataIndexOpts & SprigrDataWriteTimeoutOpts & { withAcl?: boolean },
  ): Promise<{ ok: boolean; deleted: number; index: string }>;
  /**
   * List the objectIDs that start with `prefix` (non-empty, so a listing is
   * always scoped). Returns at most 50000 with `truncated: true` past that.
   * `truncated: false` is not proof of a complete listing: an index still
   * settling a recent write can omit it, so never delete on one listing alone.
   * Send `after` (`''` starts at the beginning) to page in objectID order;
   * `next_after` is then the next call's `after`, null on the last page
   * (sprigr-team#11515; absent on a platform or wrapper build without it).
   * `?`-optional for older wrapper builds; `makeDataClient` and
   * `purgeIndexByPrefix` fall back to the install-token route.
   */
  listIds?(
    prefix: string,
    opts?: SprigrDataIndexOpts & { withAcl?: boolean; after?: string },
  ): Promise<SprigrDataListIdsResult>;
  /**
   * Which of up to 100 `objectIDs` the index holds, in request order, so a
   * mirroring app can tell a new item from a changed one without listing the
   * index. IDs only, so it works on the ACL index; single indexes only.
   * `?`-optional: feature-detect, since older wrapper builds lack it.
   */
  exists?(
    objectIDs: string[],
    opts?: SprigrDataIndexOpts & { withAcl?: boolean },
  ): Promise<{ ok: boolean; existing: string[]; index: string }>;
}

/** The raw answer of {@link SprigrDataApi.listIds}; `makeDataClient` normalises it to `DataListIdsResult`. */
export interface SprigrDataListIdsResult {
  ok?: boolean;
  objectIDs: string[];
  total?: number;
  truncated: boolean;
  index?: string;
  /** Present only when the call sent `after`: the next page's `after`, or null when done. */
  next_after?: string | null;
}

/**
 * `env.SPRIGR.registerWebhookTenant(tenantId, { path? })`: for an app whose
 * manifest declares a `shared` webhook (one delivery URL fanned out per
 * tenant). Call it at connect, and idempotently on token refresh, once the
 * provider tenant id is known, so the shared receiver routes that tenant's
 * events to this install. `path` picks the shared webhook when the manifest
 * declares more than one. Throws when the manifest declares no matching
 * shared webhook. `?`-optional: feature-detect.
 */
export interface SprigrWebhookTenantApi {
  registerWebhookTenant?(tenantId: string, opts?: { path?: string }): Promise<{ ok: boolean }>;
}

/**
 * The result of {@link SprigrAssertionsApi.mint}: an audience-bound `saa5`
 * actor assertion the platform minted PER CALL from this install's token
 * (decision 0188). Send `assertion` as the named `header` on the request to
 * the audience service; `expires_at` is epoch seconds (the token lives ~120s).
 */
export interface SprigrAssertionMintResult {
  /** The signed `saa5` token. */
  assertion: string;
  /** The header name to send it under, e.g. `X-Sprigr-Actor-Assertion`. */
  header: string;
  /** Epoch seconds at which the assertion expires. */
  expires_at: number;
}

/**
 * `env.SPRIGR.assertions`: mint audience-bound actor assertions for a service
 * OUTSIDE the platform's own bridges (decision 0188). The platform signs it
 * from this install's token, naming only this install and company; every
 * verifier that does not name its own audience refuses it. Call it per
 * request, not once per tool call, because the token lives ~120s.
 *
 * Audiences are a closed set on the platform (e.g. `'gpu-broker'` for the GPU
 * broker, sprigr-team#9433); an unknown audience is refused.
 */
export interface SprigrAssertionsApi {
  /**
   * Mint an assertion bound to `audience`. Resolves to the token, the header
   * to send it under, and its expiry. Rejects if the audience is unknown or
   * the install's marketplace bindings are not configured.
   */
  mint(audience: string): Promise<SprigrAssertionMintResult>;
}

/** The `error` values {@link SprigrMeApi.signature} can resolve with. */
export type SprigrMeSignatureError = 'no_person' | 'actor_unverified' | 'invalid' | 'unavailable';

/**
 * The result of {@link SprigrMeApi.signature} (sprigr-team decision 0255).
 * `ok: true` names the person whose signature it is (`platform_user_id`, a
 * `usr_` id) and their sanitized HTML signature, or `html: null` when they set
 * none. `ok: false` is a refusal; the method never rejects.
 */
export type SprigrMeSignatureResult =
  | { ok: true; platform_user_id: string; html: string | null }
  | { ok: false; error: SprigrMeSignatureError; message: string };

/**
 * `env.SPRIGR.me`: reads about the PERSON this dispatch acts for. The platform
 * resolves the person from the signed actor assertion on the dispatch, which
 * the bridge forwards itself; nothing an app passes can name another person.
 */
export interface SprigrMeApi {
  /**
   * The acting person's Inbox email signature for `channel` (the mail channel
   * slug, e.g. `'outlook_mail'` or `'google_mail'`): their override for that
   * channel's family if they set one, else their default. Append it only when
   * `platform_user_id` owns the mailbox you are sending from (never from a
   * shared mailbox), and skip it when the body already contains it.
   * Resolves `no_person` when nobody is acting (a webhook, an agent with no
   * person behind it, a member who left). Never rejects.
   */
  signature(input: { channel: string }): Promise<SprigrMeSignatureResult>;
}

/** The `error` values {@link SprigrTeamsApi} methods can resolve with. */
export type SprigrTeamsError =
  | 'scope_not_granted'
  | 'person_mismatch'
  | 'install_not_found_or_inactive'
  | 'invalid'
  | 'unavailable';

/** One of the install company's teams. Store `id`: a slug can be renamed. */
export interface SprigrTeam {
  id: string;
  slug: string;
  name: string;
  /** People in the team; agents are not counted. */
  memberCount: number;
}

/** Result of {@link SprigrTeamsApi.list}. Never rejects. */
export type SprigrTeamsListResult =
  | { ok: true; teams: SprigrTeam[] }
  | { ok: false; error: SprigrTeamsError; message: string };

/** Result of {@link SprigrTeamsApi.mine}. Never rejects. */
export type SprigrTeamsMineResult =
  | { ok: true; teamIds: string[] }
  | { ok: false; error: SprigrTeamsError; message: string };

/**
 * `env.SPRIGR.teams` (sprigr-team#13028): the install company's teams and the
 * teams of the person asking. Needs the `teams:read` manifest scope. Treat
 * every refusal as "not a member".
 */
export interface SprigrTeamsApi {
  /** The company's teams, by name. */
  list(): Promise<SprigrTeamsListResult>;
  /**
   * The team ids of `platformUserId`, which must be the person this call is
   * signed for: the dispatch's actor (`args.actor.personId`, else the bound
   * `platformUserId`, forwarded for you), or the viewer whose raw
   * `X-Sprigr-Viewer` page token you pass as `viewerToken`. Anyone else is
   * `person_mismatch`, and so is a Home dispatch, which carries no signed
   * person. A membership change can take up to 60 seconds to show.
   */
  mine(platformUserId: string, opts?: { viewerToken?: string }): Promise<SprigrTeamsMineResult>;
}

/**
 * The body of {@link SprigrSchedulesApi.create}: exactly one of `cron` or
 * `fireAt`. Any other field is refused `unsupported_field`, and so are `tool`
 * and `args` on every task type except `app_tool`.
 */
export interface SprigrScheduleCreateRequest {
  name: string;
  cron?: string;
  /** ISO timestamp, one-shot. */
  fireAt?: string;
  /** Required for `taskType: 'message'`. */
  prompt?: string;
  /** Default: `'message'`. */
  taskType?: 'message' | 'reminder' | 'script' | 'app_tool';
  /** Default: the first active agent the install may use. */
  agentSlug?: string;
  /** Only for `taskType: 'reminder'`. */
  reminderMessage?: string;
  /** Default `'none'`; `'webchat'` is refused, an app schedule has no chat. */
  notifyChannel?: 'whatsapp' | 'telegram' | 'none';
  /** Only for `taskType: 'script'`. */
  scriptPath?: string;
  timezone?: string;
  /** Default `true`. */
  enabled?: boolean;
  /** Only for `taskType: 'app_tool'`: a tool your app's current version declares. */
  tool?: string;
  /** Only for `taskType: 'app_tool'`: the tool's args, at most 16 KB serialized. */
  args?: Record<string, unknown>;
}

/** What {@link SprigrSchedulesApi.create} resolves with. `existing: true` is
 *  the schedule already there under this name (agent and name are the key);
 *  nothing on it changed. */
export interface SprigrScheduleCreateResult {
  ok: true;
  scheduleId: string;
  agentSlug: string;
  existing: boolean;
}

/** The `err.code` values {@link SprigrSchedulesApi.create} can reject with
 *  (the last six are `app_tool` only, sprigr-team decision 0500). */
export type SprigrScheduleCreateError =
  | 'invalid_json' | 'missing_name' | 'missing_schedule' | 'ambiguous_schedule' | 'missing_prompt'
  | 'pipe_not_supported' | 'unsupported_field' | 'unsupported_task_type' | 'action_unavailable_on_scheduled_run'
  | 'scope_not_granted' | 'agent_not_found' | 'agent_not_in_install_scope' | 'no_agent'
  | 'invalid_fireAt' | 'invalid_cron' | 'cron_too_frequent' | 'schedule_limit_reached'
  | 'invalid_notify_channel' | 'no_chat_for_webchat' | 'install_not_found_or_inactive'
  | 'missing_tool' | 'unknown_tool' | 'invalid_args' | 'args_too_large'
  | 'no_person' | 'actor_unverified' | 'not_member' | 'cannot_see_install';

/** One schedule in {@link SprigrScheduleListResult}. Exactly one of `cron` or
 *  `fireAt` is set. `tool` and `args` are set only for `taskType: 'app_tool'`. */
export interface SprigrScheduleListItem {
  scheduleId: string;
  name: string;
  cron: string | null;
  fireAt: string | null;
  timezone: string | null;
  enabled: boolean;
  taskType: string;
  nextRunAt: string | null;
  agentSlug: string | null;
  tool: string | null;
  args: unknown;
  /** The person recorded as creator, or null when none was. */
  createdByPlatformUserId: string | null;
}

/** What {@link SprigrSchedulesApi.list} resolves with: the schedules this
 *  install created at runtime, oldest first. Schedules your manifest declares
 *  are not in it. */
export interface SprigrScheduleListResult {
  ok: true;
  schedules: SprigrScheduleListItem[];
}

/** What {@link SprigrSchedulesApi.delete} resolves with. */
export interface SprigrScheduleDeleteResult {
  ok: true;
  scheduleId: string;
  deleted: true;
}

/** The `err.code` values {@link SprigrSchedulesApi.delete} can reject with.
 *  `not_found` covers any id this install did not create at runtime; the
 *  last four are an `app_tool` schedule without its attended person. */
export type SprigrScheduleDeleteError =
  | 'invalid_json' | 'missing_id' | 'not_found' | 'unauthorized'
  | 'scope_not_granted' | 'install_not_found_or_inactive'
  | 'no_person' | 'actor_unverified' | 'not_member' | 'cannot_see_install';

/**
 * `env.SPRIGR.schedules` (needs the `schedules:write` manifest scope): create
 * an agent schedule at runtime. When the call runs for a signed-in person (a
 * dashboard click, or a chat turn they drive) who is a member and can see the
 * install, they are recorded as its creator; the app never names them.
 * `taskType: 'app_tool'` calls one of your own tools on each fire, as that
 * creator, with no model turn, and needs that person (sprigr-team decision
 * 0500). At most 20 per install; a cron fires at most every 15 minutes.
 * `list` and `delete` see only the schedules this install created at runtime.
 */
export interface SprigrSchedulesApi {
  /** Rejects with `err.code` (a {@link SprigrScheduleCreateError}) and `err.status`. */
  create(req: SprigrScheduleCreateRequest): Promise<SprigrScheduleCreateResult>;
  /** Rejects with `err.code` (`unauthorized`, `scope_not_granted` or `install_not_found_or_inactive`) and `err.status`. */
  list(): Promise<SprigrScheduleListResult>;
  /** Deleting an `app_tool` schedule needs the attended person, as creating it
   *  does. Rejects with `err.code` (a {@link SprigrScheduleDeleteError}) and `err.status`. */
  delete(req: { id: string }): Promise<SprigrScheduleDeleteResult>;
}

/**
 * Durable app file storage exposed on `env.SPRIGR.files` by the platform
 * wrapper (the platform build-runner). Persists bytes into the install's
 * contained R2 namespace (every key is confined server-side to
 * `_apps/{installId}/...`, so an app can only ever touch its own files) and
 * mints signed, time-limited download URLs.
 *
 * Use it to re-host an ephemeral third-party asset (e.g. a provider render
 * URL the upstream deletes after a short retention window) so the URL your
 * app hands back keeps resolving.
 *
 * Per-user storage (sprigr-team#9621): keys under the manifest's
 * `actor_scoped_storage_prefixes` are stored and resolved per CALLER by the
 * platform, from the signed actor the wrapper forwards on every call. Keep
 * using app-relative keys; never add your own owner tag. A call with no actor
 * may only `list` / `delete` there (maintenance), never read.
 *
 * This is the in-isolate bridge surface, injected on `env.SPRIGR` for
 * `/__sprigr/*` tool / webhook / event handlers. The standalone
 * `putAppFileStream` / `appFileUrl` helpers in this package call the same
 * `/internal/wfp/file/*` endpoints over HTTP for code that runs outside the
 * injected bridge (e.g. inline Next.js route handlers).
 */
export interface SprigrFilesApi {
  /**
   * Stream bytes into the app's store under `key` (app-relative; the platform
   * adds/strips the `_apps/{installId}/` prefix). A `ReadableStream` is piped
   * straight through to R2 without buffering whole in the isolate, so use it
   * for multi-MB blobs (videos, full-res photos, PDFs). Size cap: 200 MB
   * (`MAX_STREAM_PUT_BYTES` in sprigr-team `wfp-files.ts`).
   * `opts.length` declares the byte length so the platform can enforce the cap
   * before opening the write; forward it for streamed bodies, which carry no
   * Content-Length. The platform checks the cap ONLY against a declared
   * length, so always pass it (`bytes` comes back `null` when it is omitted).
   */
  putStream(
    key: string,
    body: ReadableStream | ArrayBuffer | Uint8Array | string,
    opts?: { contentType?: string; length?: number; filename?: string },
  ): Promise<{ ok: boolean; key: string; bytes: number | null; contentType: string }>;
  /**
   * Mint a signed, time-limited download URL for a previously-stored `key`.
   * `opts.expiresIn` is seconds, clamped server-side (default 24h, min 60s,
   * max ~10y). The URL expires, so re-mint on demand rather than caching it.
   */
  url(
    key: string,
    opts?: { expiresIn?: number },
  ): Promise<{ ok: boolean; url: string; expires_at: number; key: string }>;
  /**
   * Buffered put of base64 bytes (cap 10 MB); prefer `putStream` for anything
   * large. Optional: absent on wrapper builds before sprigr-team#9621, so
   * feature-detect. Throws with `err.code` / `err.status` on a refusal.
   */
  put?(
    key: string,
    base64: string,
    opts?: { contentType?: string; filename?: string },
  ): Promise<{ ok: boolean; key: string; bytes: number; contentType: string }>;
  /** Read a stored object back as base64. Throws `err.code === 'not_found'`
   *  (404) when absent. Optional: see `put`. */
  get?(key: string): Promise<{
    ok: boolean;
    key: string;
    base64: string;
    contentType: string;
    filename?: string;
    bytes: number;
  }>;
  /**
   * List stored keys under an app-relative prefix, 1000 per page; pass the
   * returned `cursor` for the next page. On a call with no actor (a schedule,
   * webhook or event handler), a prefix under `actor_scoped_storage_prefixes`
   * lists EVERY user's copies, each entry carrying an opaque `owner_ref`
   * (`owner_scope: 'all_owners'`); with `ownerless: true` it lists the copies
   * written there before the prefix was declared (`owner_scope: 'ownerless'`).
   * Optional: see `put`.
   */
  list?(
    prefix?: string,
    opts?: { cursor?: string; ownerless?: boolean },
  ): Promise<SprigrFilesListResult>;
  /**
   * Delete a stored key. On a call with no actor, a per-user key needs the
   * `owner_ref` (or `ownerless: true`) a maintenance `list` returned; on a call
   * made for a user both are ignored and that user's own copy is deleted.
   * Optional: see `put`.
   */
  delete?(key: string, opts?: { owner_ref?: string; ownerless?: boolean }): Promise<{ ok: boolean; key: string }>;
  /**
   * Delete the CALLING user's per-user files on this install: their copy of
   * every `actor_scoped_storage_prefixes` key, uploaded before this call. Use
   * it when a user disconnects. The platform resolves the user from the
   * dispatch's signed actor; the app never names one, and the answer never
   * reveals the owner. Queued, not inline: the files go within minutes, and
   * anything the user writes after the call (a reconnect) is kept. A call with
   * no actor (schedule, webhook, event) throws `err.code === 'actor_required'`
   * (403); for a retired user, sweep with the `storageOwnerRef` that
   * `on_actor_retired` passes instead. Optional: absent on wrapper builds
   * before sprigr-team#13242, so feature-detect.
   */
  purgeOwner?(): Promise<{ ok: boolean; purge_id: string }>;
}

/** One entry of `env.SPRIGR.files.list`. `owner_ref` / `ownerless` appear only
 *  on a maintenance listing of a per-user prefix (sprigr-team#9621). */
export interface SprigrFilesListItem {
  key: string;
  bytes: number;
  uploaded?: string;
  filename?: string;
  contentType?: string;
  owner_ref?: string;
  ownerless?: boolean;
}

/** Result of `env.SPRIGR.files.list`. */
export interface SprigrFilesListResult {
  ok: boolean;
  files: SprigrFilesListItem[];
  truncated: boolean;
  cursor?: string;
  owner_scope?: 'all_owners' | 'ownerless';
}

/**
 * Platform document-engine bridge types (`env.SPRIGR.files.edit` / `.create`
 * / `.job`). Canonical declaration: previously copied consumer-side into
 * microsoft-365 and google-workspace to avoid a repo-wide vendor re-sync;
 * upstreamed here once two live consumers shipped (m365 0.15/0.16,
 * google-workspace 0.4).
 */

/** Input to `env.SPRIGR.files.edit` (the platform surgical document edit bridge). */
export interface SprigrFilesEditInput {
  /** App-relative key of the source file already in app storage. */
  file_key: string;
  /** pdf runs the PyMuPDF ops engine (list_fields / fill_form / replace_text);
   *  docx/xlsx run python-docx / openpyxl; xer/pmxml/mspdi run the platform's
   *  pure-TS schedule engine in-worker (Primavera P6 / MS Project XML, no
   *  sandbox cold-start exposure). */
  format: 'docx' | 'xlsx' | 'pdf' | 'xer' | 'pmxml' | 'mspdi';
  operations: Array<Record<string, unknown>>;
  output_filename?: string;
  output_key?: string;
  allow_lossy?: boolean;
  /** Schedule formats only: write even when the FK-integrity gate finds
   *  errors (the validation result is still returned). */
  skip_validation?: boolean;
  /** Deterministic idempotency token: the platform persists the pipeline's
   *  terminal result under it, so a retry of the same logical edit after a
   *  dispatch timeout replays the finished result instead of re-running the
   *  engine. Filename-safe: ^[A-Za-z0-9_-]{8,128}$. */
  job_token?: string;
}

/** Result from `env.SPRIGR.files.edit`. */
export interface SprigrFilesEditResult {
  ok: boolean;
  out_file_key?: string;
  size?: number;
  operations_applied?: Array<Record<string, unknown>>;
  failed_operations?: Array<Record<string, unknown>>;
  warning?: string;
  error?: string;
  /** Schedule formats only: the FK-integrity result ({errorCount, warningCount, issues}). */
  validation?: Record<string, unknown>;
  /** Schedule formats only: one-line engine summary incl. matched counts. */
  summary?: string;
}

/** Input to `env.SPRIGR.files.create` (build a NEW docx/xlsx from a spec). */
export interface SprigrFilesCreateInput {
  format: 'docx' | 'xlsx';
  /** docx: content blocks (heading/paragraph/table/…). xlsx: sheet defs ({name, headers, rows, …}). */
  spec: Array<Record<string, unknown>>;
  properties?: Record<string, unknown>;
  output_filename?: string;
  output_key?: string;
  /** Same idempotency semantics as SprigrFilesEditInput.job_token. */
  job_token?: string;
}

/** Result from `env.SPRIGR.files.create`. */
export interface SprigrFilesCreateResult {
  ok: boolean;
  out_file_key?: string;
  size?: number;
  error?: string;
}

/** Result from `env.SPRIGR.files.job` (read-only job-record status). */
export interface SprigrFilesJobResult {
  ok: boolean;
  job_token: string;
  status: 'not_found' | 'running' | 'done' | 'error';
  /** True when the record is older than the platform's freshness windows
   *  (an orphaned `running` or an expired terminal record). */
  stale?: boolean;
  started_at?: number;
  finished_at?: number;
  http_status?: number;
  /** The stored edit/create response body (terminal records only). */
  result?: Record<string, unknown>;
}

/** The platform files bridge plus the document-engine methods. */
export interface SprigrFilesApiWithEdit extends SprigrFilesApi {
  edit(input: SprigrFilesEditInput): Promise<SprigrFilesEditResult>;
  create(input: SprigrFilesCreateInput): Promise<SprigrFilesCreateResult>;
  /** Optional: absent on wrapper builds older than the job-token surface;
   *  callers must feature-detect. */
  job?(jobToken: string): Promise<SprigrFilesJobResult>;
}

/** Narrow structural type for the per-install D1 binding. */
export interface D1Like {
  prepare(sql: string): D1PreparedStatementLike;
}

export interface D1PreparedStatementLike {
  bind(...args: unknown[]): D1PreparedStatementLike;
  run(): Promise<unknown>;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<{ results: T[] }>;
}

export interface WebhookArgs {
  body: string;
  signature?: string;
  headers?: Record<string, string>;
}

/**
 * The args a manifest schedule's handler receives: the dispatcher's POST
 * body, passed through by the wrapper. `deadline_at` / `dispatch_timeout_ms`
 * say when the dispatcher stops waiting; read them instead of hard-coding it.
 */
export interface ScheduleArgs {
  /** The manifest schedule's name. */
  schedule: string;
  cron?: string;
  timezone?: string;
  /** The slot this fire is for (ISO). */
  scheduled_at?: string;
  /** When the dispatcher fired it (ISO). */
  fired_at?: string;
  /** The platform's id for this fire; echo it in env.SPRIGR.log() to join the fire rows. */
  fire_id?: string;
  /** When the dispatcher stops waiting for this handler (ISO). */
  deadline_at?: string;
  dispatch_timeout_ms?: number;
  /** @deprecated Never sent by the dispatcher; use `schedule`. */
  name?: string;
}

export interface EventArgs {
  event: string;
  payload: unknown;
  eventId: string;
}

/**
 * ExecutionContext shape narrowed to what most handlers need
 * (`waitUntil` for fire-and-forget tasks). Keeps the type usable
 * without depending on @cloudflare/workers-types here.
 */
export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export type HandlerFn<TArgs, TResult> = (
  args: TArgs,
  env: Record<string, unknown>,
  ctx?: ExecutionContextLike,
) => Promise<TResult>;

// Write protection: the three tiers (confirmation policy, _approval, _undo)
// and the archive-first refusal. See README "Write protection".
export * from './write-protection/index';

// Inbox contract for mail and ticket apps (sprigr-team decision 0150).
export {
  INBOX_SEND_CONTRACT_V1,
  withSprigrInboxFallback,
  defineInboxSendHandler,
  InboxSendRefusal,
  connectComplete,
  connectDisconnect,
} from './inbox';
export type {
  InboxChannelDeclaration,
  InboxSendSupports,
  SyncedMessage,
  SyncedAttachment,
  InboxAppendRequest,
  InboxAppendResult,
  InboxFoldersRequest,
  InboxFoldersResult,
  SprigrInboxApi,
  InboxAddress,
  InboxSendV1Args,
  InboxSendV1Result,
  InboxSendConnection,
  InboxSendHandlerImpl,
  ConnectCompleteRequest,
  ConnectCompleteResult,
} from './inbox';
export {
  APP_FILES_ROOT,
  APP_OWNER_SEGMENT,
  agentFileKeyFromUrl,
  readableStoredKey,
  appKeyFromCallerKey,
  callerKeyRefusal,
} from './stored-file-keys';
export type { CallerKeyResolution } from './stored-file-keys';

export {
  makeDataClient,
  snapshotIndexIds,
  deleteSnapshotIds,
  purgeIndexByPrefix,
  DATA_DELETE_MAX_IDS,
  MAX_LIST_PAGES,
} from './data-purge';
export type {
  DataClient,
  DataIdsOpts,
  DataListIdsOpts,
  DataListIdsResult,
  DataTransport,
  IdPrefixSpec,
  IdSnapshot,
  PurgeResult,
} from './data-purge';

export { getCompanyTimezone, localDate, startOfLocalDay, addDays, companyToday } from './company';
export type { CompanyTimezoneEnv, CompanyToday, DayZoneSource } from './company';

export { emailBodyHtml, hasHtmlMarkup } from './email-body';

// sprigr-team decision 0255: the sender's Inbox signature on app-sent mail.
export { withSenderSignature } from './sender-signature';

// sprigr-app-kit#170: a dispatcher tool's manifest `dispatch` block from the action registry.
export { ACTION_DESCRIPTION_MAX_CHARS, buildDispatchManifest, buildParamsDescription, oneLineDescription } from './dispatch-manifest';
export type { DispatchActionSpec } from './dispatch-manifest';

// sprigr-apps#4001: a bounded age sweep for an app's D1 audit table.
export { pruneAuditTable } from './audit-retention';
export type { PruneAuditTableOpts, PruneAuditTableResult } from './audit-retention';

// Durable jobs (env.SPRIGR.jobs) types and liveness helper (#176).
export { jobIsLive, listedJobs, LIVE_JOB_STATUSES } from './jobs';
export type { JobDirective, JobStepArgs, SprigrJobsApi, SprigrJobsListResult, SprigrJobRecord, SprigrJobStatus } from './jobs';

// sprigr/sprigr-team#18073: the reserved `_page` key that says a list is not the whole set.
export { ListPageError, listPage, withPage } from './list-page';
export type { ListPageWire, PageInfo } from './list-page';

// sprigr-app-kit#358: wait on a queued collections ingest (task_status op).
export {
  collectionTaskStatus,
  waitForCollectionTask,
  MAX_TASK_WAIT_MS,
  DEFAULT_TASK_POLL_INTERVAL_MS,
  MIN_TASK_POLL_INTERVAL_MS,
} from './collection-task';
export type {
  CollectionTaskStatus,
  CollectionTaskStatusReply,
  CollectionIngestQueued,
  CollectionTaskArgs,
  CollectionTaskStatusOptions,
  WaitForCollectionTaskArgs,
  CollectionTaskWaitResult,
} from './collection-task';

// env.SPRIGR namespaces the platform wrapper serves (#247).
export type {
  SprigrAclApi,
  SprigrAclOwner,
  SprigrBrowserApi,
  SprigrBrowserFetchOpts,
  SprigrBrowserSessionApi,
  SprigrCollectionAggregation,
  SprigrCollectionDefineInput,
  SprigrCollectionField,
  SprigrCollectionIngestFromTableInput,
  SprigrCollectionIngestInput,
  SprigrCollectionNormalizeOp,
  SprigrCollectionPruneInput,
  SprigrCollectionPruneResult,
  SprigrCollectionQueryInput,
  SprigrCollectionReconcileInput,
  SprigrCollectionSource,
  SprigrCollectionsApi,
  SprigrConnectCheckAgentBindOpts,
  SprigrConnectCompleteInput,
  SprigrConnectDisconnectInput,
  SprigrConnectFlowApi,
  SprigrFtpApi,
  SprigrFtpUploadInput,
  SprigrHostApis,
  SprigrIntegrationsApi,
  SprigrIntegrationsInvokeInput,
  SprigrPlatformBody,
  SprigrRunWorkflow,
  SprigrRunWorkflowOpts,
  SprigrRunWorkflowResult,
  SprigrStoreApi,
  SprigrStoreCallOpts,
  SprigrStoreScope,
  SprigrUsageApi,
  SprigrUsageReportInput,
} from './sprigr-host';

// sprigr-team decision 0524: the manifest `ai` block, the models an app calls.
export { validateAi } from './ai';
export type { AiBlock } from './ai';

// sprigr-team decision 0408: the manifest `setup` block for the guided setup on Home.
export { SETUP_SLOTS, validateSetup } from './setup';
export type {
  SetupBlock, SetupConnect, SetupConnectInput, SetupConnectPage, SetupConnectTool, SetupSlot,
  SetupStarterBuild, SetupStarterQuestion, SetupStarterRoutine,
} from './setup';
