# @sprigr/apps-app-sdk

Shared handler types + helpers for Sprigr marketplace apps.

```bash
npm install @sprigr/apps-app-sdk
```

## Talking to the platform

The runtime injects the `env.SPRIGR` host object **only on `/__sprigr/*` dispatch paths** (tool, schedule, event and platform-webhook handlers). Inline Next.js route handlers never get it, so an app that receives its provider webhook on an inline route has no working `env.SPRIGR` on the path that matters most.

- `emitMarketplaceEvent(env, event, payload, opts?)` — emit from either context. Uses the injected binding when present, the install-token bridge (`POST ${SPRIGR_PLATFORM_BASE}/internal/wfp/emit`) otherwise. Never throws, so a webhook ack is never at risk; times out after 5s. Returns `{ emitted, via: 'binding' | 'http' | 'none', eventId?, error? }` — record `via` in your audit row.
- `createMarketplaceEmitter(integrationType, defaults?)` — pre-bind an app's integration type so call sites pass only what varies; `sourceIntegration` is built per call from `env.INSTALL_ID`.
- `canEmit(env)` — whether an emit could reach the platform by either transport. Gate work that only exists to feed an emit on this, not on `env.SPRIGR?.emit`.
- `withSprigrEmitFallback(env)` — repair `env.SPRIGR.emit` once and leave existing call sites untouched. Matches the host object's contract (resolves `{ ok, eventId, queued }`, throws on non-2xx).
- `logToPlatform(env, entry | entry[], opts?)`: durable app logging from either context (`env.SPRIGR.log` on dispatch, `POST ${SPRIGR_PLATFORM_BASE}/internal/wfp/log` from an inline route). Rows land in the platform's `system_logs` Analytics Engine dataset (90-day retention, scoped to the install's company, category prefixed with the app slug), so use it instead of a per-webhook or per-tick audit row in your D1: D1 bills every row written, AE does not. Validation throws synchronously on a cap violation (summary 256, detail 4096, metadata JSON 3840, category 64 matching `[A-Za-z0-9._:-]`, 50 entries per call; nothing is ever truncated); after that the promise never rejects and resolves `{ ok: true, written }` or `{ ok: false, error, status?, detail? }`. Pass `{ waitUntil: ctx.waitUntil.bind(ctx) }` on an inline route so the send outlives the response. `withSprigrLogFallback(env, opts?)` installs `env.SPRIGR.log` once for many call sites; `canLog(env)` gates work whose only purpose is a log row; the `SprigrLogEntry` / `SprigrLogFn` types let your env interface declare the host member. `logQuietly(env, entry | entry[], { label?, ...opts })` is the form for a routine success line that must never fail the work it describes: it never throws or rejects, resolves a cap violation as `{ ok: false, error: 'invalid_entry' }`, and warns once (naming the category) on any failed result, so an app needs no try/catch wrapper of its own (0.52.0, sprigr-app-kit#202).
- `partialUpdateData(env, objects, opts?)`: merge fields into objects already in the app's data index without reading them first (`env.SPRIGR.data.partialUpdate` on dispatch, `POST ${SPRIGR_PLATFORM_BASE}/internal/wfp/data/partial-update` from an inline route). Deep merge: nested objects recurse, arrays and scalars replace wholesale, absent keys survive, `null` overwrites. `createIfNotExists` defaults to `false`; on a sharded logical index every patch must carry the `shard_field` value or the batch fails with `shard_field_invalid`; 1000 objects per call like `import`. Throws on a bad batch before sending (`SprigrDataValidationError`) and on a platform rejection (`.status`, `.error`, `.detail` on the `Error`), the same contract as `import`. With `{ withAcl: true }` it patches existing rows of the app's `-acl-files` index: each object carries `objectID` plus `acl_principals` and/or label fields the manifest declares in `data_index.acl_patchable_fields` (never `content`), and an object that omits `acl_principals` keeps its stored ones. `canPartialUpdate(env)` gates a patch step on either transport; the `SprigrDataPartialUpdateOpts` / `SprigrDataPartialUpdateResult` types let your env interface declare the host member.
- `resolveInstallBridge(env)` / `installTokenPost(bridge, path, body, opts?)`: build your own `/internal/wfp/*` fallback (collections, files, inbox) with the auth and error extraction handled. A non-2xx throws an `Error` whose `.status`, `.error` (the platform's code) and `.detail` are set alongside the message.
- `overlaySprigr(env, sprigr)` — overlay a patched `SPRIGR` via `Object.create`. Never rebuild a dispatch-path env by spread: the real bindings live on the prototype and `SPRIGR` is non-enumerable, so `{ ...env }` yields an env whose `DB` is `undefined`.

## Per-actor tool wrappers

An agent-facing tool must resolve the **calling** identity's own credential, or refuse. It must never fall back to another connected account, not even for a read: an install is company-wide, but access is not.

```ts
// src/handlers/wrap.ts: bind the options once
import { createToolWrappers, NotConnectedError } from '@sprigr/apps-app-sdk';

export const { tool, actorTool } = createToolWrappers<MyEnv>({
  notConnectedHint: 'Call my_connect and send the user the link.',
  mapError: (err) =>
    err instanceof MyApiError ? { error: err.message, status: err.status } : null,
});

// src/handlers/things.ts
export default { list_things: actorTool(async (env, actor, args) => { /* ... */ }) };
```

- `actorTool(fn)`: reads the platform-stamped `args.actor`, returns `412 no_caller_identity` when it is absent, and maps a thrown `NotConnectedError` to `412 not_connected` with your connect hint. Identity comes only from the nested `args.actor`; flat body fields are agent-supplied and spoofable.
- A terminal `OAuthError` (from `@sprigr/apps-oauth-utils`, `terminal: true`) thrown inside `actorTool` is reported to the platform with `reportConnectionLost(env, actorKey)` and answered `412 connection_lost` (`connectionLostHint`). The platform asks the person who connected, or the company's admins, to reconnect, at most once a day per install and actor. Background paths call `reportConnectionLost` themselves; only on a terminal failure (sprigr-team decision 0388, 0.57.0).
- `not_connected` and `connection_lost` carry `scope: 'actor'` on the `ToolResult`: only that actor reconnecting fixes them, and the platform holds that actor's cron- and event-triggered workflows until they do (sprigr-team decision 0404, 0.60.0). Nothing else `actorTool` returns carries it. To lift the hold as soon as the person reconnects, the OAuth callback calls `reportConnectionRestored(env, actorKey)` once the new grant is stored, with the same key it passes to `reportConnectionLost`. It uses `env.SPRIGR.connect.restored` when the host object is injected and the install-token POST to `/internal/wfp/connection-restored` otherwise. It never throws and resolves false when the report failed, so the reconnect itself never fails on it. Without the call, the hold lifts at the next successful probe run, at most every 6 hours (sprigr-team#17763, 0.64.0).
- `tool(fn)`: for handlers with genuinely no caller (schedules, webhooks, platform mirrors). Those need a *designated service connection*, which is not licence for an agent-facing handler to borrow one.
- `NotConnectedError`: throw from your token resolver when the **caller** has no connection. Don't throw it for "the install has none", which is a different fault with a different fix.
- `isNotConnectedError(err)`: matches by class *and* by `name`, so it still works when the vendor pattern puts two copies of this module in one isolate and `instanceof` would silently fail.

**Why this is in the SDK:** every app hand-rolled this, and one shipped a version that fell back to "the first connected actor on the install" when the caller had none. One person's consent then exposed their account to every agent on that install, in production.

## Retiring a person or agent: `on_actor_retired`

A per-actor app must forget a person when the platform does. When a member is removed, an agent is deleted, a companion's bound user id is corrected, or an operator retires an orphaned key, the platform POSTs `/__sprigr/tool/on_actor_retired` to every install that declares a tool of that name (sprigr-team decision 0154). Run the same revoke-and-purge your own disconnect tool runs, for that key only.

```ts
import { actorRetiredHook } from '@sprigr/apps-app-sdk';

export default {
  on_actor_retired: actorRetiredHook<MyEnv>(async (env, retired) => {
    // retired.actor is shaped like a stamped actor: actorKey(retired.actor) === retired.actorKey
    await revokeAndPurge(env, retired.actor, { cutoff: retired.requestedAt, ownerRef: retired.storageOwnerRef });
    return { done: true };
  }),
};
```

- Declare it in `tools[]` with `"internal": true`. The platform never lets an agent or the app bridge call it.
- `actorRetiredHook` refuses a call that carries `args.actor` (the platform's dispatch never does) and a malformed body, by throwing. It never turns a throw into `{ ok: false }`: the platform reads `done`, and a swallowed error would read as finished. A throw is retried.
- Return `{ done: true }` when finished or durably queued by the app; `{ done: false, remaining }` to be called again (1 min up to 12 h, 8 deliveries). Be idempotent.
- `successorKey` is audit only: never move the grant or the data to it. Delete only what existed by `requestedAt`.
- `storageOwnerRef` is the `owner_ref` a no-actor maintenance `env.SPRIGR.files.list` reports for this person's per-user stored files; pass it to a no-actor `files.delete(key, { owner_ref })`.
- For a user who disconnects while still a member, call `env.SPRIGR.files.purgeOwner()` on their own dispatch instead: it deletes their per-user files uploaded before the call and keeps anything written after (typed on `SprigrFilesApi` from 0.40.0, sprigr-team#13242).

## Webhook callback URLs

- `resolvePlatformWebhookBase(env)` / `buildMarketplaceWebhookUrl(env, installId, topicPath)` — env-correct platform host, so a staging install never registers prod-pointing subscriptions.

## Misc

- `fetchWithRetry`: rate-limit-header-aware, jittered retry. A 429 is retried for every method. A 5xx or a thrown network error is retried only for an idempotent request: GET, HEAD, OPTIONS, PUT and DELETE (idempotent by RFC 9110), a POST or PATCH with a non-empty `Idempotency-Key` or `Idempotency-Token` header, or `idempotent: true` (`idempotent: false` keeps any request, a PUT or DELETE included, to one attempt). The caller's abort or timeout ends the call with no further attempt, including during a backoff, and a response dropped for a retry has its body cancelled. **Behaviour change in 0.52.0 (sprigr-app-kit#83):** a POST or PATCH answered 5xx is returned, not sent again. On bumping: a read sent as POST (realestate's realty GraphQL search, atlassian's Jira approximate-count) needs `idempotent: true` to keep its 5xx retry; PUT and DELETE retries are unchanged.
- `invokeWithBusyRetry(env, toolName, args, { maxAttempts, deadlineAt })` (0.52.0): retries `env.SPRIGR.invoke` only on the platform's 503 `platform_d1_export_busy`, which is sent before anything is dispatched, waiting 30 s between attempts and never past `deadlineAt`. Every other failure is rethrown, since it may follow a real dispatch. Use it in a job loop, not to stretch a single call.
- `isCrossOriginWrite(request)` (0.58.0, sprigr-app-kit#293): true for a POST, PUT, PATCH or DELETE another page made the browser send. The session cookie is shared across `*.sprigr.com`, so a tenant site can auto-submit a form to your install carrying a signed-in admin's session; check this before a role gate on any state-changing route and answer 403. Same rule as website-serve (sprigr-team decision 0400): `Sec-Fetch-Site` of `same-site` or `cross-site`, else an `Origin` (including `null`) that is not the request's own. A request with neither header (a webhook, a server) passes. `crossOriginWriteSource` says which signal fired.
- `constantTimeEqual(a, b)` — bearer-secret verification
- `encodeState` / `decodeState` — OAuth state base64url
- `encodeStateWithinEnvelope(state, { installId, appSlug, optional? })` — `encodeState` that leaves room for the platform's signed envelope (500 chars, decision 0190). An optional field (default `returnTo`) that does not fit is left out whole, never shortened, with a `console.warn` naming the lengths; without `returnTo` the bouncer lands the user on the install's dashboard. Use it for any state that carries a caller-supplied value. `oauthStateEnvelopeOverhead` and `OAUTH_STATE_ENVELOPE_MAX_CHARS` expose the arithmetic.
- `parseActor` / `actorKey` / `ownerFromActorKey` — per-actor token scoping
- `Actor.surface` / `Actor.personId` / `Actor.personSource` (0.33.0, sprigr-team decision 0305): who is asking and from where. `platformUserId` is the agent's bound user (whose credentials you act with) on every turn, including a website visitor's, so gate a person's own records on `personId` and public-vs-staff answers on `surface`. Treat a missing `surface` as public. Trust level: transport-trusted like `platformUserId`, set by the platform, stripped from caller input, and not verifiable by the app. `personSource` also takes `workflow_starter` (sprigr-team#13083) and `delegation_originator` (sprigr-team#13005) from 0.39.0; an app that opens data only for a stamped person treats both as it treats `workflow_saver`. Before 0.39.0, `parseActor` dropped them and kept `personId` with no `personSource`.
- `Actor.driverRole` and `refuseUnlessConnectionAdminActor(args, { hint })` (sprigr-team#15236): the live person's own company role, from their verified portal chat sign-in, present only with `personSource` `live`. Gate tools that change an install-wide connection with the helper, or wrap them with `gateConnectionAdminTools(registry, names, { hint })` so it runs before any approval card. A live person needs owner or admin on `driverRole`; a turn no person drove is refused on every surface until the platform stamps where it came from (sprigr-team#15252), so a website visitor, a channel sender, an MCP client, a webhook, a workflow, another agent, a schedule run or a system continuation never borrows the bound role (that includes the undo of a connection change, which runs as `system` with no person); every other person source is refused. Word the `hint` so the person knows to ask from their own chat as an owner or admin. Until every app runs on a platform that stamps `driverRole`, a live person without one passes only as the bound user on an owner or admin bound role. Transport-trusted like the rest of `args.actor`.
- `putAppFile` / `putAppFileStream` / `appFileUrl` / `getAppFile` / `listAppFiles` / `deleteAppFile` — durable app-scoped file storage from outside the injected bridge
- `fetchFileBytes` / `fetchFileAsBase64` / `bytesToBase64` / `base64ToBytes` — file byte helpers. The fetches take only Sprigr file links (`SPRIGR_FILE_HOSTS`, https) unless you pass `allowedHosts` (a list, or `'any'` for a public URL by design, which still refuses a private IP literal in any spelling the URL parser produces (decimal, octal, hex, IPv4 embedded in IPv6, a trailing dot; 0.35.1, sprigr-app-kit#189), `localhost` and `*.local`; it does not resolve hostnames); a refused URL throws `FileUrlRefusedError` before any request. Redirects are followed one hop at a time, up to `MAX_FILE_REDIRECTS` (5), and every `Location` passes the same check before it is fetched, so a listed or public URL cannot bounce the fetch to a refused host; a cross-origin hop drops `Authorization`, `Proxy-Authorization` and `Cookie`. `init.redirect: 'manual'` follows nothing and hands you the 3xx; `'error'` (which Workers refuses outright) follows nothing and refuses a 3xx with `too_many_redirects` (0.52.0, sprigr-app-kit#188). `assertFetchableFileUrl` runs the same check at input time. **Breaking in 0.35.0:** the default refuses every host except the Sprigr file hosts. On bumping: procore passes a public `source_url` by design and must set `allowedHosts: 'any'`; quickbooks accepts any https URL today and narrows to Sprigr file links; fastmail and trello already check for `*.sprigr.com` and narrow to the two file hosts.
- `readBodyCapped(res | stream, maxBytes)` reads a body into one `Uint8Array` under a cap that holds while reading: a Content-Length over the cap is refused before any read, otherwise it stops at the first chunk past the cap, and either way the source is cancelled before it throws `BodyTooLargeError` (`declared`, `maxBytes`). Use it in place of a per-app capped reader. `fetchFileBytes` reads through it, so a body with no Content-Length, or an understated one, is cut at `maxBytes` too (0.62.0, sprigr-app-kit#290).
- `readableStoredKey(appKey, downloadUrl)` / `agentFileKeyFromUrl` — turn the install-relative key your app stored a file under into the absolute key the platform's `read_file` tool opens (read off the signed URL `appFileUrl` minted). Return it as a tool's `file_key` so an agent can open the file. `appKeyFromCallerKey` / `callerKeyRefusal` go the other way, for a key an agent hands back to your tool (0.17.0)
- `readFileRef(env, { file_key } | { file_url }, { maxBytes })` / `resolveFileRef`: accept a file an agent hands your tool. `resolveFileRef` only validates (run it before an approval card): a key in this install's store in any form, or an https link on `files.sprigr.com` (a link into this install is read as its key; a company link must be signed and in this company; workspace keys, other installs and every other host are refused with a `FileRefError` whose message says what to pass instead). `readFileRef` then reads the bytes with a size cap, a 20 s time cap and no redirects; `openFileRef` does the same as a stream, for a large attachment passed on without buffering. `FILE_REF_SOURCES_HELP` is the agent-facing list of accepted sources, for a tool's input description (0.21.0)
- `getCompanyTimezone(env)`: the company's IANA zone from the platform's `COMPANY_TIMEZONE` binding, or `undefined` when the company has none or the value is not a zone `Intl` accepts. Never throws and never defaults; the app picks its own fallback (0.24.0)
- `companyToday(env, { providerZone, nowMs })`: the tenant's today as `{ date, zone, source }`. A valid provider zone wins (`source: 'provider'`), then the company zone (`'company'`), then UTC (`'utc'`); echo `zone` in read results. With it, `localDate(ms, zone)` (YYYY-MM-DD in a zone), `startOfLocalDay(ms, zone)` (local midnight as unix ms, correct on DST change days) and `addDays(date, n)` (zone-free calendar arithmetic). Never date anything a person sees with `toISOString().slice(0, 10)`: that is the UTC day (0.65.0, sprigr-team#15956)
- `pruneAuditTable(db, { table, timeColumn, timeFormat, retentionMs, idColumn?, batch?, max?, now? })`: delete an audit table's rows older than `retentionMs`, oldest first, at most `batch` (1000) per statement and `max` (5000) per call. Resolves `{ deleted, more }`; `more` is true when `max` was reached and the next call carries on. `timeFormat` is `'epoch_ms'` (a `Date.now()` integer) or `'sqlite_datetime'` (the text `datetime('now')` writes). It walks the integer primary key (`idColumn`, default `id`; `'rowid'` for a table without one), so it needs no index on the time column and reads at most `batch` rows per statement. Identifiers must be plain SQL names; anything else throws before D1 is touched. A D1 error rejects, so wrap the call when it rides on a tick that must not fail. Run it from an existing low-frequency tick, and keep routine successes out of the table in the first place: they belong in `logToPlatform` (0.38.0, sprigr-apps#4001)
- The `env.SPRIGR.schedules` types (`SprigrSchedulesApi`, `SprigrScheduleCreateRequest`, `SprigrScheduleCreateResult`, `SprigrScheduleCreateError`), including `taskType: 'app_tool'` with `tool` and `args`: one of your tools on a schedule, run as the signed-in person who created it (0.66.0, sprigr-team decision 0500)
- `jobIsLive(env.SPRIGR.jobs, jobId)`, `listedJobs(await env.SPRIGR.jobs.list(...))` and the `env.SPRIGR.jobs` types (`JobDirective`, `JobStepArgs`, `SprigrJobsApi`, `SprigrJobRecord`), from 0.52.0. Import these instead of copying them. `jobs.get` resolves to the bare record and `jobs.list` to the bare array: read a list with `listedJobs(res)`, which also takes a `{ jobs }` envelope, never `res.jobs`; `jobIsLive` also accepts the `{ job }` envelope and treats a failed lookup as live.
- `validateSetup(manifest)` checks a manifest's `setup` block (the guided setup on Home: slots, connect step, sample data, starters) and returns the platform's refusal message or null, from 0.61.0. `SETUP_SLOTS` and the `Setup*` types come with it. The rules and fixtures are the platform's own (sprigr-team decision 0408), so a block that passes here passes at publish.

Full platform semantics: [`docs/platform-reference.md`](../../docs/platform-reference.md).

## Dispatch manifest: `buildDispatchManifest`

For an app whose dispatcher tool routes many actions through one `action` field, generate the tool's manifest `dispatch` block from the action registry instead of hand-keeping it:

```ts
import { buildDispatchManifest, buildParamsDescription } from '@sprigr/apps-app-sdk';

// Keyed by CALLABLE name, aliases included; map your own ActionDef fields.
const registry = new Map([...ACTIONS].map(([key, def]) => [key, {
  name: def.name, description: def.description, summary: def.summary,
  accepts: def.accepts, required: def.requiredInput,
}]));
tool.dispatch = buildDispatchManifest(registry);
tool.input_schema.properties.input.description = buildParamsDescription(tool.dispatch.actionInputs);
```

- `actions`: every callable name, sorted.
- `actionInputs`: only actions that declare `accepts`, keyed by canonical name. Declare `accepts` only when it is complete, because the platform refuses any other key before dispatch.
- `actionDescriptions`: one line per action (its `summary`, else the first sentence of `description`, capped at 160 chars with a visible `...`). A code_mode agent sees it under the action in `tools.describe('<app>', { match })`.

Keep the generator's manifest I/O and any confirmation or idempotency policy in the app.

## Write protection

Three platform tiers, and they are not substitutes for each other. Full guide: [`docs/write-protection.md`](../../docs/write-protection.md).

| Tier | Where | Who attests | Helper |
|---|---|---|---|
| T1 confirmation policy | manifest `tools[].confirmation` | the model (`confirm: true`) | `buildConfirmationPolicy` + `checkConfirmationPolicy`, `sprigr-check-write-protection` |
| T2 approval | handler returns `_approval` | a human tap | `requireApproval`, `approvalHash` / `set` / `seq` |
| T3 undo | handler returns `_undo`; manifest `undo.reverse_tool` | platform token | `requireApproval` (capture), `undoEnvelope`, `runUndoApply`, `@sprigr/apps-undo-journal` |

- `requireApproval(handlers, specs, opts)` wraps the named tools so each returns an `_approval` card instead of writing, then on the granted pass captures a before-image through the **pinned** connection and offers `_undo`. It resolves the connection inside itself, before the label lookup, the hash and the capture: a gate that sits outside the app's own pin names the wrong store, hashes the wrong store and captures the wrong store's copy. Register the result after the originals: `Object.assign(registry, requireApproval(registry, SPECS, opts))`.
- `dispatcherApproval(specs, opts)`: the same gate for a one-tool-many-actions dispatcher. Build it beside the action registry and call `gate.run(action, args, env, () => def.execute(state, parsed))` from the dispatcher; params are read from `opts.inputField` (default `input`), the action name is hashed in, and `pinEnv` may return a per-actor token state rather than the env.
- A spec with no `hash` binds the grant to its payload: every argument except the `keys` fields, the attestation flags, the platform-stamped args (`actor`, `caller`, `_write_key`, `_home`, `_approval_granted_hash`) and the gate's `connectionArgs` (e.g. `['store']`) goes into the hash canonically, so a tap on one payload cannot be spent on another (sprigr-apps#2605). See docs/write-protection.md.
- Every resolver on the gate is a **default, overridable per spec**: `ApprovalSpec.resolveConnection`, `.describeTarget` and `.stampConnection` win over the gate's for that spec alone. Reach for it when one app has two families of write that reach a connection differently (creates that POST under an account, deletes that address a global object id on a path carrying no account). One gate-level rule has to pick one of them, and for the other it prints a false connection on the card a person taps and mixes it into the grant hash. A spec that hits no connection returns `''`.
- `emailAudience({ to, cc, bcc, sender })` builds `_approval.audience` for a mail send (sprigr-team decision 0312): the lowercased, deduplicated recipients plus `sender: 'actor'` when the mail goes out through the actor's own connection. When every recipient is the person on the turn, the platform runs the send with no card. Set it from `ApprovalSpec.describe` only when the args name every recipient; a reply-all or a post into an existing chat must omit it. It returns undefined for an empty list, more than 50, or any entry that is not an address, so a partial list never stands for the whole (0.51.0)
- `_approval.details` (set it from `ApprovalSpec.describe`) carries technical context for the card: an id, the query, the raw change. The platform shows it collapsed under the summary and does not hash it, so the plain account stays in `question` and `summary` (sprigr-team decision 0360, 0.55.0)
- `AppApprovalAudience.names` (sprigr-team decision 0318): `names[i]` is the display name of `recipients[i]` ('' when unknown, at most 128 chars), one entry per recipient. An unattended workflow step may only reach people it names, so a name lets "message Riley" match Riley's address. `emailAudience` fills it from `Name <address>` entries; a non-mail send (a staff message) sets it by hand with the person's name (0.54.0)
- `approvalHash(rawId, connection, ...parts)`, `set(values)`, `seq(values)`: a stable operation identity so a tap survives the model reordering a list or dropping an optional argument on the retry.
- `undoEnvelope({...})` throws on a blank field. The platform drops the whole envelope on a blank and mints nothing, silently.
- `refuseWithoutForce(name, handler, opts)` / `archiveOfferRefusal(...)`: a delete refuses once and offers the vendor's native archive unless `force: true`.
- `buildConfirmationPolicy({ irreversible, always, rules })` declares a dispatcher's policy beside its action registry; `checkConfirmationPolicy({ policy, registry, ungated, requiredInput })` returns every silent failure (dead rule, `(unset)` placeholder, money threshold, unclassified write) for a one-line test.
- **Ask once when T1 and T2 both gate an action.** Pass `approval: { covered, conditional }` to `buildConfirmationPolicy` (or `deriveConfirmationPolicy`) and to `checkConfirmationPolicy`: `covered` is your approval spec keys (`Object.keys(APPROVAL_SPECS)`), `conditional` the covered actions your app sends through the gate only under a condition of its own (simpro's `GATE_ONLY_WHEN`), `[]` when there are none. Both are required. Each covered, unconditional, gated action gets `attended: 'approval_card'`, and the platform then skips the confirmation on a turn with a person on it, so the card is the only prompt; unattended runs still confirm. The builder never marks a conditional action, and the check fails a key that no spec covers or that sits on a conditional action (no prompt at all on a call that skips the card), a covered unconditional action without one (it asks twice), and a `conditional` entry with no spec. For flat `requireApproval` tools, run `attendedFindings(tool, rule, { covered, conditional })` over each tool-level rule. Needs a platform with sprigr-team decision 0167; an older one ignores the key and keeps asking twice.
- `runUndoApply(args, { env, journal, specs, pin })` is the body of your `internal: true` reverse tool: load, re-pin to the journalled connection, restore, drop. `pin` may hand `restore` a different type from the env (a per-actor token state), may throw (`connection_unavailable`) or return null to refuse (`connection_mismatch`); a restore that throws is `restore_failed` and the copy is kept, unless the result or thrown error carries `writeMayHaveApplied: true` (timeout or drop after send, 5xx; from 0.63.0), which answers `write_outcome_unknown` with `write_may_have_applied: true` and a read-it-back note; a successful restore may return `newId`, `notRestored`, `extra` (spread into the payload) and `note` (appended after the fidelity sentence).
- `safeCapture(scope, name, id, read)` and `offerUndo({ journal, entity, id, before, connection, fidelity, resource, describe, warning })`: the capture-then-offer halves for a write that is not behind an approval card (a dispatcher `update_*` action). `requireApproval` uses the same two on its granted pass.
- `sprigr-check-write-protection` (bin): every destructive-by-name tool or enumerated dispatcher action must carry a policy, or a reason in `apps/<app>/write-protection.json`; ratchets on `tools/write-protection-baseline.json`. It also refuses an `attended` key with any value other than `'approval_card'`, or on a rule that gates nothing (never baselined).

**Never offer `_undo` for money or messages.** Refunds, captures, cancellations, sent mail: the approval gate is the only control there.
