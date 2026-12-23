# Sprigr Marketplace App Development

End-to-end guide for building, publishing, and shipping a marketplace app on the Sprigr platform. This is the conceptual companion to the hands-on [build-guide](build-guide.md): the build-guide walks you through one app step by step, this page explains the platform surface each step touches (manifest, runtime bindings, publish pipeline, OAuth bouncer, durable jobs).

## TL;DR

- A marketplace app is a **Next.js app** (Astro and Remix also work) that runs on the Sprigr platform via Cloudflare **Workers-for-Platforms** (WFP), one isolated script per install.
- You build apps in **this kit** (`sprigr-app-kit`): scaffold with `pnpm create:app <slug>`, and each app lives in `apps/<slug>/` with a `sprigr-app.json` manifest, a Next.js source tree, and migrations.
- You publish via `sprigr app publish --dir apps/<slug>` (the `@sprigr/cli` package on npm). The platform compiles the source files into a per-install WFP script in a container build job.
- Per-install state lives in a per-install **D1 database** (`env.DB`) bound at upload time. The manifest declares migrations; the platform runs them after every successful build.
- Every install gets its manifest **secrets** plus a set of runtime bindings stamped at upload time (`INSTALL_ID`, `COMPANY_ID`, `APP_SLUG`, an install token, the platform base URL) and the `env.SPRIGR.*` runtime object.
- OAuth flows through the **shared bouncer** at `oauth-bouncer.sprigr.com`. One redirect URI per environment; the bouncer dispatches the callback back to the correct install via the WFP dispatcher namespace.
- **Never buffer a file.** An app worker has about 128 MB, and a tool call must finish in 28 s (reads) or 25 s (writes). Stream a provider's body into `env.SPRIGR.files.putStream` (always pass `length`; cap 200 MB) and return a `file_key` plus `files.url`, never the bytes. Recipe and limits: "Large files: stream, never buffer" in [platform-reference](platform-reference.md); longer transfers go in a durable job ([section 2c](#2c-durable-jobs--the-scoped-store)).

---

## 1. Repo layout

The kit is a Turborepo monorepo. Your app is one directory under `apps/`:

```
sprigr-app-kit/
├── apps/
│   └── my-crm/                            # one app per directory (pnpm create:app my-crm)
│       ├── sprigr-app.json               # the manifest (source of truth)
│       ├── package.json                  # name, version, dependencies (npm-installable)
│       ├── tsconfig.json
│       ├── migrations/
│       │   └── 0001_init.sql             # per-install D1 migrations
│       └── src/
│           ├── app/                      # Next.js app router
│           │   ├── page.tsx              # SSR settings UI for this install
│           │   ├── layout.tsx
│           │   ├── oauth/start/route.ts  # GET /oauth/start  → builds authorize URL
│           │   └── api/internal/...      # internal routes (cron triggers, etc.)
│           ├── handlers/                 # the manifest's `handler` modules
│           │   ├── my-crm-tool.ts        # the agent tool handler
│           │   ├── oauth-callback.ts     # dispatched by the bouncer
│           │   └── webhook.ts            # dispatched on /__sprigr/webhook/<tool>
│           └── lib/
│               ├── env.ts                # declare global { interface CloudflareEnv extends MyEnv {} }
│               ├── client.ts             # provider API client
│               ├── store.ts              # per-install D1 helpers
│               └── oauth.ts              # OAuth glue
├── packages/                             # shared packages - published to npm as @sprigr/apps-*
│   ├── app-sdk/                          # types + crypto + state codec
│   ├── oauth-utils/                      # generic OAuth code-exchange + refresh helpers
│   ├── d1-kv/                            # D1-backed token / settings stores
│   └── ...                               # sync-cursor, dedup-latch, webhook-registry, faceted-search
├── tools/                                # scaffolder + sync-vendor + version/migration guards
├── examples/                             # reference apps (harvest, showcase, mock-warehouse, ...)
├── docs/                                 # this file + the rest of the kit docs
├── package.json
├── pnpm-workspace.yaml
└── turbo.json
```

### How shared code reaches your app: exact-pinned npm packages (preferred), vendoring (fallback)

The marketplace build-runner installs your `package.json` with **npm** in a fresh sandbox - no monorepo context, no `workspace:*` resolution. So you **cannot** `workspace:*`-import from sibling `packages/*`:

```ts
// BAD - works locally with pnpm workspace, breaks on publish
import { encodeState } from '@sprigr/apps-app-sdk';   // via workspace:*
```

There are two supported ways to get shared code into a published app:

**1. Depend on the published npm packages (preferred, and what you want).** Every kit package publishes to npm as `@sprigr/apps-*`, so the build sandbox installs them from your app's lockfile like any other dependency. The scaffolder wires these in for you. **Pin them exactly** (`"@sprigr/apps-oauth-utils": "0.3.1"`, no caret), so the helper code you tested is the code you ship. Upgrading a helper is a deliberate app release: bump the pin, bump the app version, publish. See [publishing.md](publishing.md) for the full rationale.

**2. Vendor the source (fallback, for a package that is not on npm).** No package in `packages/` is in that position today, so you should not need this. It stays documented because a future package might not be publishable, and because apps that predate a package's first publish still carry a mirror. The mechanism: declare which packages you want in your app's `package.json`, then run the sync script to copy their source into `src/lib/vendor/`.

```jsonc
{
  "name": "my-crm",
  "sprigrVendor": ["timezone-picker"]
}
```

```bash
pnpm sync:vendor            # mirror packages/<pkg>/src → apps/<app>/src/lib/vendor/<pkg>
pnpm sync:vendor --check    # exit 1 if any vendored copy has drifted (wire into CI)
```

Import from the relative path: `import { TimezoneSelect } from "../lib/vendor/timezone-picker"`. The publish bundles only what's under `apps/<app>/`, so the vendored copy ships and the workspace dependency does not. Each vendored directory gets an auto-generated `VENDORED.md` reminding readers the canonical source lives under `packages/`.

**Do not mix the two mechanisms in one app** - either depend on the npm package or vendor it, never both. Tooling source: [`tools/sync-vendor.mjs`](../tools/sync-vendor.mjs). Both the vendor-drift and migration-immutability guards run under `pnpm verify:local`.

## 2. The manifest - `sprigr-app.json`

Single source of truth. Validated server-side at publish.

```jsonc
{
  "sprigr_app": { "version": "1" },
  "metadata": {
    "name": "My CRM",
    "slug": "my-crm",
    "version": "0.1.0",
    "description": "Connect My CRM for contact sync, deals, ...",
    "author": { "name": "Your Company", "email": "you@example.com" },
    "category": "crm",
    "tags": ["crm", "contacts", "..."],
    "agent_routing": "Contact lookups and deal updates: my_crm; bulk contact sync: my_crm_sync_contacts."  // optional, see below
  },
  "kind": "integration",                     // 'integration' | 'tool' | 'agent'
  "runtime": {
    "entry": "src/app/page.tsx",             // SSR entry - must match the Next.js page
    "tier": "ssr",                           // 'ssr' | 'static'
    "framework": "next"                      // 'next' | 'astro' | 'remix' | 'static'
  },
  "permissions": {
    "scopes": ["tools:register"],          // platform scopes only; env.SPRIGR.data needs none
    "network_domains": [                     // every host fetch() calls; undeclared hosts are logged now, refused later
      "api.example.com", "login.example.com"
    ]
  },
  "secrets": [                               // populated per-install via portal/CLI
    {
      "key": "PROVIDER_CLIENT_ID",
      "label": "Provider OAuth client_id",
      "type": "secret",                      // "secret" (masked) or "text"; anything else fails validation
      "required": true,
      "description": "..."
    }
  ],
  "migrations": [
    {
      "file": "migrations/0001_init.sql",    // path relative to the app dir
      "version": 1,
      "description": "Per-install schema for tokens + sync state + audit"
    }
  ],
  "docs": [
    { "file": "docs/composites.json" }       // AI-facing docs shipped with the app - see §2b
  ],
  "schedules": [
    {
      "name": "refresh_tokens",              // snake_case, kebab is rejected
      "cron": "*/45 * * * *",
      "tool": "refresh_provider_tokens",     // must match a tools[].name
      "scope": "per_install"                 // 'per_install' (default) or 'per_tenant'; anything else is rejected
    }
  ],
  "tools": [
    {
      "name": "my_crm",                      // snake_case; prefix with your slug: agents see every app's tools in one namespace
      "description": "...",
      "handler": "src/handlers/my-crm-tool.ts",   // path relative to app dir; built into __sprigr_handlers.js
      "input_schema": { /* JSON Schema for the tool args */ }
    },
    {
      "name": "my_crm_sync_contacts",
      "description": "...",
      "handler": "src/handlers/sync-contacts.ts",
      "effects": "write",                     // optional; forces the write dispatch tier - see below
      "input_schema": { /* JSON Schema for the tool args */ }
    },
    {
      "name": "my_crm_oauth_callback",        // dispatched by the bouncer
      "description": "Completes the My CRM OAuth connection. Called by the platform only.",
      "handler": "src/handlers/oauth-callback.ts",
      "internal": true,                       // bouncer-only: keep it off the agent tool list
      "input_schema": { /* { code, state, redirectUri, environment }, state required */ }
    }
  ]
}
```

**Handler files export an object keyed by tool name.** The build merges the default export of every `handler` file into one map and dispatches `/__sprigr/tool/<name>` to `map[name]`. Write `export default { my_crm: async (args, env) => { ... } }`. A default-exported function has no keys, so every call to it answers `404 no_handler`. One file may export several tools.

**Common schema gotchas:**
- `secrets[].type` is `"secret"` or `"text"`. `"string"` is rejected with `secrets entry "X" has invalid type "string"`.
- `schedules[].name` must be snake_case. `refresh-tokens` is rejected; `refresh_tokens` works.
- `schedules[].scope` is `"per_install"` (default: one fire per install) or `"per_tenant"` (one fire per company, even if the app is installed more than once). Any other value fails publish.
- `runtime.tier` defaults to `"ssr"` (`"static"` for plain HTML). Always set `runtime.framework` (`next`, `astro`, `remix` or `static`): an `ssr` app without it is built as static and fails at build time, not at publish.
- `permissions.network_domains` lists every domain `fetch()` calls, including OAuth login hosts. Today the platform logs calls to undeclared hosts; once its egress fence moves to enforce mode they will be refused, so declare every host now.
- `tools[].handler` paths are **relative to the app dir**, not the bundle root. The build-runner adapter resolves them when generating `__sprigr_handlers.js`.

### Declaring a tool's side effects (`tools[].effects`)

The platform decides which **dispatch tier** a tool call lands on from the tool's NAME: a recognised read verb prefix (`list_`, `get_`, `search_`, `find_`, ...) is a read, and anything else is a write. The tier is not cosmetic. A read gets a slightly longer dispatch budget and is **blind-retried** when the dispatch times out or the Durable Object serving your app disconnects; a write gets the shorter budget, is never retried automatically, and has an idempotency token forwarded to it.

That heuristic reads a name, not intent, so it is blind in one direction: a tool that mutates but is named like a read is eligible for the blind retry. A `find_or_create_customer` that timed out after the create half had already run got re-dispatched and created a second record.

Declare `effects: "write"` on any tool whose action mutates and whose name does not obviously say so:

```jsonc
{
  "name": "crm_sync_contacts",
  "handler": "src/handlers/sync-contacts.ts",
  "effects": "write",
  "input_schema": { /* ... */ }
}
```

Typical candidates: `*_or_create_*` composites, `sync_*`, `reconcile_*`, and any create hiding behind a read verb (`list_and_stage_batch`). Plain `create_*` / `update_*` / `delete_*` names are already classified as writes and need nothing.

- **Declaring it forces the write tier** regardless of the name: shorter budget, no automatic retry on a dispatch timeout or a DO disconnect, idempotency token forwarded.
- **Omitting it changes nothing.** The name heuristic decides, exactly as it does for every app published so far. This field is opt-in and inert until you set it.
- **`"read"` is honoured, except for the retry.** On a read-only tool whose name is not a read verb (`preview_*`, `query_*`), it buys the read dispatch budget and timeout wording, lets the tool run in Plan Mode, and skips the chat-turn approval card (decision 0294). The blind retry still goes by the name, so a read tool should still carry a read-verb name where it can. The platform takes the declaration as stated, so declare `"read"` only on a tool that never writes. Today publish still logs a server-side warning calling a `"read"` declaration ignored; that warning is out of date.
- **A value other than `"write"` or `"read"` is ignored with a publish-time warning**, never a rejection. So is a `"write"` on a read-shaped name (honoured on purpose, but usually a hint the name misdescribes the action). The warning is logged server-side, so it will not show up in the CLI's publish response.

In TypeScript the field is on `ManifestToolLike` in `@sprigr/apps-app-sdk`, typed `AppToolEffectsDeclaration`.

A tool that writes to another system needs more than the tier: when to ask a person first, how to stop a retry writing twice, and what to answer when a write failed or may have landed. All of that is in [write-protection](write-protection.md); read it before you write the handler.

### Telling agents which of your tools to use (`metadata.agent_routing`)

**`metadata.agent_routing`** (optional string). One plain sentence telling agents which of THIS app's tools answer which requests. At most 300 characters after trimming; blank counts as absent. It is shown under your app's namespace in the code_mode tool catalog of every agent in every company that installs the app, as `Routing (from the app): <text>`, so agents pick your tools over generic platform tools before they ever call `tools.describe`.

The Dropbox app's line (sprigr-apps `apps/dropbox/sprigr-app.json`):

```jsonc
"metadata": {
  "slug": "dropbox",
  "agent_routing": "For a file in the user's Dropbox, work in place: new Word or Excel files with dropbox_create_document, conversions with dropbox_convert_file, scanned text with dropbox_ocr, camera and EXIF details with dropbox_extract_file_metadata; never download it into the sandbox first."
}
```

Publish refuses a value that:

- is not a string;
- has a line break, control character or invisible character;
- contains a backtick, `<`, `>`, `{`, `}`, or call syntax like `x.y(`;
- contains a URL, `www.`, a domain name, an IP address or an email address (file extensions such as `.docx` or `.pdf` are fine);
- or contains a snake_case name that is not a tool declared in this manifest's `tools[]` (matched case-insensitively).

`sprigr app validate` runs the same check from the first CLI release after 0.3.6; the published 0.3.6 predates it, so until then only publish catches a bad value. A value is refused, never cut. Name only your own tools, and describe what to avoid in words, not by naming platform tools: the Dropbox line says "never download it into the sandbox first" rather than naming the platform's file tools, which would be refused as undeclared names. Takes effect when an install picks up the version that declares it. Platform side: sprigr-team decision 0153 (sprigr-team#10093).

### Shared webhooks: one delivery URL for the whole app (`webhooks[].shared`)

Some providers allow exactly one webhook URL per developer app, set by hand in their developer portal: Xero, Intuit QuickBooks, Dropbox. Every install of your app then delivers to that one URL, which the per-install receiver (`/webhook/marketplace/<installId>/<path>`) cannot serve. Mark the webhook `shared` and the platform gives your app one URL, verifies each delivery once, and fans it out per tenant:

```
https://webhooks.sprigr.com/webhook/marketplace/app/<slug>/<path without its leading slash>
```

The Dropbox declaration (sprigr-apps `apps/dropbox/sprigr-app.json`, `webhooks`):

```jsonc
"secrets": [
  { "key": "DROPBOX_APP_SECRET", "label": "Dropbox app secret", "type": "secret",
    "required": true, "publisher_provides": true }
],
"webhooks": [{
  "path": "/notify",
  "handler_tool": "dropbox_handle_webhook",
  "signature": {
    "type": "hmac",
    "header": "X-Dropbox-Signature",
    "algorithm": "sha256",
    "encoding": "hex",                     // required with shared: the platform re-signs in this encoding
    "secret_ref": "DROPBOX_APP_SECRET"     // must be a publisher_provides secret
  },
  "shared": {
    "events_path": "list_folder.accounts", // where the events array is
    "tenant_key": "$",                     // each event IS the tenant id
    "challenge_query": "challenge",        // answer Dropbox's GET ?challenge=<token>
    "omit_paths": ["delta"]                // drop a field that lists every tenant's ids
  }
}]
```

| `shared` field | Required | Meaning |
|---|---|---|
| `events_path` | yes | Dot-path to the events array in the delivered body (Xero: `events`), or `$` when the body itself is the array (Intuit CloudEvents posts a bare JSON array). The per-tenant body your handler gets keeps the same shape. |
| `tenant_key` | yes | Dot-path within one event to its tenant id (Xero: `tenantId`; QuickBooks: `intuitaccountid`), or `$` when the event itself is the tenant id. Dropbox delivers `{ "list_folder": { "accounts": ["dbid:...", ...] } }`, so with `events_path: "list_folder.accounts"` every event is a bare string and `tenant_key: "$"` routes on the string. An event with no non-empty string tenant id is skipped, and the skip is logged. |
| `challenge_query` | no | Query parameter that carries the provider's GET verification challenge (Dropbox: `challenge`). A GET on the shared URL with this parameter is answered 200 with the parameter's value as a `text/plain` body plus `X-Content-Type-Options: nosniff`; nothing is dispatched and nothing is written. A GET without the parameter, or on a shared webhook that does not declare one, gets 404. Must match `^[A-Za-z0-9_]{1,32}$`. |
| `omit_paths` | no | 1 to 8 dot-paths (segments of `[A-Za-z0-9_-]`) removed from each per-tenant body before it is re-signed, for fields outside `events_path` that list ids for every tenant in the delivery and so cannot be split per tenant. Dropbox: `["delta"]`, whose `delta.users` carries the legacy numeric user ids of every account in the batch; without it each install would see the other tenants' ids. Not valid with `events_path: "$"` (a bare-array body has no other fields), and no entry may equal, contain or sit inside `events_path`. |

Publish also requires `signature.type: "hmac"` (the default), `signature.encoding` set to `"hex"` or `"base64"`, and a `secret_ref` naming a `publisher_provides` secret, because there is no install to scope the key to. Seed it once with `sprigr app set-publisher-secrets <slug>`; until it is seeded every delivery is refused with 401. The receiver reads the `shared` block from your app's latest approved version, not from each install's pinned version.

**What the platform does with a POST.** It verifies the signature header once over the raw body (missing header, unseeded secret or bad digest: 401, nothing dispatched). If `events_path` holds no events, as in a provider's intent-to-receive check, it answers 200 and dispatches nothing. Otherwise it answers the provider 200 at once and fans out in the background: it groups the events by tenant id, looks up the installs that registered each tenant, builds a per-tenant body (the delivered body minus `omit_paths`, with only that tenant's events at `events_path`), re-signs it with the same publisher secret in your declared algorithm and encoding, and dispatches it to each install's `handler_tool`. Every response to the provider is status-only (Xero rejects a webhook response that has a body), except the challenge echo.

**What your handler receives.** `args.body` is the per-tenant JSON (Dropbox: `{"list_folder":{"accounts":["dbid:..."]}}`), not the provider's original bytes. Verify the platform's signature over `args.body` with the same publisher secret before trusting a byte of it, the way a direct delivery would be verified. The signature is in your declared header, lowercased (`args.headers['x-dropbox-signature']`), and mirrored in `args.headers['x-sprigr-webhook-signature']`. Those two and `content-type` are the only headers a fan-out dispatch carries; `forward_headers` has no effect on it.

**A failed handler is not retried by the provider.** The provider was acked before your handler ran. The platform logs a rejected or failed dispatch (`shared_app_webhook.handler_rejected`, `shared_app_webhook.dispatch_failed`), but those events are not redelivered, so keep a schedule that catches up from the provider's own cursor. Dropbox keeps its 15-minute schedule as that backstop.

**Registering tenants.** The platform only routes a tenant whose id an install has registered:

```ts
// at connect, once you know the provider's tenant id, and again periodically
await env.SPRIGR.registerWebhookTenant(accountId, { path: '/notify' }); // -> { ok: true }
```

- Call it at connect and again on a schedule (Dropbox re-registers each account at most once a day from its token schedule), so a lost mapping heals itself. It is idempotent.
- The install's pinned manifest must declare a shared webhook, at `path` when you pass one, or the call fails with `400 webhook_not_shared`. An uninstalled or inactive install gets `404 install_not_found_or_inactive`. Any non-2xx throws.
- The mapping is per app and tenant id, not per path: `path` only narrows that check.
- Several installs may register the same tenant, and each gets its own copy of that tenant's events. An event for a tenant no install registered is dropped and logged.
- There is no unregister call. Uninstall removes the install's mappings. After a disconnect, have the handler ignore tenants with no live connection.
- `registerWebhookTenant` is not in `@sprigr/apps-app-sdk`'s types and is absent on older wrapper builds: declare it as optional on your env type and feature-detect it (`typeof env.SPRIGR?.registerWebhookTenant === 'function'`), as the Dropbox app does.

Platform side: sprigr-team#10043 (`challenge_query`, `tenant_key: "$"`, `omit_paths`), on top of the original Xero receiver. Runnable sample: `examples/showcase` `onShared` / `registerSharedTenant` (see the [capability cookbook](capability-cookbook.md)).

## 2b. Shipping AI-facing docs (`docs[]`)

Your app can ship its own documentation so agents discover how to use it by search, instead of you hand-authoring docs into a platform repo. Each `docs[]` entry points to a JSON file (under `docs/`) containing an array of doc objects. At publish, the platform validates them and ingests them into a shared app-docs search index, **isolated per app by an `app_id` facet**. Agents find them via their normal docs search, scoped to the apps their tenant has installed - so an agent only ever sees your app's docs, and they travel with the app version.

**Why bother:** without this, an agent reasons blind about your tools (it may even distrust a tool it can see, because no docs corroborate it). A good `docs/` set turns "I don't think that's a real action" into "use `create_lead_full` - one call, replaces the 4-call chain."

Manifest entry (just the file path - content lives in the file):
```jsonc
"docs": [ { "file": "docs/composites.json" } ]
```

Doc-object shape (one concept per object, recipe-first; the platform injects `app_id`/`app_slug`/`app_version` and maps `keywords` → `_keywords` at ingest - don't set those yourself):
```jsonc
[
  {
    "objectID": "create-lead-full",          // kebab/snake-case, unique within the app
    "title": "create_lead_full - log a lead in one call",  // <= 80 chars, lead with the noun
    "content": "Log a cold enquiry in one call: finds-or-creates the customer + site…",  // recipe-first
    "category": "reference",                  // 'guide' | 'reference' | 'entity' (default 'reference')
    "keywords": "lead, intake, create_lead_full, one call, prospect"  // 15-30 comma-separated terms
  }
]
```

**Caps + validation** (publish is rejected on violation): ≤ 20 doc files, ≤ 100 objects total, ≤ 4000 chars per `content`; `objectID` must be lowercase kebab/snake and unique across all your docs files; each file must be a JSON array. `sprigr app validate` checks only the declaration shape; publish checks that each file is in the upload and parses, and validates the content.

**Lifecycle:** every publish **replaces** your app's docs (upsert new, prune removed), so deleting an object from the file removes it from the index on the next publish. Deleting the app prunes all its docs. Ingestion is best-effort - a search hiccup logs but never fails your publish.

**Authoring guidance:** one concept per object, a one-sentence summary first, the runnable invocation next, then failure modes; keep each under ~400 words and split if longer.

## 2c. Durable jobs + the scoped store

For work that outlives a single request - a multi-minute sync, a browser-automation flow, anything that has to sleep, retry, or pause for a human - the platform gives you **durable jobs**. You declare a job in the manifest and implement it as a **step function**: a regular `tools[]` entry the platform dispatches once per step through the existing `/__sprigr/tool/<tool>` path. The platform owns durability (the run survives restarts), per-step retries, durable sleep, waiting for an external signal, state persistence, status queries, and lifecycle events. You own the step logic. Because it rides the tool-dispatch path, a job works against an already-deployed bundle the moment the manifest declares it - no new handler wiring.

A companion **scoped store** (`env.SPRIGR.store`) gives jobs state that outlives one run and, optionally, is shared across every install of your app (the motivating case: a login/cookie session an ops job maintains and every install reuses - per-install D1 can't express cross-install state).

### Manifest: declare the job and the scope

```jsonc
{
  "permissions": {
    "scopes": ["tools:register", "sprigr.jobs"]   // 'sprigr.jobs' is REQUIRED for jobs + store
  },
  "tools": [
    {
      "name": "provision_step",                    // the STEP FUNCTION - a normal tool
      "description": "One step of the provisioning job",
      "handler": "src/handlers/provision.ts",
      "input_schema": { /* receives { job: {...} } - see below */ }
    }
  ],
  "jobs": [
    {
      "name": "provision_partner_app",             // lowercase snake_case, unique within the app
      "tool": "provision_step",                    // MUST name a tools[] entry (its step function)
      "description": "Provision a partner dashboard app end-to-end",
      "timeout_minutes": 120,                       // whole-job wall clock. default 60, max 10080 (7d)
      "step_timeout_seconds": 90,                   // per-step dispatch wall. default 60, range 5..270
      "max_steps": 100,                             // runaway guard. default 200, max 450
      "retries": {                                  // per-STEP retry policy
        "limit": 5,                                 // attempts after the first failure. default 3, max 10
        "delay_seconds": 10,                        // base delay. default 10, max 3600
        "backoff": "exponential"                    // 'constant' | 'linear' | 'exponential' (default)
      }
    }
  ]
}
```

**Manifest gotchas (publish is rejected on violation - `validateJobs` runs inside `validateManifest`):**
- `jobs[].name` must be lowercase snake_case and unique within the app; ≤ 20 jobs per manifest.
- `jobs[].tool` must reference a declared `tools[]` entry. A job pointing at a missing tool is a publish-time error.
- All numeric fields are range-clamped to the caps above; an out-of-range value is rejected.
- `permissions.scopes` must include `"sprigr.jobs"`. The tenant consents to "this app runs long background work" at install time; the scope is checked against the install's `granted_scopes` on every runtime call, so revoking it stops new runs without a redeploy.

### The step-function contract

Every dispatch, your step-function tool receives `args.job` and returns a **directive**.

```ts
// src/handlers/provision.ts
export default {
  provision_step: async (args, env) => {
    const { id, name, step, attempt, params, state, signal } = args.job;
    // step:    monotonic 0-based counter
    // attempt: 1-based dispatch attempt of THIS step (resets when the step advances)
    // params:  immutable, supplied at jobs.start
    // state:   whatever the previous step's directive persisted (null on step 0)
    // signal:  present ONLY on the dispatch right after a `wait`:
    //          { delivered: true, payload } if jobs.signal resumed it,
    //          { delivered: false } if the wait timed out

    if (step === 0) {
      const session = await ensureLogin();                       // do one increment of work
      return { op: 'continue', state: { session }, label: 'logged in' };
    }
    // ...
    return { op: 'complete', result: { appId } };
  },
};
```

The directive union:

| directive | effect |
|---|---|
| `{ op: 'continue', state?, label? }` | persist `state`, dispatch the next step immediately (omit `state` to carry the previous state forward) |
| `{ op: 'sleep', seconds, state?, label? }` | persist `state`, sleep durably (`seconds` 1..86400), then dispatch the next step |
| `{ op: 'wait', reason?, timeout_seconds?, state?, label? }` | park the run until `jobs.signal(jobId, payload)` arrives OR `timeout_seconds` elapses (default 86400, max 604800). The next step's `job.signal` says which happened. This is the human-in-the-loop / external-event primitive (OTP entered, approval arrived, webhook fired) |
| `{ op: 'complete', result? }` | terminal success; `result` is stored and returned by `jobs.get` |
| `{ op: 'fail', error?, retryable? }` | terminal failure. With `retryable: true` the **step** is retried per the policy instead (equivalent to throwing) |

A thrown error or a non-2xx response **retries the step** per the declared `retries` policy; when retries exhaust, the job fails.

> **At-least-once, so make each step idempotent.** The platform may re-dispatch a step whose response was lost after the work already happened. Key any external side effect on `job.step` (plus a dedupe key), or make the effect naturally idempotent. A step whose response is already persisted is reconstructed from the row without re-dispatching, but a step that ran and never returned WILL run again.

`label` on any non-terminal directive is surfaced by `jobs.get`/`jobs.list` as progress (≤ 256 chars). Payload caps: `params` ≤ 32KB, `state` and `result` ≤ 128KB, `error` ≤ 8KB - a step whose `state`/`result` exceeds the cap fails the job.

**Config is snapshot at start.** The job's timeouts, `max_steps`, and retry policy are stamped onto the run when it starts, so a version upgrade mid-flight can't change an in-flight run's behavior.

### App-side API - `env.SPRIGR.jobs`

Call these from any route or handler (all calls carry the per-install bearer and the `sprigr.jobs` scope):

```ts
const { env } = await getCloudflareContext({ async: true });

// Start a run. name MUST match a manifest jobs[].name.
const { ok, existing, job } = await env.SPRIGR.jobs.start({
  name: 'provision_partner_app',
  params: { partnerEmail },
  idempotencyKey: `provision:${partnerEmail}`,   // optional - see below
});

await env.SPRIGR.jobs.get(job.job_id);           // full record { job_id, name, status, label,
                                                 //   waiting_reason, step_count, params, state,
                                                 //   result, error, ... }
await env.SPRIGR.jobs.list({ name, status, limit });   // lean records; limit capped at 50
await env.SPRIGR.jobs.signal(jobId, payload);    // resume a run parked by a `wait` (no-op-safe if not waiting)
await env.SPRIGR.jobs.cancel(jobId);             // cancel the run
```

Statuses: `queued | running | sleeping | waiting | completed | failed | cancelled`.

- **Idempotent starts.** Pass `idempotencyKey` (non-empty string, ≤ 256 chars) and a re-start with the same key returns the existing run with `existing: true` - no duplicate. Race-safe: a concurrent start with the same key still resolves to the one run.
- **Concurrency cap.** An install may have at most **10 active** (non-terminal) runs. Start #11 returns `too_many_active_jobs` (429) until one finishes or is cancelled.
- **Cancel semantics.** `queued`/`sleeping`/`waiting` runs finalize immediately. A `running` step is **never killed mid-flight** - the cancel flag lands at the next step boundary (every step re-reads the row, so cancels and uninstall CASCADEs are honored there).

### Lifecycle events - subscribe instead of polling

Terminal transitions emit marketplace events **pinned to the owning install**, so you can react without polling `jobs.get`:

- `sprigr.job.started` - on start
- `sprigr.job.completed` / `sprigr.job.failed` / `sprigr.job.cancelled` - on the terminal transition

Subscribe via `events.subscribes[]` (self-subscription is allowed - the event your own app emitted routes back to a tool you name):

```jsonc
"events": {
  "subscribes": [
    { "event": "sprigr.job.completed", "handler_tool": "on_job_done" }
  ]
}
```

Finalization is transition-guarded, so each terminal event fires exactly once (no double delivery on retry/replay).

### Event handlers: the 25 s limit and opt-in redelivery

An event handler (any `events.subscribes[]` `handler_tool`, lifecycle or app-emitted) must answer within **25 s**. A handler that runs past it is recorded as `dispatch_timeout` and, by default, never sees that event again. Make the handler fast first: do the minimum, and hand long work to a durable job.

If a handler cannot always fit, opt that subscription into one redelivery path with `idempotent_on`:

```jsonc
"events": {
  "subscribes": [
    { "event": "acme.order.created", "handler_tool": "on_order_created", "idempotent_on": "event_id" }
  ]
}
```

A timed-out delivery is then re-sent after about 60 s, and once more after 120 s if that also fails (at most two redeliveries). The handler gets the same `args.eventId` and `args.payload` each time.

**Key the work itself on the event id, not a "seen" flag.** The cut-off attempt may have stopped part-way or never started the work, so a handler that records "seen" and returns early on the redelivery loses the work. Write the result with the event id as its key (`INSERT ... ON CONFLICT(event_id) DO NOTHING`), pass the event id as the idempotency key to an outside API, or use a claim row you mark `done` only after the work, skipping when it is done. Declaring `idempotent_on` without once-only work double-applies on redelivery.

The platform guide `guide-marketplace-event-timeout-redelivery` (agent docs) has the same rules plus the audit rows to look for.

### The scoped store - `env.SPRIGR.store`

A small key/value store for state that outlives a single run. Values are strings (`JSON.stringify` objects yourself), ≤ **128KB**, with an optional TTL.

```ts
await env.SPRIGR.store.put('cookie-jar', JSON.stringify(jar), { ttlSeconds: 3600 });
const raw = await env.SPRIGR.store.get('cookie-jar');          // string or null
await env.SPRIGR.store.delete('cookie-jar');
const keys = await env.SPRIGR.store.list({ prefix: 'session:' });
```

Two scopes, selected via `opts.scope`:

- **`company`** (default) - namespaced to `(app, company)`. Always safe; matches the per-install model. Needs only the base `sprigr.jobs` scope.
- **`publisher`** (sensitive) - namespaced to `(app, publisher_company_id)`, **shared across every install of your app**. This is how a durable job shares one login/cookie session across all installs. It is double-gated:
  1. the install must have the stricter **`sprigr.jobs:publisher`** scope in `permissions.scopes` (in addition to the base `sprigr.jobs`);
  2. the namespace owner id is resolved **server-side** from the install → app → publisher - never taken from the caller. A caller that lies about scope or ids cannot cross the boundary.

```jsonc
// to use publisher scope, declare BOTH:
"permissions": { "scopes": ["tools:register", "sprigr.jobs", "sprigr.jobs:publisher"] }
```

```ts
// then pass the scope explicitly:
await env.SPRIGR.store.put('publisher-session', blob, { scope: 'publisher' });
const shared = await env.SPRIGR.store.get('publisher-session', { scope: 'publisher' });
```

A `publisher`-scoped call without the `sprigr.jobs:publisher` grant returns `publisher_scope_not_granted` (403).

## 2d. App cards (interactive chat cards)

A tool response may include a reserved top-level **`_artifacts`** array. Entries shaped `{ type: 'panel', panelKind: 'app_card', title, panelData }` render as **native interactive cards** in the portal chat: images, labeled fields, a table, and action buttons that execute your tools directly. Cards are **stripped from what the LLM sees**, so your JSON response must still be the complete answer on its own - the card is a presentation layer for the human, not a channel to the agent.

```ts
// a tool handler: return your normal response, plus the card
const response = { ok: true, order };            // what the agent reads
return {
  ...response,
  _artifacts: [{
    type: 'panel',
    panelKind: 'app_card',
    title: `Order ${order.number}`,
    panelData: {
      card_id: `order-${order.id}`,              // STABLE per subject - reuse on re-render
      title: `Order ${order.number}`,
      subtitle: order.customer_name,
      images: [{ url: order.photo_url, alt: 'Product photo' }],   // https:// only
      fields: [
        { label: 'Status', value: order.status, tone: 'warning' }, // 'default' | 'success' | 'warning' | 'danger'
        { label: 'Total', value: `$${order.total}`, badge: 'net' },
      ],
      table: { columns: ['SKU', 'Qty'], rows: order.lines.map(l => [l.sku, String(l.qty)]) },
      actions: [{
        id: 'approve',
        label: 'Approve',
        variant: 'primary',                      // 'primary' | 'secondary' | 'danger'
        tool: 'orders',                          // must name one of YOUR tools[] entries
        args: { action: 'approve', order_id: order.id },
        confirm: 'Approve this order?',          // renders a two-click confirmation
        disable_after: 'all',                    // 'this' | 'all' - which buttons disable on success
      }],
      state: 'active',                           // 'active' | 'completed' | 'failed'
      footer: `myapp · order ${order.id}`,
    },
  }],
};
```

`card_id` and `title` are required; `subtitle`, `images` (`[{url, alt?}]`), `fields`, `table`, `actions`, `state`, `state_note` (short status line shown with the state), and `footer` are optional. Unknown keys are stripped.

**Caps** (enforced platform-side; a violating entry is dropped, never partially rendered):

| Cap | Limit |
|---|---|
| Cards per tool result | 3 |
| Serialized `panelData` | 32KB |
| Images | 12, `https://` URLs only |
| Actions | 6 |
| Markup | none, ever - see below |

**Security model.** Three properties you can rely on, and must not fight:

- **The platform stamps identity.** `panelData.install_id` and `app_slug` are set by the platform bridge from the invocation context. Omit them - supplied values are discarded. A card cannot claim to be from another app or install.
- **Data-only: no markup ever renders.** Any string anywhere in the card (including nested `args` values) containing `<` followed by a letter drops the whole entry. Sanitize free text before it goes in - strip tag-like sequences rather than trying to escape them.
- **Actions execute directly.** Clicking a button invokes the named tool with the given `args` against the emitting install, authenticated as the **clicking user's session**. No agent turn runs; the LLM is not in the loop. After a successful action the card's state persists (`completed`/`failed`, `state_note`, and disabled buttons all survive reloads) and a silent `[app-card] <label>: <title>` system note lands in the conversation history without waking the agent. A failed action never disables buttons - failures are retryable by design.

**Say what happened: return `message`.** After an action runs, the platform lifts a top-level `message` string from your tool result into the card's `state_note` (fallback: "<label> completed"). Use it for the honest outcome the user needs next - "Approved - queued for import", or the exact reason nothing happened ("child of family 191 - approve the parent"). If your handler returns `ok: false` with `error`, that text becomes the failed note instead.

**Re-emitting = superseding.** Within a conversation, at most ONE card per (`install_id`, `card_id`) is active. When you emit a card whose `card_id` matches an earlier one, the older instance collapses to a "superseded" marker with its actions permanently dead - only the newest renders in full and can act. This is why the stable-per-subject `card_id` matters: re-emit freely after every state change and the transcript stays truthful with no stale live buttons. A card that legitimately repeats (say, a per-run notification) must use a unique id per emission (`run-${runId}`), or each new one will bury the last.

**Deep links.** A field whose `value` is exactly one `https://` URL renders as a clickable external link (new tab). Use it to point at the record in your backend once an action lands - e.g. `{label: 'view in backend', value: 'https://.../edit/id/123/'}`. Partial URLs inside prose stay plain text; `http://` never links.

**Degrade behavior.** On a platform without card support, `_artifacts` is simply ignored and your JSON response works as before, so shipping cards is always safe. Cards render in portal chat and the native mobile app.

**Tell your agent about cards in `docs[]`.** The agent never sees the card, but it does see your JSON response and the `[app-card]` notes. Two lines in your AI-facing docs (§2b) save a lot of noise:
- The user already sees an interactive card for this result - don't re-list its contents in prose; a one-line pointer to the card is enough.
- A `[app-card] <label>: <title>` note in the history means the user's action **already ran**. Don't re-execute it; acknowledge and move on.

**Common pitfalls:**
- **The markup guard is per-entry, not per-string.** One `<b>` in one field value silently drops the entire card. Run every user-sourced or third-party string through a sanitizer.
- **Unstable `card_id`.** The id keys BOTH the persisted state (completed/disabled survive reloads) and supersede identity. Derive it from the subject (`order-${id}`), never from `Date.now()` or a random value - a random id means every re-render mints a "new" card, prior state orphans, and stale cards stay live instead of superseding.
- **Secrets in `args`.** Action args are stored with the conversation and replayed on click. Put an id in `args` and re-resolve tokens server-side in the handler; never a token, key, or password.
- **Oversized `panelData`.** 32KB serialized is the whole budget, and an over-budget card is dropped. Shed content in a defined order when a card runs large: drop images first, then trim table rows, and omit the card entirely rather than ship a broken one.
- **A card must never fail the tool.** Build it in a try/catch and omit `_artifacts` on any throw. The JSON response is the product; the card is a bonus.

## 3. The SDK (`@sprigr/apps-app-sdk`)

A small npm package (no runtime deps). Provides:

- `encodeState(obj)` / `decodeState(str)` - base64url state codec for OAuth + dispatch routing
- `encodeStateWithinEnvelope(obj, { installId, appSlug })` - `encodeState` that keeps the state small enough for the platform to sign; an over-long `returnTo` is left out whole (the connect then lands on the install's dashboard), never cut
- `randomHex(bytes)`, `hmacSha256Hex(key, data)`, `constantTimeEqual(a, b)` - Web Crypto wrappers
- `fetchWithRetry(url, init, options)` - exponential-backoff fetch (provider APIs rate-limit hard)
- `fetchWithRetry` has no timeout: pair it with `@sprigr/apps-fetch-budget` for anything under a schedule or the dispatcher's 110s wall (see below)
- Types: `D1Like`, `WebhookArgs`, `ScheduleArgs`, `EventArgs`, `HandlerFn`

Plus a companion `@sprigr/apps-oauth-utils` with:
- `exchangeAuthCode` / `exchangeAndPersist` - code → tokens, persisted with the refresh token written first
- `getValidAccessToken` / `refreshAndPersist` - race-safe refresh rotation; `ProviderConfig.timeoutMs` (0.3.0) bounds the refresh fetch on scheduled paths, but not for providers that rotate refresh tokens (see its README)
- `OAuthError` typed errors, with a message that never carries the provider's raw response body
- `revokeOnUninstall` (0.4.0) - revoke the provider grant in `on_uninstall`, bounded to the hook's 15 s, with `googleRevoker`, `asanaRevoker` and `formPostRevoker`

Three more packages cover the rest of an OAuth app's plumbing. Every OAuth app needs the first two; reach for the third when the app has one token per user:
- `@sprigr/apps-pending-oauth` - `makePendingOAuthStore` holds the single-use csrf state between "start connect" and the provider callback, in a per-install D1 table; `makeOAuthCompletions` records a finished connect so your callback can recognise a replayed or reopened callback and report `already_connected` instead of a red "link expired" page. `makeOAuthRefusals` and `consumeOAuthCallback` do the same for a callback that refused after the consume, so a reload repeats the refusal and its hint.
- `@sprigr/apps-redact` - `redactSecrets` / `redactErrorMessage` strip codes, client secrets, tokens and API keys out of a string (JSON pairs, form pairs, `Bearer` values, known token prefixes, JSON nested inside a string) while keeping status codes and provider error text. Run every error you store in an audit row or `last_error` column through it.
- `@sprigr/apps-actor-token-refresh` - `ActorRefreshLatch` coalesces concurrent refreshes for one user onto one in-flight call, and `needsRefresh` / `REFRESH_BUFFER_MS` decide when to refresh. Pass a lease config to `run` for providers that rotate refresh tokens, so two invocations in different isolates never spend the same refresh token.

And `@sprigr/apps-d1-kv` with `makeD1TokenStore` / `makeSettingsStore` (D1-backed token + settings stores over the scaffolded `<slug>_secrets` / `<slug>_settings` tables). `makeD1TokenStore` takes a **required** `encryption` option; a scaffolded app gets `{ mode: 'encrypt', kek: env.<SLUG>_TOKEN_KEK }` and the matching `auto_generate` manifest secret, so its tokens are sealed at rest from the first write. See [build-guide.md](build-guide.md) for the modes and for the two-step path an app with existing installs has to take. The scaffolder exact-pins all of these.

### Bounding outbound HTTP: the 110-second dispatch wall (`@sprigr/apps-fetch-budget`)

`fetchWithRetry` retries and backs off, but it takes no timeout and passes no signal. `fetch()` in workerd has **no default timeout**, so a provider request that never answers hangs until something above kills the whole invocation. For a tool or a schedule that something is the platform dispatcher: it aborts at **110s** and reports `timeout: dispatch exceeded 110000ms`, naming neither your app nor the call that hung. Five apps hit this and each wrote its own helper before the kit had one.

`@sprigr/apps-fetch-budget` is that helper. It has two clocks and you almost always need both:

- an **attempt cap** sizes one outbound request, so a single stalled connection cannot consume the invocation;
- a **call budget** (a `Deadline`, computed once at invocation start) is shared by every attempt, every retry and every throttle sleep, so N bounded legs cannot add up past the wall.

```ts
import { createDeadline, budgetExhausted, fetchWithBudget } from '@sprigr/apps-fetch-budget';

const deadline = createDeadline(25_000);              // ONCE per invocation, then thread it down
while (cursor && !budgetExhausted(deadline, 3_000)) { // 3s = the smallest useful leg
  const resp = await fetchWithBudget(pageUrl(cursor), { headers }, deadline, { attemptCapMs: 15_000 });
  cursor = await handlePage(resp);
}
```

**Which number to size, and how.** The attempt cap is a property of the *provider call*: how long one round trip can plausibly take before the connection is dead rather than slow (a token exchange returns a tiny body, so 10s; an HTML scrape or a large page listing, 25s). The call budget is a property of *your invocation*: add up the legs the invocation can make in the worst case, leave room for the work either side of them, and keep the total well under `DISPATCH_WALL_MS`. Worked example from the shopify sweep: 15s sweep deadline plus one unconditional 25s page plus one 15s token refresh is 55s worst case, against a 110s wall.

**A cap alone is not a budget**, and a pre-check is not a bound. `if (Date.now() < limit) await leg()` tests the clock and then awaits a leg with nothing capping it; that is how sprigr-team#7205 overran an 18s self-imposed budget by more than 6x. The deadline here is enforced twice: `budgetExhausted` refuses to start new work, and the attempt timeout is clamped to `min(cap, time left)`, so a leg starting just under the deadline aborts **at** the deadline instead of a full cap past it.

**Treat a cut-short leg as a failure, never as a completed sync.** `FetchBudgetTimeoutError` carries `retryable = true` (a hung connection says nothing about the request, and no write is known to have landed) and a `phase`: `'attempt'` means the per-attempt cap fired and the budget may still have room, `'budget'` means the invocation is out of time and retrying here only re-aborts sooner. Let it throw past your page loop so the cursor does not advance, and the next tick re-runs the leg.

Full API, failure modes, and the retry caveat: [packages/fetch-budget/README.md](../packages/fetch-budget/README.md).

**Testing a deadline.** Run the call with `onHeldClock` from `@sprigr/apps-test-clock` (a dev dependency). The fake clock stands still while real work such as a token decrypt runs, so a slow runner cannot fire the deadline on a healthy call: [packages/test-clock/README.md](../packages/test-clock/README.md).

## 4. The runtime env

Every per-install WFP script gets these bindings stamped at upload time:

| Binding | Type | Source | What for |
|---|---|---|---|
| `DB` | D1 | per-install, allocated on first build | Your per-install state (tokens, sync cursors, audit) |
| `KV` | KV namespace | per-install, allocated on first build | Cache / settings KV (optional, only emitted if used) |
| `IMAGES` | Workers Images binding | platform | Image transforms |
| `INSTALL_ID` | plain_text | the install id | OAuth state, webhook URLs, audit row stamping |
| `SPRIGR_INSTALL_URL` | plain_text | `<portal>/dashboard/apps/installed/<INSTALL_ID>`, no trailing slash | The install's page in the Sprigr portal; the link to give a person who must fix something. Optional: absent when the uploader has no portal URL. Details in `platform-reference.md` |
| `COMPANY_ID` | plain_text | the installing company id | Stamp on outbound requests |
| `APP_SLUG` | plain_text | your app slug | Self-identification in logs |
| `SPRIGR_INSTALL_TOKEN` | plain_text | HMAC, signed at upload | Bearer for `env.SPRIGR.*` calls back to platform |
| `SPRIGR_PLATFORM_BASE` | plain_text | env-aware URL | The platform API base for this environment |
| `SITE_PUBLIC_BASE_URL` | plain_text | the install site's custom domain, else its `<app>-<tail>.apps.sprigr.com` host | Every URL you hand to an outside system; read it with `publicBaseUrl(env)` (below) |
| Plus every manifest `secrets[]` entry | secret_text | the install's secret store | Per-install OAuth keys, webhook signing keys, etc. |

Declare them in your env type so `getCloudflareContext({ async: true }).env` is typed:

```ts
// src/lib/env.ts
import type { D1Like } from '@sprigr/apps-app-sdk';

export interface MyEnv {
  DB: D1Like;
  PROVIDER_CLIENT_ID: string;
  PROVIDER_CLIENT_SECRET: string;
  INSTALL_ID?: string;
  COMPANY_ID?: string;
  APP_SLUG?: string;
  [key: string]: unknown;  // pacifies CloudflareEnv constraint
}

// GLOBAL AUGMENTATION - required, not optional. Without this,
// getCloudflareContext returns env: CloudflareEnv and every access
// like `env.PROVIDER_CLIENT_ID` is a TS error.
declare global {
  interface CloudflareEnv extends MyEnv {}
}
export {};
```

Then in routes / handlers:
```ts
// CORRECT - the type comes from the global augmentation
const { env } = await getCloudflareContext({ async: true });

// WRONG - getCloudflareContext<T>()'s generic is for CfProperties,
// not env. Easy to misread the type signature.
const { env } = await getCloudflareContext<MyEnv>();
```

### Your install's own URL: `SITE_PUBLIC_BASE_URL`, never a request header

Any URL you give to an outside system (a webhook or push callback, a link in outbound mail, a provider's return URL) must be built on the https origin the platform bound as `SITE_PUBLIC_BASE_URL`. Read it with `publicBaseUrl(env)` from `@sprigr/apps-app-sdk` (0.28.0+). It returns that origin, or `null` when the binding is absent (a unit test, a local dev run). When it is null, refuse and say why.

**Until your app pins app-sdk 0.28.0 or later** (not yet published at the time of writing), read the binding directly. Use `env.SITE_PUBLIC_BASE_URL` only when it parses as a URL whose protocol is `https:`, and use its `origin` (no path, no trailing slash). Otherwise treat it as absent.

```ts
import { publicBaseUrl } from '@sprigr/apps-app-sdk'; // 0.28.0+

const base = publicBaseUrl(env);
if (!base) return { ok: false, error: 'no_public_base_url' };
const callbackUrl = `${base}/api/public/my-crm/webhook/${subKey}`;
```

Never derive the origin from the request's `Host` or `X-Forwarded-Host`, and never store a request-derived origin for later use. A visitor sets those headers, so any member who could load your settings page could point your webhooks, and their signed payloads, at a host they own. The Trello app shipped exactly that until the fix in sprigr-apps#3454 (issue sprigr-apps#3453).

The binding has no company slug in it, so it survives a company rename. It does change when the install adds or removes a custom domain (the platform rebinds the install), so reconcile registered callbacks against the current base on a schedule, not only at connect time.

## 5. The build / publish pipeline

### Publish
```bash
pnpm lock:app apps/<slug>                         # per-app pnpm-lock.yaml; commit it
sprigr app publish --dir apps/<slug> --wait-fanout
```

What happens server-side:
1. The CLI POSTs `{ manifest, files: {path: content, ...} }` to the platform publish endpoint.
2. The platform validates the manifest and refuses an app that has dependencies but no lockfile in its directory (`lockfile_required`).
3. It stores the source, records the version, and makes it the app's current version.
4. **It then rolls the version out.** Every install that tracks the latest version (the default for a new install) is upgraded and rebuilt. `--wait-fanout` waits for those builds; `sprigr app rollout <slug> <version>` reports progress later. Installs pinned to an older version stay put.

### Install
- A user clicks Install in the portal → the platform creates an install record → provisions the per-install website (slug shape `<appSlug>-<lastEightOfInstallId>`, e.g. `my-crm-5oema5wd`) → grants the installer access → enqueues a build job.
- The build-runner installs strictly from your lockfile (`pnpm install --frozen-lockfile`) and runs the framework build (OpenNext for Next.js), then uploads the bundle to WFP. A version is compiled once; every other install of that version reuses the compiled output with its own bindings.
- The build-runner allocates the per-install D1 + KV if missing, then attaches all the bindings above.
- After upload, the platform runs the manifest's `migrations[]` against the per-install D1.
- The success callback then fires the app's `on_install` hook, if it declares one (see [Lifecycle hooks](#lifecycle-hooks-on_install-on_upgrade-on_uninstall)).

### Upgrade
- Publishing a new version upgrades every install that tracks the latest version automatically. A pinned install moves only when its owner runs `sprigr app upgrade <slug>` or uses the portal's Upgrade banner. Installs never move to a lower version automatically.
- The install is re-pinned to the latest approved version and the build is re-enqueued with the same website id. The new WFP script replaces the old one; the install URL stays the same; per-install D1 + secrets are preserved.
- Once `on_install` has succeeded, every successful build fires the app's `on_upgrade` hook, if it declares one (see below).

### Lifecycle hooks: `on_install`, `on_upgrade`, `on_uninstall`

The platform calls three optional hooks around an install. Each one is an ordinary `tools[]` entry, dispatched as `POST /__sprigr/tool/<name>` through the same wrapper route an agent's tool call takes. File and line references in this section are to sprigr-team `main` at f7013d2ac. Most are in `workers/provisioning/src/lifecycle-dispatch.ts`, abbreviated `lifecycle-dispatch.ts`.

**The name must be exactly `on_install`, `on_upgrade` or `on_uninstall`.** The platform finds a hook by comparing names exactly, `t.name === 'on_install'` (`lifecycle-dispatch.ts:270`, `:453`, `:606`). The `<slug>_<op>` prefix the rest of your tools carry does not apply here: a tool named `my_crm_on_install` is never called. The install is stamped `skipped:no_handler`, and nothing else tells you. The fulfilment-hub app shipped to staging this way, with `fh_on_install` and no collections defined (sprigr-app-kit#65).

Declare each hook `"internal": true`. The platform keeps these names off the agent tool list either way (`PLATFORM_LIFECYCLE_HOOK_TOOLS` in `packages/shared/src/utils/marketplace-platform-only-tools.ts:46`). Publish logs a warning when the flag is missing (`:221`), so the flag makes the manifest say what it means.

```jsonc
{
  "name": "on_install",                   // exactly this: a prefixed name is never called
  "handler": "src/handlers/on-install.ts",
  "internal": true,                       // platform-only: keep it off the agent tool list
  "input_schema": { "type": "object" }
}
```

```ts
// src/handlers/on-install.ts
export default {
  on_install: async (args, env) => {
    // args: { install_id, company_id, integrations: [{ integration_type, integration_id }] }
    const { collection } = await env.SPRIGR.collections.define({ /* see "Collections" in platform-reference.md */ });
    await env.DB.prepare(
      'INSERT INTO my_crm_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).bind('orders_collection', collection).run();
    // To have a failure retried on the next build, THROW. A returned
    // { ok: false } is recorded as success, and the hook never runs again.
    return { collection };
  },
};
```

Your migrations have already run when a hook fires. The build-runner applies `migrations[]` before it posts the success callback that fires the hooks, and a failed migration fails the build, so no hook runs (`workers/build-runner/src/publish-result.ts:593-620`).

#### `on_install`: once, after the first successful build

- **When it fires.** It fires on the callback of every successful build while the install's `on_install_dispatched_at` is NULL or `skipped:<reason>` (`workers/provisioning/src/build-routes.ts:789-816`, `lifecycle-dispatch.ts:247-264`). Normally that means the first build of a new install. If you add `on_install` in a later version, it runs on each existing install's build of that version, because those installs were stamped `skipped:no_handler`.
- **What it receives.** It receives `{ install_id, company_id, integrations: [{ integration_type, integration_id }] }` as `args`, not an empty object. A deprecated `shopify_integration_id` is added when the install has exactly one Shopify binding (`lifecycle-dispatch.ts:145-157`, `:286-298`).
- **Time limit.** 60 s, cold start included (`:319`). Defining a collection that is new to the company walks the full provisioning path. Re-declaring an unchanged one is a fast no-op (sprigr-team#8235).
- **What gets recorded.** The platform stamps `on_install_dispatched_at` on the install. Only a timestamp is final. Every `skipped:*` value is retried on the next successful build (`:247-258`). Nothing re-fires the hook between builds.

| `on_install_dispatched_at` | Meaning | Next successful build |
|---|---|---|
| ISO timestamp | The handler returned, whatever it returned (`:359-360`) | Does not fire it (`:258`) |
| `skipped:no_handler` | No tool named exactly `on_install` (`:270-273`) | Fires it if the manifest now declares one |
| `skipped:unsupported_kind` | The install has no per-install worker (`:278-280`) | Checks the install again |
| `skipped:no_ssr` | No deployment to dispatch to yet (`:322-330`) | Retries |
| `skipped:timeout` | Over the 60 s limit | Retries |
| `skipped:dispatch_error` | The platform could not reach the worker | Retries |
| `skipped:handler_failed` | The handler threw, which the wrapper answers with 500, or the bundle has no handler under that name, answered with 404 (`:336-356`) | Retries |

- **Return or throw.** The wrapper answers 200 `{ ok: true, result }` for any value your handler returns, including `{ ok: false, error }` (`containers/build-runner/entrypoint/adapters/sprigr-wrapper.ts:3063-3066`), and the platform records that as a success. To have a failure retried, throw. A retry runs the handler from the top, so make it idempotent: upsert settings rows, and re-declare collections instead of assuming the first attempt got nowhere.

#### `on_upgrade`: every later build

- **When it fires.** It fires on every successful build of the install once `on_install_dispatched_at` holds a real timestamp, whether the build upgrades to a new version or rebuilds the current one. There is no latch and no version check (`lifecycle-dispatch.ts:383-394`, `:466-478`; `build-routes.ts:818-835`).
- **It needs a successful `on_install`.** An app that declares `on_upgrade` without `on_install` has its installs stamped `skipped:no_handler`, so its `on_upgrade` never fires. If you only need `on_upgrade`, also declare an `on_install`, even one that just returns `{}`. Likewise, while `on_install` keeps failing, `on_upgrade` stays silent.
- **What it receives.** `{ trigger: 'upgrade', build_id, version_id }` (`:427-431`). Read everything else from your own per-install state.
- **Time limit.** 60 s (`:501`).
- **What gets recorded.** Nothing is stamped on the install. A failure is logged and the deployment stands (`:405-407`). The next build fires the hook again anyway.
- **Make it idempotent.** The hook re-runs on every build, so a handler that is not idempotent applies its effect again each time. The platform calls this "a hard contract, not a nicety" (`:394-399`). Shopify's `register_webhooks` is the model: create what is missing, skip what exists, prune what is stale.
- **It may also fire on the first build.** Going by the code, a bootstrap build where `on_install` succeeds goes on to fire `on_upgrade` too, though the platform's own comments say a bootstrap build never fires both hooks (sprigr-team#13177; found by reading the code, not reproduced). An idempotent handler is safe either way. Do not read `on_upgrade` as "this is not the first build".

#### `on_uninstall`: before teardown

- **When it fires.** It fires when the install is uninstalled, before the platform tears anything down. At that point the worker, its D1 (with your provider tokens) and its secrets still exist (`lifecycle-dispatch.ts:555-572`). Use it to release what the platform cannot see. The case that motivated it is Xero's app-wide cap on connections (sprigr-apps#1001).
- **What it receives.** `{ trigger: 'uninstall', install_id, company_id }` (`:585-589`).
- **Time limit.** 15 s, not 60 (`:633`).
- **What gets recorded.** Nothing. It is best effort and at most once: a failed or slow handler is logged, and the uninstall goes ahead (`:564-567`).
- **Revoke your OAuth grant here.** Deleting tokens does not end the grant at the provider. Use `revokeOnUninstall` from `@sprigr/apps-oauth-utils` (0.4.0) within the 15 s, then delete your rows ([decision 0001](decisions/0001-revoke-provider-grants-on-uninstall.md)).

#### Checking whether a hook ran

- **`on_install`.** `GET /api/data/apps/<slug>` returns `app.installation.on_install_dispatched_at` for your company's install. `handleAppDetail` in `workers/provisioning/src/marketplace-listing-routes.ts` passes the install row through. A timestamp means the handler returned. `skipped:no_handler` on an app that declares the hook almost always means the tool name is wrong.
- **Platform logs.** Every hook logs to the platform's system log under `marketplace.lifecycle.on_install`, `marketplace.lifecycle.on_upgrade` and `marketplace.lifecycle.on_uninstall`, at `info` on success and `warn` on failure (`lifecycle-dispatch.ts:1092-1222`). Only operators can read these today: the install's Recent issues feed does not show them (sprigr-team#13177).
- **`on_upgrade` and `on_uninstall`.** The platform records nothing an author can read for these two. If you need to know, have the handler record it: one upserted settings row such as `last_upgrade_build_id`, not a new row per run.
- **Locally.** `sprigr dev` runs a hook like any other tool: `curl -X POST localhost:8666/__sprigr/tool/on_install -d '{"install_id":"inst_dev","company_id":"comp_dev","integrations":[]}'` (see the [build-guide](build-guide.md)).

### Retire (per-actor apps): `on_actor_retired`
- A per-actor app (`auth.model: per_actor`) should declare an `internal: true` tool named `on_actor_retired` and wrap its handler with `actorRetiredHook` from `@sprigr/apps-app-sdk` (0.16.0+). The platform calls it when the identity behind one of your actor keys is gone: a member removed, an agent deleted, a companion's bound user id corrected (the OLD key), or an operator retiring an orphan. Revoke the person's grant at the provider and purge what you keep for that key, exactly as your disconnect tool does.
- Without it, a removed member's third-party grant stays live in your app, and the platform logs `actor_retire_unhandled` for your install. The SDK README has the contract.

## 6. OAuth - the shared bouncer pattern

Most third-party OAuth providers require a **single registered redirect_uri per dev-app registration**. But every install is a different URL (`my-crm-5oema5wd.apps.sprigr.com`, `my-crm-abc12345.apps.sprigr.com`, ...) - you can't register them all.

The Sprigr solution: a **shared bouncer worker** at one stable URL that decodes OAuth state, looks up the install, and dispatches the callback back to the right per-install WFP script via the dispatcher namespace.

```
                      register ONCE in the provider dev app:
                      https://oauth-bouncer.sprigr.com/my-crm/oauth/callback

  install URL                         Provider                    bouncer
  ───────────                         ────────                    ───────
  /oauth/start  ─builds authorize URL─►
                ◄──user consents───
                                       ─redirect_uri=bouncer─►
                                                                    decodeState(state)
                                                                    → state.installId
                                                                    dispatch to install {
                                                                      path: '/__sprigr/tool/my_crm_oauth_callback',
                                                                      body: { code, redirectUri, ... }
                                                                    }
                                                                    ──────────────────►
                                                                                         install runs
                                                                                         my_crm_oauth_callback
                                                                                         (exchanges code,
                                                                                          stores tokens in DB)
                                                                                         ◄──────────────────
                                                                    successPage()
                                                                  ◄──redirect to /─
```

Implementation rules:
- `/oauth/start` puts the `installId` in the state (from `env.INSTALL_ID`), encodes with `encodeStateWithinEnvelope()` (plain `encodeState()` when nothing in the state is caller-supplied), and uses the bouncer URL as `redirect_uri`. Pick the bouncer URL by environment from the request host so one bundle serves every environment. The production bouncer is `https://oauth-bouncer.sprigr.com/<slug>/oauth/callback`; for local testing the CLI dev harness listens on `http://localhost:8666/<slug>/oauth/callback`. The scaffolder generates this environment-aware selection for you.
- The bouncer dispatches to `/__sprigr/tool/<app-slug-snake-case>_oauth_callback`. Your manifest **must** declare that tool (`my_crm_oauth_callback`), mark it `"internal": true`, and point its `handler` at a module that takes `{ code, state, redirectUri, environment }` and exchanges the code with the provider. The bouncer always sends `state`, so the handler refuses a call without one, or with a csrf it did not mint, before any exchange; otherwise anything else that can reach the tool could bind the install to another provider account (sprigr-apps#2442).
- When exchanging the code, use the **bouncer's** `redirectUri` (passed in the args), not the install's own URL. Providers validate that the `redirect_uri` matches what was sent at `/oauth/start`.
- **Emit your authorize URL only through a signable exit.** The platform signs the OAuth `state` on the way out, but only on the exits it controls: the `/oauth/start` 3xx redirect (above), an agent tool result, and the connect-link. Do **not** render the authorize URL in an HTML page body or return it as JSON from a website route: those bodies stream to the browser unsigned and the platform does not scan them. Once signed state is enforced platform-wide, an unsigned authorize URL is refused at the bouncer with a 400, so a hand-rendered link breaks the connect. (Platform decision 0190.)

Common failure modes:
- **"redirect uri is malformed or doesn't match"** → either you're hitting a stale OAuth state from before you fixed the redirect URI, OR the provider dev app hasn't been registered with the bouncer URL for that environment. Refresh, then check the address bar - `redirect_uri=oauth-bouncer.sprigr.com/...` is correct. Remember production and any pre-production environment use **different** bouncer URLs; register each.
- **`state.installId='unknown'`** → the install was built before `env.INSTALL_ID` was bound. Bump the app version and upgrade the install.
- **CSRF mismatch on callback** → the state's `csrf` isn't matching the install D1's `oauth_csrf` setting. Usually happens when you start two OAuth flows in parallel (each clobbers the other). Retry from scratch.

## 6b. Routes anonymous visitors must reach - the `/api/public/` opt-in

Your install's site is **private by default**. Per-install sites are created with `visibility: 'internal'`, so every request needs a Sprigr session belonging to the install's company. Sprigr's `website-serve` gate exempts exactly two path shapes, and nothing else:

| Path shape | Methods | For |
|---|---|---|
| `/api/webhook/*` | `POST`, `OPTIONS`, and on your install site `GET` and `HEAD` | Third-party webhook receivers arriving with their own signature, bearer scheme or path token. `OPTIONS` is for a browser caller's CORS preflight. `GET`/`HEAD` are for a provider's subscribe handshake or callback probe (ServiceM8's subscribe challenge, Shopify FulfillmentService's `fetch_stock.json`); they are exempt only on marketplace install sites (sprigr-team decision 0227) |
| `/api/public/*` | any | Anything else a visitor with no Sprigr session must reach |

**A `GET` or `HEAD` handler under `/api/webhook/` is public on every install from its first deploy.** Authenticate it the way the `POST` beside it is authenticated (a constant-time path token compared before any work, or the provider's signature), answer a mismatch with 404, and never return install data from it. sprigr-apps' servicem8 `[token]` route is the worked example.

**Anything outside those two 302s an anonymous visitor to `team.sprigr.com/login`.** That redirect is the whole failure mode: it looks like a broken link to the person you sent it to, and it will not show up in your own testing, because you are signed in and your session sails straight through.

So put the route under `/api/public/` whenever its audience is **not** a Sprigr user. Typical cases:

- A consent or approval link you email to someone outside the workspace - a customer's IT administrator approving a tenant-wide OAuth grant, say.
- A provider's post-install landing page, where the merchant's browser arrives before any Sprigr session exists.
- A machine-to-machine read or write from an ops script that authenticates with its own bearer token.

Do **not** reach for it reflexively. `/oauth/start` and friends belong behind the gate: they bind tokens to an actor read from the platform-verified viewer header, so they are meaningless without a session, and a signed-in-only route gets the gate's protection for free.

### A route under `/api/public/` owns its own front door

The prefix buys exactly one thing: the request will not be redirected to portal login. It reaches your handler with `userId='anonymous'`, `role='anonymous'`, and the install's `companyId`. Everything else is yours:

- **Authenticate the caller yourself** where the route does anything privileged. A webhook verifies its HMAC; an ops route checks a publisher secret and fails closed (503) when unseeded. A route that merely redirects a human onward to a provider's own consent screen may need no gate at all - but say so in the file, and say why.
- **Bound anything you write.** There is no platform rate limit in front of these routes. A handler that writes a row per request is an unmetered write amplifier on a tenant's D1, billed per row and retained for whatever TTL you chose. If the route must write (an OAuth CSRF row, for example), cap the table and evict the oldest rather than refusing over the cap - refusing hands any caller an easy way to lock the tenant out of the very flow the route exists to serve. Index whatever column your sweep filters on, or the sweep gets more expensive with every junk row.
- **Assume the URL is public.** Never put a secret in the path or the query string, and never let the route echo install data back to an unauthenticated caller.

### Getting it wrong is silent

Nothing fails at publish time, no test catches it, and the route works perfectly for you. The first report is a customer saying the link you sent them asks for a login they do not have. `microsoft-365`'s tenant-wide admin-consent link shipped at `/oauth/admin-consent/start` and sat there broken for its entire audience - a route whose own header said "the approving admin need not be a Sprigr user" - until someone ran a `curl` with no cookies:

```
$ curl -s -o /dev/null -w "%{http_code} %{redirect_url}" --max-redirs 0 \
    https://<slug>-<id>.apps.sprigr.com/oauth/admin-consent/start
302 https://team.sprigr.com/login?returnTo=...
```

**Make that curl part of shipping any route meant for an outside visitor.** No cookies, no redirects followed, look at the `Location`. A `302` to `team.sprigr.com/login` means the path is gated; anything else means the route is reachable. Reference implementations: `apps/shopify/src/app/api/public/custom-app-landing/route.ts` (a provider's post-install landing) and `apps/microsoft-365/src/app/api/public/admin-consent/start/route.ts` (an emailed approval link), both in `sprigr-apps`.

## 6c. Mail and ticket apps: the inbox contract

An app that writes into the Sprigr inbox (a mailbox, a helpdesk) implements one contract, so the platform never needs editing for it (sprigr-team decision 0150). Everything below is typed in `@sprigr/apps-app-sdk`.

**1. Declare every channel you append under** in `capabilities.inbox_channels`:

```json
"capabilities": {
  "personal_mailbox": true,
  "inbox_channels": [{
    "channel": "acme_mail", "kind": "email", "label": "Acme Mail", "icon": "mail",
    "send": {
      "tool": "inbox_send", "contract": "sprigr.inbox.send/v1",
      "returns_message_id": { "send": true, "reply": true },
      "attachments": "file_key",
      "supports": { "bcc": true, "html": true, "recipients": true, "importance": false, "internal_note": false }
    }
  }]
}
```

The channel must start with your slug in snake case plus `_`. Append refuses an undeclared channel (`channel_not_owned`), and replies cannot send without `send`. The declaration also drives the inbox UI: label, icon, Bcc/To controls, signature slot (`signature_family`), and an optional `deep_link_template`.

**2. Append** with `env.SPRIGR.inbox.append({ channel, messages, owner })`, where `owner` is the MAILBOX owner from your connection row. Wrap env with `withSprigrInboxFallback(env)` on an inline route (a push receiver), where `env.SPRIGR` is not injected. Make `sourceId` and `providerAttachmentId` encode the connection: `fetch_attachment` and the `external_*` mirror tools arrive with no actor.

**3. Send** through `defineInboxSendHandler({ connectionForSourceId, connectionForActor, send })`. It receives `InboxSendV1Args` and enforces the mailbox-owner rule: a reply is refused unless the connection that received the mail is filed under the writer's own `u:`/`a:` key. Return `message_id` equal to the `sourceId` your sync will write for the sent copy, so the Sent echo dedups.

**4. Connect without OAuth** (an API token or app password pasted on your page): after validating the credential, call `connectComplete(env, { viewer_token: request.headers.get('X-Sprigr-Viewer'), account, identities })` from the page's POST route, and file the connection under the returned `actor_key`. The platform takes the user only from that signed token. Check `existing_mailboxes` and ask before backfilling a mailbox another app already syncs. Call `connectDisconnect` when a connection is removed or its credential dies.

## 6d. Computed figures say what they covered

Any tool answer that sums, counts or averages over rows it read carries `complete: boolean` and `rows_counted: number`. Add `cap: number` when a limit applied and `error` when a read failed. A model that is handed a bare total states it as the whole answer, so the answer has to say what the total covered.

```ts
return { balance_due: 1240.5, complete: false, rows_counted: 500, cap: 500 };
```

- **A failed or cut-short read is `complete: false`, never a zero.** The simPRO customer summary is the example: a failed invoice fetch used to read as "nothing owing". Now `balance_due` is answered with `complete` and `rows_counted`, so a failed fetch says it is incomplete.
- **A page that cannot know its total says so.** Return `isLastPage` (the Atlassian JSM request search reads it from the API) or `total: null`. Never report the page size as the total.
- **A read that runs out of time returns a `resume` token that carries the running totals.** The next call continues from the token and the final call answers for the whole range with `complete: true`. A tool never tells the model to add partial results: the tool does the adding, because a model summing pages by hand drops one. The product-count and order-summary resume tokens in one customer-private app are the pattern: the token carries the running totals, and the final call answers for the whole range.
- **The reader states what it was told.** An agent that gets `complete: false` (or a `cap`, a `resume` token or `total: null`) states the figure as partial, and follows the `resume` token to the end before giving a final number.

## 7. Local dev

The kit's CLI dev harness (`sprigr app dev --dir apps/<slug>`, CLI >= 0.2.0, Node >= 22.5) runs your **tool handlers and the entire OAuth callback loop** against a local SQLite-backed copy of your per-install D1 - before any publish, no Sprigr account needed. What it **cannot** run is the platform host object: every `env.SPRIGR.*` method throws locally, and webhook/schedule dispatch plus the build pipeline only exist on the platform. So the final shakedown is still: publish, install, click through.

Workflow:
1. Edit + typecheck locally (`pnpm -F <slug> typecheck && pnpm -F <slug> test && pnpm -F <slug> build`), and `pnpm verify:local` for the vendor-drift + migration guards.
2. `sprigr app dev --dir apps/<slug>` to exercise handlers + the OAuth loop locally.
3. `sprigr app publish --dir apps/<slug>`.
4. Install from the portal marketplace tab and verify at `https://<slug>-<id>.apps.sprigr.com/`.

For the full local-vs-platform split of every capability family, see the [capability cookbook](capability-cookbook.md).

## 8. CLI / API auth

The CLI stores credentials at `~/.config/sprigr/credentials.json` (file mode 0600), written by `sprigr login` (a device flow - no password ever touches the terminal). Verify with `sprigr whoami`.

```json
{
  "apiKey": "sk_...",
  "keyPrefix": "sk_xxxx",
  "keyId": "mkey_...",
  "companyId": "comp_...",
  "userId": "user_...",
  "endpoint": "https://api.team.sprigr.com",
  "loggedInAt": "..."
}
```

API auth: `Authorization: Bearer <apiKey>` plus an optional company-id header (defaults to the credential's `companyId`).

## 9. Surface checklist for a new app

Minimum viable marketplace app (the scaffolder generates all of these - this is what to verify):
- [ ] `apps/<slug>/sprigr-app.json` - manifest with `kind: integration`, `runtime.tier: ssr`, `runtime.framework: next`
- [ ] `apps/<slug>/package.json` - npm-installable, NO `workspace:*` deps; `@sprigr/apps-*` exact-pinned
- [ ] `apps/<slug>/migrations/0001_init.sql` - per-install schema
- [ ] `apps/<slug>/docs/*.json` + `docs[]` in the manifest - AI-facing docs so agents discover your tools by search (see §2b)
- [ ] `apps/<slug>/src/lib/env.ts` - `declare global { interface CloudflareEnv extends YourEnv {} }`
- [ ] `apps/<slug>/src/app/page.tsx` - settings UI (data-bound via `getCloudflareContext({ async: true })`), with try/catch around the cold-install DB read
- [ ] `apps/<slug>/src/app/oauth/start/route.ts` - if you have OAuth (environment-aware bouncer URL!)
- [ ] `apps/<slug>/src/handlers/<slug>_oauth_callback.ts` - dispatched by the bouncer
- [ ] `apps/<slug>/src/handlers/<tool>.ts` - one per `tools[]` entry

Test plan:
1. `sprigr app validate --dir apps/<slug>` - manifest schema gate (no login needed).
2. `sprigr app dev --dir apps/<slug>` - exercise handlers + the OAuth loop against local D1.
3. `sprigr app publish --dir apps/<slug>` - first publish creates the app record.
4. Install via the portal Marketplace tab. Confirm the install URL renders.
5. If OAuth: click Connect, follow the redirect, log into the provider, confirm `state.installId` decodes to your install id (not `unknown`).
6. Confirm tokens land in your per-install D1's `<slug>_secrets` table.
7. Exercise a tool through an agent chat and confirm it fires.
8. If any route is meant for a visitor who is **not** a Sprigr user, curl it with no cookies and confirm it does not `302` to `team.sprigr.com/login` (see §6b). Your own browser session hides this.

## 10. Further reading in this kit

| What | Where |
|---|---|
| Zero-to-published setup (account, CLI, first publish) | [docs/getting-started.md](getting-started.md) |
| Step-by-step app walkthrough (agent-followable) | [docs/build-guide.md](build-guide.md) |
| Capability coverage index (manifest field → sample → local/staging → exemplar) | [docs/capability-cookbook.md](capability-cookbook.md) |
| Writes: confirmation, approval, undo, write keys and the answer to a failed or uncertain write | [docs/write-protection.md](write-protection.md) |
| Publishing the kit packages to npm (maintainers) + why exact pins | [docs/publishing.md](publishing.md) |
| Faceted-search catalog UI | [docs/faceted-search.md](faceted-search.md) |
| Complete reference app (real OAuth provider) | [examples/harvest](../examples/harvest) |
| Every-feature synthetic reference app | [examples/showcase](../examples/showcase) |
