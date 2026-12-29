# Build a Sprigr Marketplace App: Step-by-Step Guide

A self-contained walkthrough for a developer or AI agent building a complete Sprigr marketplace app, including a full OAuth connection to an external system, using this kit's shared packages, scaffolder, and reference app.

The worked example throughout is [examples/harvest](../examples/harvest), a complete OAuth integration against Harvest (time tracking): manifest, migrations, OAuth via the Sprigr bouncer, token refresh, agent tools, AI-facing docs, tests. Every pattern in this guide exists in that app; when in doubt, read the corresponding file there.

The deep reference for the manifest schema, runtime bindings (`env.SPRIGR.*`), and the publish pipeline is [platform-reference.md](platform-reference.md); "reference §N" below points into it. For the wider conceptual tour (durable jobs, the scoped store, vendoring-vs-npm, the OAuth bouncer end to end), see [marketplace-app-development.md](marketplace-app-development.md).

---

## 0. Prerequisites

First time on Sprigr? [getting-started.md](getting-started.md) walks the full setup (machine, account, CLI, provider registration) before this guide takes over.

1. A Sprigr publisher account (sign up at https://team.sprigr.com/signup; onboarding creates your workspace) and the CLI: `npm install -g @sprigr/cli` (the `sprigr` binary, [published on npm](https://www.npmjs.com/package/@sprigr/cli)), then `sprigr login`; credentials land in `~/.config/sprigr/credentials.json`. CLI >= 0.2.0 adds `sprigr app dev` (local harness, needs Node >= 22.5) and `sprigr app bouncer-status`; upgrade with `npm install -g @sprigr/cli@latest`. Reference §8.
2. Your app slug (kebab-case, unique on the marketplace). Everything keys off it: install URLs, OAuth callback routing, tool namespacing.
3. OAuth apps only: a developer-app registration with your external provider. You will register the Sprigr bouncer redirect URIs there (step 2 below).
4. This kit checked out; `pnpm install` at the root. Node 20+.

> Bouncer routing for a new slug is path-based (`/<slug>/oauth/callback`). Check it yourself with `sprigr app bouncer-status <slug>` — it reports whether the slug is registered + enabled and whether your manifest declares the `<slug>_oauth_callback` tool, and prints the exact callback URL to register with your provider (exit 0 only when ready, so CI can gate on it). Only contact platform support (platform@sprigr.com) if it reports the app as disabled.

---

## 1. Ground rules (the mistakes that hurt)

1. **NEVER edit a migration file after a version that includes it has been published** (`apps/*/migrations/*.sql`), not even a comment. The platform records each migration's sha256 per install when it applies it; changing a byte blocks every existing install from upgrading, silently. Schema changes go in a NEW numbered file (`0002_*.sql`). While your app is unpublished, edit `0001_init.sql` freely. The guard: `pnpm verify:local` (also run it before every publish).
2. **A publish ships nothing unless `metadata.version` moved.** `pnpm bump <slug> [patch|minor|major]` moves `sprigr-app.json` and `package.json` together.
3. **Shared code arrives as exact-pinned npm deps, never `workspace:*`.** The marketplace build-runner builds your app on its own, installing strictly from the `pnpm-lock.yaml` in the app dir: no monorepo context, so `workspace:*` breaks at publish. Write that lockfile with `pnpm lock:app apps/<slug>` and commit it; publish refuses an app that has dependencies and no lockfile (`lockfile_required`). Every kit package is published to npm; depend on `@sprigr/apps-<pkg>` at an **exact** version (the scaffolder does this for you). Pin exactly, so the lockfile you test is the one you meant: re-run `pnpm lock:app` after any dependency change. (Vendoring via `sprigrVendor` + `pnpm sync:vendor` remains as the fallback for a package that cannot be published; nothing in `packages/` needs it today.)
4. **Pin `next` and `@opennextjs/cloudflare` as an exact pair and bump them together.** Floating either one breaks platform builds the day the other's peer-version floor moves (OpenNext raises its minimum `next` regularly; this took down a publisher's installs on 2026-07-27). The scaffolder emits a known-compatible exact pair; keep it exact.
   The platform, not your pin, chooses the OpenNext version that builds your app. The build-runner runs `npx @opennextjs/cloudflare@<version> build` at a version it picks from what you installed: today 1.20.13 for Next 16.4 or later, and for a Next 15 app that installs 1.20.13 itself (the pair the scaffolder emits); 1.20.2 for anything else. Any other `@opennextjs/cloudflare` version in your `package.json` changes your local dev and typecheck, not what ships. Keep your pin equal to what the platform runs for your `next` so local builds match production. To ship a newer OpenNext, move `next` across the platform's threshold or ask platform support for a platform pin bump.
5. **Declare `wrangler` in devDependencies, majored-paired with `@cloudflare/workers-types`.** Otherwise wrangler arrives as OpenNext's peer at whatever version resolves, which on 2026-07-27 was wrangler 4.86.0 (workers-types peer `^4`); it ERESOLVEd against the template's workers-types `^5` and broke a publisher's builds. Pairing rule: wrangler `<=4.107.1` peers workers-types `^4`; `>=4.108.0` peers `^5`. The scaffolder emits `workers-types ^5.20260722.1` + `wrangler ^4.154.0`; keep them paired when bumping either.
6. **The full platform runtime only exists on the platform, but handlers + the OAuth callback run locally with `sprigr app dev`.** Local `pnpm dev` is for UI iteration and typecheck; `sprigr app dev --dir apps/<slug>` (step 8) additionally runs your tool handlers and the whole OAuth callback loop against a local per-install D1 before your first publish. What still needs the platform: `env.SPRIGR.*` callbacks, webhooks/schedules dispatch, and the build pipeline — the final shakedown loop is still publish, install, click through (step 9).

---

## 2. What you are building

A marketplace app is a **Next.js app** running on Cloudflare Workers-for-Platforms, one isolated script per install, in `apps/<slug>/`:

- `sprigr-app.json`: the manifest (metadata, secrets, tools, schedules, migrations). Single source of truth, validated server-side at publish.
- `migrations/0001_init.sql`: per-install D1 schema. Every install gets its own D1 database bound as `env.DB`.
- `src/app/`: the Next.js settings UI plus the `/oauth/start` route.
- `src/handlers/`: modules the platform dispatches into (agent tools, the OAuth callback, scheduled jobs, webhooks).
- `src/lib/`: your provider client and OAuth glue, on top of the `@sprigr/apps-*` npm packages.

The platform provides per-install bindings at build time: `DB` (D1), every manifest `secrets[]` entry, `INSTALL_ID`, `COMPANY_ID`, `APP_SLUG`, `SPRIGR_INSTALL_TOKEN`, `SPRIGR_PLATFORM_BASE`, and (inside dispatched handlers only) the `env.SPRIGR` host object for platform callbacks (events, collections, search index, file storage, cross-app calls). Full table: reference §4.

> **When you need feature X, see the [capability cookbook](capability-cookbook.md).** This guide covers the common OAuth-integration path (tools, migrations, OAuth, one schedule). For every other manifest field family — webhooks (hmac / install-token / shared), channels, durable jobs, events + subscriptions, cross-tenant tools, integration dependencies, fulfillment services, workflow templates, decision points, data index, collections, browser, files, store — the cookbook has a coverage matrix that maps each to a runnable sample in [`examples/showcase`](../examples/showcase) and tells you what runs locally vs on staging.

### OAuth in one diagram

You cannot register every install's URL as a redirect URI with your provider. One stable redirect URI per environment points at the Sprigr **OAuth bouncer**, which decodes the `state` parameter to find the install and dispatches the callback into it:

```
install settings UI                    provider                bouncer (stable URL)
   GET /oauth/start ── authorize URL ──►
                     ◄─ user consents ─
                                        ── redirect_uri=bouncer ──►
                                                                   decodeState(state).installId
                                                                   dispatch /__sprigr/tool/<slug>_oauth_callback
                                                                   { code, state, redirectUri, environment, installId }
                                                                            │
                                                    install's callback handler verifies csrf,
                                                    exchanges the code, persists tokens in its D1
```

Bouncer URLs (the only redirect URIs you ever register with the provider):

- Prod: `https://oauth-bouncer.sprigr.com/<slug>/oauth/callback`
- Staging: `https://staging-oauth-bouncer.sprigr.com/<slug>/oauth/callback`

---

## 3. Step 1: collect provider facts

Fill this in from your provider's developer docs before writing code:

| Fact | Harvest example | You need it for |
|---|---|---|
| Authorize endpoint | `https://id.getharvest.com/oauth2/authorize` | `src/lib/oauth.ts` |
| Token endpoint | `https://id.getharvest.com/api/v2/oauth2/token` | `ProviderConfig.tokenUrl` |
| Revoke endpoint (if any) | | disconnect flow |
| Scopes and how they are requested | | authorize URL params |
| Token semantics | rotating refresh tokens | pattern choice, step 6a |
| Sandbox environment | | environment switch |
| API base URL(s) | `api.harvestapp.com` | client + `network_domains` |
| Extra API requirements | `Harvest-Account-Id` + `User-Agent` headers | client |

Register your developer app with the provider using **both** bouncer redirect URIs. If the provider allows only one redirect URI per registration, create one registration per environment and note that client id/secret then differ per environment.

Client id/secret handling: declare them as manifest `secrets[]`. If you (the publisher) run one shared OAuth app for all installs, add `"publisher_provides": true` to each secret's entry in the manifest `secrets[]` array and seed the values once with `sprigr app set-publisher-secrets` after the first publish. If each installing tenant brings their own OAuth app, leave that off; the installer pastes them in the portal.

> Never commit real credentials to the repo or paste them into logs. They live in the platform's secret store only.

---

## 4. Step 2: scaffold

```bash
pnpm create:app <slug>                         # OAuth integration (default)
pnpm create:app <slug> --kind tool --no-oauth  # pure tool app, no OAuth
pnpm install                                   # register the new workspace package
```

The scaffolder generates the full skeleton: manifest, `package.json` with the kit packages exact-pinned, `migrations/0001_init.sql` (settings + secrets key-value tables), `src/lib/env.ts` (typed bindings with the required `CloudflareEnv` global augmentation), `src/lib/store.ts`, `src/lib/oauth.ts` stub, `src/lib/viewer.ts` (`requireConnectionAdmin`: only a company owner or admin may change the install-wide connection), `src/app/oauth/start/route.ts` (owner or admin gate, environment-aware bouncer URL, CSRF minting), `src/handlers/oauth-callback.ts` (csrf verification + token exchange), a tool handler stub, a settings page that shows Connect and Reconnect only to owners and admins, a smoke test, and `__tests__/connection-admin.test.ts` (drives the route and the page as member, admin and owner). It prints a TODO checklist.

Don't hand-copy the harvest example into a new app; scaffold, then use harvest to see how each TODO was filled for a real provider.

---

## 5. Step 3: complete the manifest

Open `apps/<slug>/sprigr-app.json`. Full schema: reference §2. Always touch:

- `metadata`: description, category, tags. Agents and the marketplace listing read these. Add `metadata.agent_routing` when agents should reach for your tools over generic platform ones: one plain sentence, at most 300 characters, naming only your own tools (rules: [marketplace-app-development.md](marketplace-app-development.md#telling-agents-which-of-your-tools-to-use-metadataagent_routing)).
- `permissions.network_domains`: every host you call, including the OAuth login host. Calls to undeclared hosts are logged today and will be refused once the platform's egress fence moves to enforce mode, so list every host now. The inbound-OAuth SSRF guard and browser sessions already read it.
- `secrets[]`: the scaffolder generates `<PREFIX>_CLIENT_ID` and `<PREFIX>_CLIENT_SECRET` (marked `publisher_provides`, for one shared OAuth app) and `<PREFIX>_TOKEN_KEK` (`auto_generate`, the key that encrypts stored tokens). Drop `publisher_provides` if each tenant brings their own OAuth app. Add an `INTERNAL_TRIGGER_SECRET` yourself if you add internal trigger routes.
- `tools[]`: one entry per agent-callable tool plus the `<slug>_oauth_callback` entry. Write real descriptions; agents pick tools by them. Keep the callback `"internal": true` with `state` in its `required` list, as generated: only the bouncer calls it, and its handler refuses a call without a matching state before any exchange (sprigr-apps#2442).
- `schedules[]`: the scaffolder does NOT generate one; for refresh-token providers, declare a token-refresh cron yourself (snippet in step 6d). Non-expiring-token providers skip it.
- `docs[]`: AI-facing doc JSON files (see [examples/harvest/docs/tools.json](../examples/harvest/docs/tools.json)); the platform ingests them into a per-app search index so agents learn your tools. Authoring rules and caps: reference §2b. Validation split: `sprigr app publish` checks that each file is in the bundle and parses (`validate` does not); the content caps (object count, content length, objectID casing) are enforced server-side at publish, so self-check them against §2b before your first publish.

Validation gotchas that reject a publish (details: reference §2):

- `secrets[].type` is `"secret"` or `"text"`; anything else (for example `"string"`) is rejected.
- `schedules[].name` must be snake_case. It may differ from `tool`; the platform dispatches by `tool`.
- `schedules[].scope` is `"per_install"` (default: one fire per install) or `"per_tenant"` (one fire per company, even if the app is installed more than once). Any other value fails publish.
- `schedules[].tool` must reference a `tools[]` entry that has a `handler`.
- Set `runtime.tier: "ssr"` and `runtime.framework: "next"` for a Next.js app. `tier` defaults to `ssr`, but a missing `framework` builds the app as static, which fails at build time, not at publish.
- `tools[].handler` paths are relative to the app dir.
- A tool other apps may call via `env.SPRIGR.integrations.invoke` must ALSO be in `cross_tenant_tools[]`, or callers get `400 unknown_tool`.
- An app that calls Shopify tools, through `env.SPRIGR.invoke` or `env.SPRIGR.integrations.invoke`, lists each one in `app_dependencies[]` with `"app": "shopify"`. See [reference/manifest.md](reference/manifest.md#integration_dependencies).

---

## 6. Step 4: implement OAuth

### 6a. Pick your pattern

| Provider shape | Pattern |
|---|---|
| One connection per install, standard refresh tokens | Install-level: the scaffold default and the harvest example. Start here. |
| Each user/agent connects their own account | Per-actor: same primitives, but the token table keys rows by actor id, and `/oauth/start` carries the actor in the state. Every signed-in member connects for themselves, so the scaffold's owner-or-admin gate does not apply to the per-user connect route. |
| Short-lived access tokens with single-use rotating refresh tokens | The kit's `oauth-utils` already persists the rotated refresh token first and retries once on a stale-token race; keep your own writes in that order too. |
| Non-expiring access token, no refresh token at all (Todoist, GitHub OAuth apps) | Pass `allowNoRefreshToken: true` to `exchangeAndPersist`; it stores `expires_at = 'never'` and `getValidAccessToken` serves the cached token without a refresh cycle. No refresh cron needed. If the provider revokes the token, API calls 401: surface a reconnect. |
| Incremental scope expansion | Track granted scopes per connection (persist `AuthCodeResponse.scope`); pass the provider's incremental-consent param on reconnect. |

### 6b. The kit primitives (do not reimplement these)

From `@sprigr/apps-oauth-utils` ([packages/oauth-utils/src](../packages/oauth-utils/src)):

- `exchangeAuthCode(config, code, opts)`: authorization code to tokens.
- `exchangeAndPersist(config, store, code, opts)`: exchange plus race-safe persistence (refresh token written first). Returns `AuthCodeResponse { accessToken, refreshToken, expiresIn, scope? }`.
- `getValidAccessToken(config, store)`: THE runtime entry point. Returns a cached access token if not near expiry, otherwise refreshes and persists. Call it at the top of every provider API call.
- `refreshOAuthToken` / `refreshAndPersist`: the underlying refresh cycle; handles rotating refresh tokens.
- `OAuthError` with machine-readable `reason` (`revoked`, `network`, ...): distinguishes "user must reconnect" from transient failure.
- `newCodeVerifier()` / `codeChallengeS256(verifier)`: PKCE S256 for the connect flow. The verifier stays on the pending row; the challenge goes on the authorize URL; the verifier goes on the exchange.
- `ProviderConfig { provider, tokenUrl, clientId, clientSecret }` and `TokenStore { get, put, delete? }`: the two shapes you supply.

Two facts to know up front:

- The token store key names are fixed: `refresh_token`, `access_token`, `expires_at`. Your D1 rows hold exactly those keys (`expires_at` is the string `'never'` for non-expiring providers).
- `exchangeAuthCode` **throws** if the token response has no `refresh_token`, unless you pass `allowNoRefreshToken: true` (the non-expiring-provider pattern above). Providers that only issue a refresh token on first consent need the forcing params on the authorize URL (`access_type=offline`, `prompt=consent` or equivalent).

From `@sprigr/apps-d1-kv` (npm dep, exact-pinned by the scaffolder): `makeD1TokenStore({ db, table, encryption })` and `makeSettingsStore({ db, table })`, D1-backed stores over the scaffolded `<slug>_secrets` / `<slug>_settings` tables.

`encryption` is **required** and has no default, because the alternative failure is silent: a store that quietly wrote cleartext would be indistinguishable from one that worked. A new app takes the scaffolded default:

```ts
encryption: { mode: 'encrypt', kek: env.<SLUG>_TOKEN_KEK }
```

`<SLUG>_TOKEN_KEK` is an `auto_generate` manifest secret the scaffolder declares for you. The platform mints 32 random bytes per install and neither you nor the installing tenant ever sees the value. Values are sealed with AES-GCM under a fresh IV and stored as `sprigr.enc.v1.<iv>.<ciphertext>`; a missing key throws at construction rather than falling back.

Two things that only matter for an app that ALREADY has installs:

- The key reaches an existing install on its **next upgrade**, not at publish. So an app adding encryption after first publish ships `{ mode: 'decrypt-only', kek }` first (reads sealed values, keeps writing cleartext), and flips to `encrypt` in a later version once every install holds a key.
- Rolling back is only safe in one direction. `decrypt-only` reads what `encrypt` wrote, so `encrypt` back to `decrypt-only` is fine; rolling back to a build with no envelope support at all would send ciphertext to your provider as if it were a token. Worked example and the readiness check: sprigr-apps#1450.

`{ mode: 'cleartext', reason }` exists for a table that holds no credential material, and demands a written reason so it can never happen by omission.

From `@sprigr/apps-app-sdk` (npm dep): `encodeState`/`decodeState` (the bouncer decodes YOUR state, so always build it with `encodeState`, or `encodeStateWithinEnvelope` when it carries a caller-supplied value such as `returnTo`: the platform signs only states that fit its 500-character envelope), `randomHex`, `hmacSha256Hex` + `constantTimeEqual` (webhook signatures), `fetchWithRetry` (rate-limited provider APIs). For anything that runs under a schedule or a long tool call, add `@sprigr/apps-fetch-budget` (`createDeadline` + `fetchWithBudget`): `fetchWithRetry` carries no timeout, and an unbounded `fetch` hangs until the platform dispatcher's 110s wall kills the whole invocation. See [marketplace-app-development.md](marketplace-app-development.md#bounding-outbound-http-the-110-second-dispatch-wall-sprigrapps-fetch-budget).

**Each person connects their own account?** Use `@sprigr/apps-actor-connections` and skip the rest of this section: one provider config gives you the connect tool, the bouncer callback (single-use csrf, agent-bind gate, replay and refusal markers), sealed per-actor tokens with refresh, status, disconnect, `on_actor_retired` and an optional admin connection for background work. Its [README](../packages/actor-connections/README.md) shows everything an app writes. The primitives below are what it is built on.

Three more primitives every OAuth app should use instead of writing its own:

- `@sprigr/apps-pending-oauth`: `makePendingOAuthStore({ db, table })` for the csrf state your `/oauth/start` route writes and your callback consumes exactly once (two callbacks racing on one csrf: only one gets the payload), and `makeOAuthCompletions({ db, table })` to record a finished connect, so your callback can recognise a replay of it and answer `{ ok: false, reason: 'already_connected' }`, which the bouncer renders as "already connected" instead of a failure page. You own both tables' migrations.
- `@sprigr/apps-redact`: wrap any error text before it lands in a durable column: `redactSecrets(text)` or `redactErrorMessage(err)`. Provider token endpoints echo the request back in their error bodies, so without it an authorization code or client secret ends up in your audit table.
- `@sprigr/apps-actor-token-refresh`: for apps where each user (or agent) connects their own account. `new ActorRefreshLatch()` plus `latch.run(actorKey, () => refresh())` makes concurrent tool calls share one refresh; add the optional lease (`{ db, table, cachedToken }`) when the provider rotates refresh tokens on every refresh. Catch `RefreshLeaseBusyError` as a transient error, never as "not connected".

Why tokens live in D1 and not manifest secrets: manifest `secrets[]` are read-only at runtime, and refresh rotation needs writes. Per-install D1 is isolated, and the store seals values under the install's own key on top of that (Cloudflare's storage-layer encryption at rest is not protection against a read primitive inside the app itself, which is what the KEK is for).

### 6c. The four files you fill in

The scaffolder generates all four with TODOs; the harvest example shows them filled for a real provider.

**1. `src/lib/oauth.ts`** ([harvest](../examples/harvest/src/lib/oauth.ts)): the provider endpoints, `buildAuthorizeUrl` (add provider-required params: scope, audience, ...), and `completeOAuthCallback` which calls `exchangeAndPersist` and records anything refresh needs later (environment, account id).

**2. `src/lib/store.ts`**: pins the d1-kv stores to your app's table names and wires the token store to your install's `<SLUG>_TOKEN_KEK`. Generated; rarely needs edits.

**3. `src/app/oauth/start/route.ts`** ([harvest](../examples/harvest/src/app/oauth/start/route.ts)): already complete from the scaffold. What it does and why:

- Calls `requireConnectionAdmin(req, env)` from `src/lib/viewer.ts` first, before any D1 read or write. A write (any method but GET, HEAD or OPTIONS) that another page made the browser send gets a 403 `cross_origin_forbidden` before the role check, because the session cookie is shared across `*.sprigr.com`. The connection is install-wide and the install's pages are served to every company member, so whoever completes this flow decides which provider account every agent acts as. A viewer who is not a company owner or admin gets a 403 (401 with no signed-in viewer). The role comes from `resolveViewerContext` in `@sprigr/apps-app-sdk`, never from a query param, form field or cookie. Gate every route you add that changes the install-wide connection (an account, site or workspace picker) the same way, and add it to `__tests__/connection-admin.test.ts`.
- Reads `env.INSTALL_ID` and packs it into the state: this is how the bouncer finds the install.
- Refuses to restart when already connected unless `?reconnect=1` (a drive-by GET must not clobber a pending CSRF).
- Mints a CSRF (`randomHex(16)`), stores it in D1 as `oauth_csrf`, includes it in the state.
- Picks the bouncer URL by environment from the request host (`staging-apps.sprigr.com` means staging) so one bundle serves both environments.

**4. `src/handlers/oauth-callback.ts`** ([harvest](../examples/harvest/src/handlers/oauth-callback.ts)): the tool the bouncer dispatches with `{ code, state, redirectUri, environment, installId }`. The scaffolded version verifies the state's `csrf` against the stored `oauth_csrf` (returning `{ ok: false, error: 'expired_or_unknown_csrf' }` on a missing state or a mismatch, which the bouncer renders as a real error page instead of a false success), then exchanges and persists. Add your post-connect setup after the exchange: resolve the provider account, cache reference data for the settings UI, mint a webhook secret (only if none exists: a reconnect must not rotate a secret the provider still sends), register webhooks. Audit failures somewhere queryable.

Rule: when exchanging the code, use the **bouncer's** `redirectUri` from the dispatch args, not the install's own URL. Providers validate that it matches the authorize step.

### 6d. Runtime token access, refresh, disconnect

- One wrapper so handlers just call `getAccessToken(env)`: build the `ProviderConfig`, hand it `getValidAccessToken(config, tokens(env))`. The scaffolded `tokens()` takes the whole env rather than `env.DB`, because it needs the install's `<SLUG>_TOKEN_KEK` as well as its database. See [harvest's client](../examples/harvest/src/lib/harvest.ts).
- For refresh-token providers, declare a refresh cron in the manifest and a handler that calls your `getAccessToken(env)`; it keeps refresh tokens warm (some providers expire unused ones). Worked example: harvest's `refresh_harvest_tokens` schedule + [src/handlers/refresh-tokens.ts](../examples/harvest/src/handlers/refresh-tokens.ts). The manifest entry:

  ```jsonc
  "schedules": [
    { "name": "refresh_tokens", "cron": "*/45 * * * *", "tool": "refresh_<slug>_tokens", "scope": "per_install" }
  ]
  ```

  plus a `tools[]` entry named `refresh_<slug>_tokens` whose handler default-exports `{ refresh_<slug>_tokens: async (_args, env) => { await getAccessToken(env); return { ok: true }; } }` (catch `OAuthError` and audit failures rather than throwing). Keep `name` equal to `tool`.
- Disconnect: best-effort revoke at the provider, then wipe the token rows. Report partial success rather than failing the wipe on a network error.

---

## 7. Step 5: implement your tools

Each `tools[]` entry points at a handler in `src/handlers/` whose default export maps tool name to `async (args, env) => result`. Inside:

- Get a token via your `getAccessToken(env)`; catch `OAuthError` with `reason: 'revoked'` and return a clear "reconnect required" message.
- Validate args before any network call; return typed errors agents can act on.
- `env.DB` is your per-install D1. `env.SPRIGR` (dispatched handlers only, NOT inline Next.js routes) is the platform surface: `emit`, `collections.*`, `data.*`, `files.*`, `integrations.invoke`, and more (reference §4).
- **Never rebuild the env by spread**: `{ ...env }` on the dispatch path yields `env.DB === undefined` (the bindings live on the prototype). Use plain property access; overlay with `Object.create(env)` if needed.
- Declare `idempotency` on costly or side-effectful tools so a model double-call collapses to one execution (reference §2). Don't retry POSTs in your fetch wrapper for the same reason.
- Provider webhooks: verify signatures with `hmacSha256Hex` + `constantTimeEqual`.
- The scaffold tsconfig is strict, including `noUncheckedIndexedAccess`: index access types as `T | undefined`, so `array[0]` needs a guard. This is deliberate; do not loosen it.

---

## 8. Step 6: settings UI and local verification

`src/app/page.tsx`: show connection status, a Connect button to `/oauth/start` (and a `?reconnect=1` variant), and provider-specific pickers. The scaffolded page shows Connect and Reconnect only to a company owner or admin (`canManageConnection`); keep any picker that changes the install-wide connection behind the same check. The routes enforce the role themselves, so hiding a control only spares a member a 403. Wrap the initial load in try/catch: on a cold install the migrations may not have run yet. For a filterable catalog UI over your app's search index (listings, products, jobs), use `@sprigr/apps-faceted-search` instead of hand-rolling one: see [faceted-search.md](faceted-search.md).

Inline routes get env via `const { env } = await getCloudflareContext({ async: true })`. Do NOT pass a generic type parameter (it is not for env); typing comes from the scaffolded global `CloudflareEnv` augmentation in `src/lib/env.ts`.

Verify:

```bash
pnpm -F <slug> typecheck && pnpm -F <slug> test && pnpm -F <slug> build
pnpm verify:local     # vendor drift + migration immutability
```

### Exercise handlers + OAuth locally with `sprigr app dev`

Before your first publish, run the local harness (CLI >= 0.2.0, Node >= 22.5):

```bash
sprigr app dev --dir apps/<slug>          # defaults: port 8666, install inst_local_dev
```

It emulates the two platform pieces your backend touches, against a per-install D1 backed by a local SQLite file (`.sprigr/dev/` — gitignore it) with your manifest migrations applied:

- **Tool dispatch**: `curl -X POST localhost:8666/__sprigr/tool/<name> -d '<json args>'` runs your handler with the platform's `{ ok: true, result }` envelope and a real env (`DB`, `INSTALL_ID`, your `secrets[]` from `--secrets-file` → `.sprigr/dev/secrets.json` → the environment).
- **OAuth end to end**: register `http://localhost:8666/<slug>/oauth/callback` as a redirect URI on your provider's **dev** OAuth app and set `<PREFIX>_REDIRECT_URI` to it; the consent → csrf-verify → token-exchange → D1-persist loop then runs on your machine, with the bouncer's exact dispatch shape and failure rendering.

**Driving the callback by hand (no provider round-trip):** the harness serves your handlers, NOT your Next.js routes — so `/oauth/start` (which normally stashes the csrf) isn't reachable in dev. Seed and drive it like this:

```bash
# 1. Stash the csrf your /oauth/start route would have written:
curl -X POST localhost:8666/dev/sql -d '{"sql":"INSERT OR REPLACE INTO <slug>_settings (key, value) VALUES (?, ?)","params":["oauth_csrf","dev-csrf-1"]}'
# 2. Mint a matching state blob:
curl "localhost:8666/dev/state?csrf=dev-csrf-1"
# 3. Drive the callback with any code (fake creds -> your provider's invalid-client error proves the loop):
curl "localhost:8666/<slug>/oauth/callback?code=x&state=<state-from-step-2>"
```

The scaffolded callback deletes `oauth_csrf` on a successful match, so re-run step 1 before each success-path attempt. `POST /dev/sql` (`{ sql, params? }`) works for any local-D1 seeding or inspection; it is dev-only, with no platform equivalent.

Handlers re-bundle per request, so edit and re-curl without restarting. `env.SPRIGR.*` throws locally (platform-only); those code paths still need step 9. Apps scaffolded before esbuild was a default devDependency need `pnpm -F <slug> add -D esbuild` once (the harness bundles handlers with esbuild from your app's node_modules).

---

## 9. Step 7: publish and shake down

```bash
pnpm lock:app apps/<slug>                # per-app pnpm-lock.yaml; commit it
sprigr app validate --dir apps/<slug>    # after `sprigr login`: the platform's own checks (offline it is only a partial check)
sprigr app publish --dir apps/<slug> --wait-fanout
```

A publish is a rollout. The server stores the version, then upgrades and rebuilds every install that tracks the latest version (the default for new installs); `--wait-fanout` waits for those builds, and `sprigr app rollout <slug> <version>` reports progress later. Installs pinned to an older version stay put. A first publish has no installs yet, so nothing builds until someone installs it. Reference §5 has the pipeline.

First-time OAuth shakedown:

1. `sprigr app bouncer-status <slug>` — confirms the slug is live on the shared bouncer and prints the callback URL to register with your provider. Exit 0 means ready; the failure output names what to fix (publish missing, `<slug>_oauth_callback` tool undeclared, or app disabled). If a bouncer answers with a raw 404, that environment's bouncer predates `/status` support — check against the other environment or retry after the next platform release.
2. Install the app from the marketplace tab of your portal. Confirm the install URL renders.
3. Seed publisher secrets if you use them: `sprigr app set-publisher-secrets <slug> --secrets '{"<PREFIX>_CLIENT_ID":"...","<PREFIX>_CLIENT_SECRET":"..."}'`
4. Click Connect; sign in at the provider; you should land back on a bouncer success page and see the app connected.
5. Confirm tokens landed: the settings page's connected state is the proxy for rows in `<slug>_secrets`.
6. Exercise one tool end to end via an agent.

Subsequent releases: `pnpm bump <slug> patch`, `pnpm lock:app apps/<slug>` if dependencies changed, `pnpm verify:local`, then publish. Tracking installs upgrade automatically; pinned ones need `sprigr app upgrade <slug>`.

---

## 10. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Tool returns `no_handler` | Install serves an old bundle; often an upgrade blocked by an edited shipped migration | Restore the migration byte-exact; bump + republish |
| Cross-app call returns `400 unknown_tool` | Tool not in `cross_tenant_tools[]` | Add it there too |
| Published but installs unchanged | Version not bumped, or the install is pinned | `pnpm bump <slug>` and republish; `sprigr app upgrade <slug>` for a pinned install |
| Publish rejected: `secrets entry "X" has invalid type "string"` | Used `"string"` | Use `"secret"` (or `"text"` for a non-sensitive value) |
| Publish rejected on schedules | Kebab-case name, wrong scope value, or dangling `tool` reference | snake_case; `per_install`/`per_tenant`; tool must exist with a handler |
| `state.installId === 'unknown'` at the bouncer | Stale build without the INSTALL_ID binding | Upgrade the install to rebuild |
| Provider: redirect URI mismatch | Bouncer URL not registered (staging and prod are DIFFERENT URLs), or a stale flow | Register both; restart the flow fresh |
| Bouncer shows `expired_or_unknown_csrf` | Replayed/stale consent link, or two parallel starts | Restart from the settings page |
| Publish build fails to resolve an import that works locally | `workspace:*` dep or direct `packages/*` import | Use the published `@sprigr/apps-*` npm dep (exact pin); vendor only a package that is not on npm |
| `env.DB` undefined in a handler | Env rebuilt by spread | Plain property access; `Object.create(env)` to overlay |

---

## 11. Who does what

| Responsibility | Sprigr platform | Your app |
|---|---|---|
| Stable OAuth redirect URI + callback dispatch | bouncer | |
| Code exchange, refresh, token persistence | | kit `oauth-utils` + your four files |
| Token storage | allocates per-install D1 | writes via `d1-kv` stores |
| Secrets delivery | binds manifest `secrets[]` at build | declares them; seeds via `set-publisher-secrets` |
| Migrations | runs `migrations[]` after every build | authors them (immutable once published) |
| Scheduled fires | cron dispatcher | `schedules[]` + handler |
| Agent discovery of your tools | ingests `docs[]` into search | authors `docs[]` + tool descriptions |
| Build | build-runner on install/upgrade | `sprigr app publish` + version bump |
