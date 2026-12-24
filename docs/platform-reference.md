# Sprigr Marketplace App Development

Deep reference for building, publishing, and shipping a marketplace app on the Sprigr platform: manifest schema, runtime bindings, publish pipeline, and the OAuth bouncer. Derived from real integration shakedowns; historical notes referencing Sprigr-internal PR numbers or `sprigr-team` file paths are provenance for the platform team and can be ignored by external publishers.

> Building a new app from scratch? Start with the step-by-step walkthrough in [build-guide.md](build-guide.md); this file is the deep reference it links back into. Path note: this kit's worked example lives under `examples/harvest/`; your own apps go under `apps/<slug>/`.

## TL;DR

- A marketplace app is a **Next.js app** (also Astro or Remix) that runs on the Sprigr platform via Cloudflare **Workers-for-Platforms** (WFP), one isolated script per install.
- You build apps in this kit (`sprigr-app-kit`), a Turborepo monorepo. Each app lives in `apps/<slug>/` with a `sprigr-app.json` manifest, a Next.js source tree, and migrations.
- You publish via `sprigr app publish --dir apps/<slug>` (the `@sprigr/cli` package on npm). The platform compiles the source files into a per-install WFP script in a container build job.
- Per-install state lives in a per-install **D1 database** (`env.DB`) bound at upload time. The manifest declares migrations; the platform runs them after every successful build.
- The publisher ships **secrets** (declared in the manifest) and `env.SPRIGR.*` runtime bindings. After [sprigr-team #851], every install also gets `INSTALL_ID`, `COMPANY_ID`, `APP_SLUG`, `SPRIGR_INSTALL_TOKEN`, `SPRIGR_PLATFORM_BASE` bindings.
- OAuth flows through the **publisher-shared bouncer** at `oauth-bouncer.sprigr.com` (prod) / `staging-oauth-bouncer.sprigr.com` (staging). One redirect URI per environment; the bouncer dispatches the callback back to the correct install via the WFP `DISPATCHER` namespace.

---

## 1. Repo layout

```
sprigr-apps/
├── apps/
│   └── procore/                          # one app per directory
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
│           │   ├── oauth/callback/route.ts # legacy direct callback (bouncer is preferred)
│           │   ├── api/internal/_auth.ts # bearer auth helper for cron triggers
│           │   ├── api/internal/refresh/route.ts
│           │   ├── api/internal/full-sync/route.ts
│           │   ├── api/internal/incremental-sync/route.ts
│           │   └── api/webhook/procore/route.ts # third-party webhook receiver
│           ├── handlers/                 # the manifest's `handler` modules
│           │   ├── procore-tool.ts       # the agent tool handler
│           │   ├── refresh-tokens.ts     # scheduled / cron handler
│           │   ├── full-sync.ts
│           │   ├── incremental-sync.ts
│           │   ├── oauth-callback.ts     # dispatched by the bouncer
│           │   └── webhook.ts            # dispatched on /__sprigr/webhook/<tool>
│           └── lib/
│               ├── env.ts                # declare global { interface CloudflareEnv extends ProcoreEnv {} }
│               ├── client.ts             # Procore API client
│               ├── store.ts              # per-install D1 helpers
│               ├── tokens.ts             # OAuth refresh-rotation logic
│               ├── sync.ts               # full-sync engine
│               └── vendor/               # vendored copies of in-repo packages
│                   ├── app-sdk/          # see "SDK" below
│                   └── oauth-utils/
├── packages/                             # workspace packages (NOT shipped to publish)
│   ├── app-sdk/                          # @sprigr/apps-app-sdk — types + crypto + state codec
│   ├── oauth-utils/                      # generic OAuth code-exchange + refresh helpers
│   └── procore-types/                    # generated OpenAPI types (heavy, gitignored at runtime)
├── tools/
│   └── codegen-procore/                  # OpenAPI-to-TS codegen (publisher tool, not shipped)
├── docs/                                 # this file
├── package.json
├── pnpm-workspace.yaml
└── turbo.json
```

**Starting a new app**: don't hand-copy an existing app - run the scaffolder:

```bash
pnpm create:app my-crm                     # OAuth integration (default)
pnpm create:app my-tool --kind tool --no-oauth
```

It generates the full skeleton above (manifest, configs, env typing, D1 settings/secrets tables, OAuth-through-the-bouncer plumbing, a smoke test), runs the vendor sync, and prints the follow-up checklist. Source: [`tools/create-app.mjs`](../tools/create-app.mjs).

**Critical gotcha**: the marketplace build-runner installs your `package.json` with **npm** in a fresh sandbox (no monorepo context, no `workspace:*` resolution). A `workspace:*` dependency or a direct sibling `packages/*` import breaks at publish. Two consumption mechanisms work:

```ts
// GOOD (preferred) — published npm package, exact-pinned in package.json
import { encodeState } from '@sprigr/apps-app-sdk';   // "@sprigr/apps-app-sdk": "0.1.0"

// OK (fallback, only for a package that is not on npm): vendored copy
import { TimezoneSelect } from '../../lib/vendor/timezone-picker';

// BAD — workspace resolution, breaks in the build-runner sandbox
// "@sprigr/apps-app-sdk": "workspace:*"
```

Pin npm deps to an **exact** version: the build-runner reinstalls on every install build, so a range rolls new helper code into production installs without an app release. Every package under `packages/` is on npm, so vendoring (below) is the fallback for a package that cannot be published, plus the maintenance path for apps that predate a package's first publish.

**Use the script — don't hand-copy:**

1. In your app's `package.json`, declare which workspace packages you want vendored:
   ```jsonc
   {
     "name": "myapp",
     "sprigrVendor": ["timezone-picker", "app-sdk"]
   }
   ```
2. Run `pnpm sync:vendor` from the repo root. The script mirrors `packages/<pkg>/src/` → `apps/myapp/src/lib/vendor/<pkg>/` for every package listed.
3. Import from the relative path: `import { TimezoneSelect } from "../lib/vendor/timezone-picker"`. The marketplace publish bundles only what's under `apps/myapp/` so the vendored copy ships, the workspace dep doesn't.
4. CI gate: `pnpm sync:vendor:check` exits non-zero if any vendored copy has drifted from its source — wire this into your check workflow so a forgotten re-sync gets caught at PR time.
5. **Changing a shared package fans out to EVERY app that vendors it.** `pnpm sync:vendor` rewrites each app's mirror, the version-bump guard then sees all of those apps as "changed" and demands a manifest bump (and therefore a publish) for every one of them. Before editing `packages/*`, ask whether the change can live in the ONE app that needs it instead: for a type extension, a local intersection type (`type MyState = OAuthState & { extra?: boolean }`) is assignable wherever the base type is accepted and costs zero fan-out (see `Ms365OAuthState` in the microsoft-365 app). Reserve shared-package edits for changes at least two apps genuinely consume, and expect to bump every vendoring app when you make one.

Each vendored directory gets an auto-generated `VENDORED.md` reminding readers that the canonical source lives under `packages/`.

Tooling source: [`tools/sync-vendor.mjs`](../tools/sync-vendor.mjs).

## 2. The manifest — `sprigr-app.json`

Single source of truth. Validated server-side at publish.

```jsonc
{
  "sprigr_app": { "version": "1" },
  "metadata": {
    "name": "Procore",
    "slug": "procore",
    "version": "0.2.8",
    "description": "Connect Procore for project management, RFIs, ...",
    "author": { "name": "Sprigr Company", "email": "platform@sprigr.com" },
    "category": "construction",
    "tags": ["construction", "project-management", "..."]
  },
  "kind": "integration",                     // 'integration' | 'tool' | 'agent'
  "runtime": {
    "entry": "src/app/page.tsx",             // SSR entry — must match the Next.js page
    "tier": "ssr",                           // 'ssr' | 'static' | (no_website)
    "framework": "next"                      // 'next' | 'astro' | 'remix' | 'static'
  },
  "permissions": {
    "scopes": ["tools:register"],          // platform scopes only; env.SPRIGR.data needs none
    "network_domains": [                     // DECLARATIVE allowlist — NOT a WFP outbound firewall (see §2 gotchas)
      "api.procore.com", "sandbox.procore.com", "login.procore.com",
      "login-sandbox.procore.com"
    ]
  },
  "secrets": [                               // populated per-install via portal/CLI
    {
      "key": "PROCORE_CLIENT_ID",
      "label": "Procore OAuth client_id",
      "type": "secret",                      // ALWAYS "secret", never "string" (validation rejects)
      "required": true,
      "publisher_provides": true,            // optional: publisher seeds one shared value via `sprigr app set-publisher-secrets` instead of each installer pasting their own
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
    { "file": "docs/composites.json" }       // AI-facing docs shipped with the app — see §2b
  ],
  "schedules": [
    {
      "name": "hourly_token_refresh",        // free identifier, snake_case; may differ from tool (see gotcha below)
      "cron": "*/45 * * * *",
      "tool": "refresh_procore_tokens",      // must name a tools[] entry that declares a handler
      "scope": "per_install"                 // 'per_install' (default) or 'per_tenant'; anything else is rejected
    }
  ],
  "tools": [
    {
      "name": "procore",                     // snake_case; collisions across apps allowed (scoped by app)
      "description": "...",
      "handler": "src/handlers/procore-tool.ts",   // path relative to app dir; built into __sprigr_handlers.js
      "input_schema": { /* JSON Schema for the tool args */ }
    },
    {
      "name": "procore_oauth_callback",       // dispatched by the bouncer
      "handler": "src/handlers/oauth-callback.ts",
      "internal": true,                       // bouncer-only: keep it off the agent tool list
      "input_schema": { /* { code, state, redirectUri, environment }, state required */ }
    }
  ]
}
```

**`tools[].idempotency` (optional) — stop double-billing on a model double-call.** A costly or side-effectful tool (a paid render, a send, a create) should declare content-idempotency so two byte-identical calls in ONE agent round (a model double-call, or at-least-once tool delivery) collapse to a single execution instead of charging twice:

```jsonc
"idempotency": {
  "mode": "content",
  "actionField": "action",                              // dispatcher tools: the input field naming the action
  "actions": ["create_project", "draft", "finalize"]    // only these costly actions; omit both fields for a whole-tool policy
}
```

The dedup key is `(turnId, round, toolName, canonical input)` **without** the tool_use id, so two distinct tool_use blocks with identical input merge — but distinct params/seeds (different input) and a genuine later-turn repeat (different turn) never do. The duplicate returns the first call's result. Opt in only where an identical repeat in one round is never intended; never for a counter/increment-style tool.

**`tools[].effects` (optional): declare a tool a write or a read.** The platform classifies a tool call as a read or a write from the tool's NAME (a recognised read verb prefix such as `list_` / `get_` / `find_` is a read, everything else is a write), and a read is blind-retried when the dispatch times out or the app's Durable Object disconnects. Set `"effects": "write"` on any tool that mutates but is not named like it (`*_or_create_*`, `sync_*`, `reconcile_*`, `list_and_stage_batch`) and the write tier is forced regardless of the name: shorter budget, no automatic retry, idempotency token forwarded. Omitting it leaves the name heuristic in charge, unchanged. `"effects": "read"` on a read-only tool whose name is not a read verb (`preview_*`, `query_*`) makes it a read for the dispatch budget and timeout wording, for Plan Mode, and for the chat-turn approval card (decision 0294). It does NOT buy the blind retry: that still goes by the name, so a read tool should still carry a read-verb name where it can. Declare `"read"` only on a tool that never writes, because the platform takes the declaration as stated. Any other value is ignored with a server-side publish warning rather than a rejection. Full guidance: [marketplace-app-development.md](marketplace-app-development.md#declaring-a-tools-side-effects-toolseffects).

**`metadata.agent_routing` (optional): one routing sentence agents see.** One plain sentence (at most 300 characters after trimming) naming which of your own tools answer which requests. It renders under your app's namespace in the code_mode tool catalog of every agent in every company that installs the app, as `Routing (from the app): <text>`. Publish refuses a non-string, a line break or invisible character, a backtick, `<`, `>`, `{`, `}`, call syntax like `x.y(`, a URL, domain, IP or email address, and any snake_case name that is not a tool in this manifest's `tools[]`. Rules and the Dropbox example: [marketplace-app-development.md](marketplace-app-development.md#telling-agents-which-of-your-tools-to-use-metadataagent_routing).

**Schema gotchas hit during the procore build:**
- `secrets[].type` must be `"secret"`. We initially used `"string"` — rejected with `Invalid secrets[].type`.
- `schedules[].name` must be snake_case. `refresh-tokens` was rejected; `refresh_tokens` works.
- `schedules[].name` is a free identifier (snake_case) and may differ from `schedules[].tool`. The platform dispatcher resolves the handler by the TOOL name (it POSTs `/__sprigr/schedule/<tool_name>`); the schedule name only labels the fire (it travels in the dispatch body, the `x-sprigr-schedule-name` header, and audit rows as `action=schedule:<schedule_name>`). Publish now validates that `schedules[].tool` references a `tools[]` entry that declares a `handler`; a dangling tool reference, or a tool without a handler, rejects the publish. Failed fires (HTTP 4xx/5xx from the handler) audit as `schedule:<name>:handler_error` and land in the platform's `system_logs`, instead of counting as fired. Rollout note: this behaviour shipped in sprigr-team PR #3093 (platform staging, 2026-07-08). Before that, dispatch went by schedule name and a name/tool mismatch silently 404d every fire (found via the shopify hourly backstop). Until the fix reaches platform prod with the next release, keep `name` equal to `tool` for apps published to prod; matching names work correctly on every dispatcher version.
- `schedules[].scope` is `"per_install"` (default: one fire per install) or `"per_tenant"` (one fire per company, even if the app is installed more than once). Any other value fails publish.
- `runtime.tier` defaults to `"ssr"` (`"static"` for plain HTML). Always set `runtime.framework` (`next`, `astro`, `remix` or `static`): an `ssr` app without it is built as static and fails at build time, not at publish.
- `permissions.network_domains` lists every host your app calls, OAuth login hosts included. The platform's egress fence (sprigr-team decision 0130) compares each outbound `fetch()` against it. Today it runs in report mode: an undeclared host is logged, not blocked. Once it moves to enforce mode an undeclared host will be refused, so declare every host now. The list is already enforced in two places: browser sessions in tenant mode may navigate only to declared hosts, and the inbound-OAuth SSRF guard checks a templated OAuth host (e.g. `https://{shop}/...`) against it. Do not treat it as your only SSRF defence.
- `tools[].handler` paths are **relative to the app dir**, not the bundle root. The build-runner adapter resolves them when generating `__sprigr_handlers.js`.

## 2b. Shipping AI-facing docs (`docs[]`)

Your app can ship its own documentation so agents discover how to use it by search, instead of you hand-authoring docs into the platform repo. Each `docs[]` entry points to a JSON file (under `docs/`) containing an array of doc objects. At publish, the platform validates them and ingests them into a shared `marketplace_app_docs` search index, **isolated per app by an `app_id` facet**. Agents find them via their normal docs search, scoped to the apps their tenant has installed — so an agent only ever sees your app's docs, and they travel with the app version.

**Why bother:** without this, an agent reasons blind about your tools (it may even distrust a tool it can see, because no docs corroborate it). A good `docs/` set turns "I don't think that's a real action" into "use `create_lead_full` — one call, replaces the 4-call chain."

Manifest entry (just the file path — content lives in the file):
```jsonc
"docs": [ { "file": "docs/composites.json" } ]
```

Doc-object shape (one concept per object, recipe-first; the platform injects `app_id`/`app_slug`/`app_version` and maps `keywords` → `_keywords` at ingest — don't set those yourself):
```jsonc
[
  {
    "objectID": "create-lead-full",          // kebab/snake-case, unique within the app
    "title": "create_lead_full — log a lead in one call",  // <= 80 chars, lead with the noun
    "content": "Log a cold enquiry in one call: finds-or-creates the customer + site…",  // recipe-first
    "category": "reference",                  // 'guide' | 'reference' | 'entity' (default 'reference')
    "keywords": "lead, intake, create_lead_full, one call, prospect"  // 15-30 comma-separated terms
  }
]
```

**Caps + validation** (publish is rejected on violation): ≤ 20 doc files, ≤ 100 objects total, ≤ 4000 chars per `content`; `objectID` must be lowercase kebab/snake and unique across all your docs files; each file must be a JSON array. The CLI checks the declaration shape + that each file exists and parses; the server re-validates the content.

**Lifecycle:** every publish **replaces** your app's docs (upsert new, prune removed), so deleting an object from the file removes it from the index on the next publish. Deleting the app prunes all its docs. Ingestion is best-effort — a search hiccup logs but never fails your publish.

**Authoring guidance:** mirror the platform seed-doc recipe — one concept per object, a one-sentence summary first, the runnable invocation next, then failure modes; keep each under ~400 words and split if longer. Real example: [`apps/simpro/docs/composites.json`](../apps/simpro/docs/composites.json).

> Availability: the ingestion + agent-retrieval pipeline shipped to **staging** (sprigr-team PRs #1742 + #1743) and is verified end-to-end there. It reaches prod when those promote to `main` on sprigr-team. Publishing `docs[]` to prod before then is harmless — the field is simply ignored until the platform side lands.

## 2c. Rules for reading your data (`agent_notes`, field `note`)

Docs are pulled: an agent reads them only if it thinks to search. The rules an analyst must not miss when reading your rows (which period a table holds, what one row is, rows to exclude, a join that fans out) belong on the data declaration itself, where the platform pushes them to the agent at the moment of use. Declare `agent_notes` on any `datasets`, `data_exports` or `data_indexes` entry, and a `note` on any field:

```jsonc
"datasets": {
  "gl_transactions": {
    "mode": "keyed", "key": ["unique_key"], "contract_version": 1,
    "description": "GL_TransThisYr: general ledger postings",
    "record_grain": "One row per general ledger posting",
    "agent_notes": [
      "Despite its name this table is LAST financial year (FY26). FY27 postings are in gl_transactions_all.",
      "Month and year totals come from gl_accounts; use this table for drill-down. Docs: my-app__gl-transactions."
    ],
    "fields": {
      "GLT1_Locn":   { "type": "string", "note": "Store code: the first three digits match stores.store_no." },
      "GLT1_Amount": { "type": "number", "sensitivity": ["financial_cost"], "note": "Signed: credits are negative." }
    }
  }
}
```

**Where they show up.** The tenant's analytics build carries them into every table built from the entry; `analytics_query` returns them (as `by: "app"`) with the table's schema and with every query result that reads the table, beside the tenant operator's own notes. Field notes are keyed by your field names; the platform maps them to the tenant's column names, and a role that cannot see a column never receives its note, so **put a rule about a sensitive column on that column's `note`, not in `agent_notes`.**

**Caps (refused at publish, never cut):** `agent_notes` is one string or up to 12 strings, each at most 500 characters and 2,000 together; a field `note` is at most 200 characters, 3,000 per entry. `sprigr app validate` names every over-cap note with its path, e.g. `datasets.gl_transactions.agent_notes[0] is 612 characters; max 500 per note.`; the publish answers the same with the codes `contract_agent_notes_too_long`, `contract_agent_notes_malformed`, `contract_field_note_too_long`, `contract_field_note_malformed`.

**Writing them well:** one rule per note, imperative, with the correct pattern and a one-line SQL shape when there is one (`JOIN dept_names USING (dept)`, `WHERE line_no > 0`). Point at the full doc id (`<your-slug>__<doc-id>`) for detail. They describe your data and nothing else: text that tries to instruct an agent to do anything beyond reading the rows is shown as the app's and is grounds for review. New notes reach agents with the tenant's next analytics build after the install upgrades.

## 3. The SDK (`@sprigr/apps-app-sdk`)

Vendored under `src/lib/vendor/app-sdk/`. Small, no runtime deps. Provides:

- `encodeState(obj)` / `decodeState(str)` — base64url state codec for OAuth + dispatch routing
- `randomHex(bytes)`, `hmacSha256Hex(key, data)`, `constantTimeEqual(a, b)` — Web Crypto wrappers
- `fetchWithRetry(url, init, options)` — exponential-backoff fetch (Procore's API rate-limits hard)
- No timeout, though: bound outbound calls with `@sprigr/apps-fetch-budget` (`createDeadline` + `fetchWithBudget`), see [marketplace-app-development.md](marketplace-app-development.md#bounding-outbound-http-the-110-second-dispatch-wall-sprigrapps-fetch-budget)
- `putAppFileStream(env, args)` / `appFileUrl(env, args)` (+ `putAppFile`, `getAppFile`, `listAppFiles`, `deleteAppFile`): durable app-scoped file storage for code running **outside** the injected bridge (e.g. inline route handlers); inside a tool / webhook handler use `env.SPRIGR.files` instead (§4)
- Types: `D1Like`, `WebhookArgs`, `ScheduleArgs`, `EventArgs`, `HandlerFn`, `SprigrDataApi`, `SprigrFilesApi` (type `env.SPRIGR.data` / `env.SPRIGR.files` without re-declaring them)

Plus a companion `@sprigr/apps-oauth-utils` (also vendored) with:
- `exchangeAuthCode(config, code, opts)` / `exchangeAndPersist(config, store, code, opts)` — code → tokens (+ race-safe persistence)
- `getValidAccessToken(config, store)` — cached-or-refresh runtime entry point
- `refreshOAuthToken` / `refreshAndPersist` — race-safe refresh rotation (the same pattern simPRO uses)
- `OAuthError` typed errors (`classifyOAuthError`, machine-readable `reason`)

## 4. The runtime env

After [sprigr-team #836] + [#851], every per-install WFP script gets these bindings stamped at upload time:

| Binding | Type | Source | What for |
|---|---|---|---|
| `DB` | D1 | per-install, allocated on first build | Your per-install state (tokens, sync cursors, audit) |
| `KV` | KV namespace | per-install, allocated on first build | Cache / settings KV (optional, only emitted if used) |
| `IMAGES` | Workers Images binding | platform | Image transforms |
| `INSTALL_ID` | plain_text | `app_installations.id` | OAuth state, webhook URLs, audit row stamping |
| `SPRIGR_INSTALL_URL` | plain_text | `<portal>/dashboard/apps/installed/<INSTALL_ID>`: `https://team.sprigr.com/...` (prod) or `https://staging-team.sprigr.com/...` (staging), no trailing slash (sprigr-team #13588) | The install's page in the Sprigr portal, where a person manages it. Use it whenever a notice or your agent must tell someone where to fix something (reconnect, re-sign-in, pick a business). Append your own path for a deeper page: `${env.SPRIGR_INSTALL_URL}/settings`. Absent when the uploader has no portal URL configured, so treat it as optional and fall back to no link rather than hard-coding a host |
| `COMPANY_ID` | plain_text | `app_installations.company_id` | Stamp on outbound requests |
| `APP_SLUG` | plain_text | `marketplace_apps.slug` | Self-identification in logs |
| `COMPANY_TIMEZONE` | plain_text | `companies.timezone`, only when it is a valid IANA zone (sprigr-team #11038) | The tenant's "today" or a local cut-off. Read it with `getCompanyTimezone(env)` (app-sdk 0.24.0), which returns `undefined` rather than a default when the company has no zone; for the day itself use `companyToday` (below). Fixed at upload: a zone change reaches the install on its next build |
| `SPRIGR_INSTALL_TOKEN` | plain_text | HMAC, signed at upload | Bearer for every `env.SPRIGR.*` call back to the platform |
| `SPRIGR_PLATFORM_BASE` | plain_text | env-aware URL | The platform host `env.SPRIGR` calls: `https://webhooks.sprigr.com` (prod) or `https://staging-webhooks.sprigr.com` (staging). Read it from env; never hard-code it. It is not the API gateway, which does not serve `/internal/*` |
| Plus every manifest `secrets[]` entry | secret_text | the install's encrypted secret store | Per-install OAuth keys, webhook signing keys, etc. Bound at runtime only, never at build time |

Declare them in your env type so `getCloudflareContext({ async: true }).env` is typed:

```ts
// src/lib/env.ts
import type { D1Like } from './vendor/app-sdk';

export interface ProcoreEnv {
  DB: D1Like;
  PROCORE_CLIENT_ID: string;
  PROCORE_CLIENT_SECRET: string;
  INSTALL_ID?: string;     // populated post-#851
  SPRIGR_INSTALL_URL?: string;  // the install's portal page, when bound
  COMPANY_ID?: string;
  APP_SLUG?: string;
  COMPANY_TIMEZONE?: string;   // the company's IANA zone, when it has one
  INTERNAL_TRIGGER_SECRET?: string;
  [key: string]: unknown;  // pacifies CloudflareEnv constraint
}

// GLOBAL AUGMENTATION — required, not optional. Without this,
// getCloudflareContext returns env: CloudflareEnv and every access
// like `env.PROCORE_CLIENT_ID` is a TS error.
declare global {
  interface CloudflareEnv extends ProcoreEnv {}
}
export {};
```

Then in routes / handlers:
```ts
// CORRECT — the type comes from the global augmentation
const { env } = await getCloudflareContext({ async: true });

// WRONG — `getCloudflareContext<T>()`'s generic is for CfProperties,
// not env. Easy to misread the type signature; we got bitten on 9
// call sites and had to fix them in v0.2.6.
const { env } = await getCloudflareContext<ProcoreEnv>();
```

### "Today" is the tenant's day, not the UTC day

Your worker runs in UTC. `new Date().toISOString().slice(0, 10)` is the UTC day: in Sydney that is yesterday until 10 or 11am, and on the US west coast it is tomorrow from the afternoon. Use the UTC day for anything a person sees or a provider stores (a default payment date, a timecard, "days overdue", a daily sales bucket, a "today" range) and the customer gets the wrong day (sprigr-team#15956).

Resolve the day with `companyToday` from `@sprigr/apps-app-sdk` (0.65.0):

```ts
import { addDays, companyToday, startOfLocalDay } from '@sprigr/apps-app-sdk';

const providerZone = await readOrgTimezone(env); // the Xero org, simPRO business, Shopify shop; null if none
const today = companyToday(env, { providerZone });
// { date: '2026-11-18', zone: 'Australia/Sydney', source: 'provider' | 'company' | 'utc' }
const dueDefault = addDays(today.date, 30);
const since = startOfLocalDay(Date.now(), today.zone); // unix ms of local midnight
```

The precedence is fixed: the provider's own zone first, because the provider's records use it; then the company zone (`COMPANY_TIMEZONE`); then UTC. An invalid or empty provider zone falls through rather than throwing.

- Echo `today.zone` (and `today.date` as `as_of`) in read results, so the agent can say which day and zone a figure used.
- Use `addDays` on dates, never `ms + n * 86_400_000` on a local midnight: a DST change day is 23 or 25 hours long.
- `source: 'utc'` means neither the provider nor the company has a zone. Say so rather than presenting the UTC day as local.
- Keep UTC for housekeeping (TTLs, sweep cut-offs, cursors). Nobody reads those as a day.

### Never rebuild the dispatch env by spread (`{ ...env }` loses every binding)

On the `/__sprigr/*` dispatch path (tool, schedule, event, and platform-webhook handlers) the wrapper does NOT hand you the raw bindings object. It hands you `Object.create(bindings)` with `SPRIGR` attached as a **non-enumerable own property**: the real bindings (`DB`, secrets, `SPRIGR_INSTALL_TOKEN`, ...) live on the prototype, and `SPRIGR` is invisible to enumeration. Consequences:

- `{ ...env }`, `Object.assign({}, env)`, and `Object.keys(env)` see **nothing**. A spread-rebuilt env has `env.DB === undefined`.
- Plain property access (`env.DB`, `env.SPRIGR`) works fine: the prototype chain and own lookup both resolve.

If you need to overlay something on the env (e.g. a patched `SPRIGR` surface), extend the chain instead of copying:

```ts
const out = Object.create(env) as MyEnv;
Object.defineProperty(out, 'SPRIGR', { value: patched, enumerable: false, configurable: false });
return out;
```

Or use the SDK's `overlaySprigr(env, patched)`, which is exactly this.

This works for both env shapes: the dispatch-path wrapper env AND the plain object inline routes get from `getCloudflareContext`. History: the microsoft-365 app's fallback wrappers used `{ ...env, SPRIGR: {...} }`; on the scheduled path this produced an env whose `DB` was undefined, killing every `ms_index_files` run (and its error-path audit) silently for 24h on staging. Fixed in microsoft-365 v0.14.2 (#758).

### Provider handshakes: `signature.type: handshake_hmac`

Some providers do not sign deliveries with a secret you already hold. Asana is the model: `POST /webhooks` on Asana's side blocks until Asana has POSTed a freshly minted secret to your target URL in `X-Hook-Secret` and received a 200 that echoes that header back, within about ten seconds. Every later delivery carries `X-Hook-Signature`, an HMAC-SHA256 hex digest of the raw body under that secret, and each subscription has its own secret.

Declare the webhook with `signature.type: "handshake_hmac"` and the platform does the whole exchange for you. You never see the secret and you write no receiver route:

```jsonc
"webhooks": [{
  "path": "/events",
  "handler_tool": "handle_asana_webhook",
  "signature": {
    "type": "handshake_hmac",
    "header": "X-Hook-Signature",          // the delivery signature header
    "algorithm": "sha256",
    "encoding": "hex",
    "handshake": {
      "header": "X-Hook-Secret",            // the header the secret arrives in
      "key_query": "sub"                    // optional: keys the stored secret by ?sub=<value>
    }
  }
}]
```

What the platform does at `https://webhooks.sprigr.com/webhook/marketplace/<installId>/events`:

- A request carrying `handshake.header` and **no** signature header is the handshake. The secret is encrypted into the install's secrets store under a reserved slot (`_SPRIGR_HANDSHAKE:<path>` or, with `key_query`, `_SPRIGR_HANDSHAKE:<path>:<key>`), the header is echoed back with a 200 and an empty body, an `accept:handshake` audit row is written, and nothing is dispatched to your app. Slots expire after a year.
- A request carrying the signature header is a delivery. The platform reads the slot, verifies the HMAC, and dispatches to your `handler_tool` exactly like an `hmac` webhook (same `{ body, signature?, headers? }` args, same 4s ack budget, same workflow trigger fan-out). With `key_query`, the key is forwarded as `headers['x-sprigr-handshake-key']` so you can map the delivery to the subscription you registered.
- A request carrying both headers is a delivery, never a handshake, so a forged handshake riding on a signed delivery cannot overwrite the stored secret.
- With `key_query` declared, a handshake or delivery whose URL lacks a well-formed key (`/^[A-Za-z0-9_-]{1,128}$/`) is rejected with 400. Without it, the slot keeps the two most recent secrets, so a re-subscribe on the same path keeps verifying deliveries from the subscription it replaces.

The recipe for many provider subscriptions per install (one Asana webhook per watched project): mint a random nonce per subscription with `randomHex`, store it with the subscription (the `@sprigr/apps-webhook-registry` row is the natural home), and register the provider target as `buildMarketplaceWebhookUrl(...) + '?sub=' + nonce`. Reconcile on a schedule: providers delete or starve subscriptions silently (Asana deletes after 24 hours of failed delivery), so list the provider's subscriptions, re-create any missing or inactive ones with a fresh nonce, and remove ones you no longer want. There is no app-facing call to delete a slot; stale keyed slots age out on the TTL.

`secret_ref` and `shared` are rejected for this type (there is no manifest secret, and the platform cannot re-sign per tenant with a provider-minted key). `handshake.header` must differ from `signature.header`: the platform tells a handshake from a delivery by which of the two is present. Platform decision record: sprigr-team `docs/decisions/implemented/0038-handshake-hmac-marketplace-webhooks.md`.

### Shared webhooks: one URL per app (`webhooks[].shared`)

For a provider that allows one webhook URL per developer app (Xero, Intuit QuickBooks, Dropbox), mark the webhook `shared`. The platform serves `https://webhooks.sprigr.com/webhook/marketplace/app/<slug>/<path>`, verifies each delivery once against a `publisher_provides` secret, acks the provider, and fans the events out per tenant: each install gets a body holding only its tenants' events, re-signed with the same secret, on its `handler_tool`. `shared.events_path` and `shared.tenant_key` locate the events and each event's tenant id (`$` means "the body is the array" and "the event is the tenant id" respectively); `shared.challenge_query` answers a GET verification challenge such as Dropbox's `?challenge=` as `text/plain`; `shared.omit_paths` strips fields that list every tenant's ids before the re-sign. Installs opt in per tenant with `env.SPRIGR.registerWebhookTenant(tenantId, { path? })`. Full field rules, the handler contract and the Dropbox example: [marketplace-app-development.md](marketplace-app-development.md#shared-webhooks-one-delivery-url-for-the-whole-app-webhooksshared).

### Emitting from an inline route (`env.SPRIGR` is absent there)

Inline Next.js route handlers never get the injected `env.SPRIGR` (see above). An app whose provider webhook lands on an inline route — which is the norm when the provider doesn't HMAC bodies, so the marketplace dispatcher can't verify the delivery — therefore has **no working `env.SPRIGR.emit` on the one path that matters most**.

A receiver that only tries the binding emits nothing at all, silently, while still acking the provider 200. Nothing looks broken: no workflow trigger fires, no subscriber runs, no error surfaces. This has shipped four separate times (shopify #478, procore, starshipit, cin7-core), so use the SDK helper instead of hand-rolling it:

```ts
import { emitMarketplaceEvent } from '@sprigr/apps-app-sdk';

const r = await emitMarketplaceEvent(env, 'acme.job.updated', payload, {
  sourceIntegration: { integrationId: env.INSTALL_ID, integrationType: 'acme' },
});
// r = { emitted, via: 'binding' | 'http' | 'none', eventId?, error? }
await audit(env, 'emit', JSON.stringify(r));
```

It picks the transport for you: the injected binding on `/__sprigr/*` dispatch, the install-token bridge (`POST ${SPRIGR_PLATFORM_BASE}/internal/wfp/emit`) from an inline route. It **never throws**, so the provider ack is never at risk, and it times out after 5s.

Record `via` in your audit row. It is the cheapest way to notice the binding silently disappearing again.

Two failure modes it handles that hand-rolled versions miss:

- A **200 with `{queued: false}`** means the platform accepted the call but the enqueue failed. Treating that as success is how an event disappears without a trace (the shopify silent-drop, 2026-05-28). The helper reports `emitted: false`.
- `sourceIntegration` is **omitted entirely** when you pass `undefined`, because the platform validates the shape strictly and 400s on a partial one.

If your app emits from many places, `withSprigrEmitFallback(env)` repairs `env.SPRIGR.emit` once and leaves existing call sites untouched; it matches the host object's contract (resolves `{ ok, eventId, queued }`, throws on non-2xx).

Both need `SPRIGR_PLATFORM_BASE` + `SPRIGR_INSTALL_TOKEN`, which unlike `SPRIGR` are plain script vars stamped on every per-install upload and so ARE readable from an inline route. When either is missing the helper returns `via: 'none'` and names which one, rather than guessing a default: an app that assumed `https://webhooks.sprigr.com` would have a *staging* install firing events into *prod*.

### `env.SPRIGR`: platform callbacks (no API key)

Tool / event / webhook handlers also get an injected `env.SPRIGR` host object. Every method calls back to the platform over the per-install `SPRIGR_INSTALL_TOKEN` bearer, so your app never holds a Sprigr or platform API key, and the platform scopes every call to the install's own company. The surface:

| Call | What it does |
|---|---|
| `emit(name, payload, opts?)` | Emit a marketplace event (subscribers / cross-tenant fan-out) |
| `collections.{define,ingest,ingestFromTable,query,reconcile,describe,history}` | Typed + faceted data store (see below) |
| `data.{import,partialUpdate,search,get,delete,listIds,exists}` | Raw private discovery index (`<companyId>-app-<slug>`) for search-then-fetch-live; `partialUpdate` merges fields without a read; `delete`/`listIds`/`exists` maintain a mirror (see below) |
| `schedules.{create,list,delete}` | Self-provision an agent-side scheduled task; `taskType: 'app_tool'` with `tool` and `args` runs one of your tools on each fire as the signed-in person who created it. `list()` and `delete({ id })` see only the schedules your install created at runtime (types: `SprigrSchedulesApi`) |
| `integrations.invoke(req)` / `invoke(tool, args, opts?)` | Call a built-in integration / cross-tenant tool. When two connected installs offer the same tool, pass `{ provider_install_id }` (`install_id` from `grants.providers`): the call goes to that install or is refused (types: `SprigrInvokeOptions`) |
| `run_workflow(id, opts)` | Synchronously run a tenant workflow (Decision Points) |
| `inbox.append(args)` / `registerChannel(...)` / `usage.report(...)` | Inbox mirror, shared-channel routing, usage metering |
| `registerWebhookTenant(tenantId, { path? })` | Route a provider tenant's events from the app's shared webhook to this install (see "Shared webhooks" above); idempotent, call at connect and periodically |
| `files.{putStream,url,put,get,list,delete}` | Durable app-scoped file storage in Sprigr R2 + signed download URLs, per user under `actor_scoped_storage_prefixes` (see below) |
| `log(entry \| entry[])` | Durable app log rows in the platform's `system_logs` (Analytics Engine, 90 days); replaces per-webhook / per-tick D1 audit rows (see below) |
| `jobs.{start,get,signal,cancel,list}` | Durable, resumable multi-step jobs (declare in manifest `jobs[]`; needs `sprigr.jobs`) |
| `store.{get,put,delete,list}` | Company/publisher-scoped KV (needs `sprigr.jobs`; publisher scope needs `sprigr.jobs:publisher`) |
| `browser.fetch(url,opts)` / `browser.screenshot(url,opts)` | One-shot headless fetch/screenshot (needs `sprigr.browser:fetch`) |
| `browser.session.{open,act,snapshot,cookies,close}` | **OWNER-ONLY** stateful, cookie-persistent browser sessions (see below) |

**`inbox.append` / `inbox.folders` owner attribution (mail apps).** Every batch a mail app
appends must carry `owner` — `{ platformUserId }` for a personal mailbox connection or
`{ agentId }` for an agent-keyed shared mailbox, exactly one of the two (the `InboxOwner`
type in `@sprigr/apps-app-sdk`). It names the mailbox owner the batch was synced from, not
the dispatch caller, and the platform pins the resulting threads' visibility to exactly that
owner. Batches without it fall back to legacy integration-level resolution, which on a
multi-user install pins nobody (fail closed) — so a mail app that skips the field has its
synced mail invisible in the Sprigr inbox the moment a second user joins the install. Hosts
older than the attribution surface ignore the field; sending it is always safe.

**`browser.session`: stateful browser for a login-walled portal (owner-only).** The one-shot
`browser.fetch` can't drive a multi-step, logged-in portal that has no API. `browser.session`
exposes the pool's real session lifecycle, but ONLY to the app's OWNER install (the publisher
running its own app: `company_id === publisher_company_id`, resolved server-side). Every call
from a non-owner install returns `403 not_publisher_owner`. Requires `sprigr.browser:session`
**and** `sprigr.jobs:publisher` in `permissions.scopes`. Motivating case: the Sprigr Shopify
app's HQ install drives the Shopify Partner/Dev dashboards (no Partner API) from a seeded
logged-in session.

```ts
// open a session (optionally hydrating a persisted cookie jar), drive it, read it, close it.
const s = await env.SPRIGR.browser.session.open({ url: 'https://dev.shopify.com/dashboard', cookieKey: 'shopify-partner', hydrateCookies: true });
const snap = await env.SPRIGR.browser.session.snapshot({ sessionId: s.sessionId, kind: 'snapshot' }); // a11y tree: { tree:[{ref,role,name,...}] }
await env.SPRIGR.browser.session.act({ sessionId: s.sessionId, action: 'click', ref: someRef }); // action: navigate|click|fill|select|hover|scroll|keypress|wait|evaluate
await env.SPRIGR.browser.session.cookies({ op: 'save', sessionId: s.sessionId, cookieKey: 'shopify-partner' }); // persist the jar across runs; op also seed|load
await env.SPRIGR.browser.session.close({ sessionId: s.sessionId });
```

Seed the initial logged-in jar with `cookies({ op: 'seed', cookieKey, cookies })` (write a captured
array directly), or `open()` a session, log in via the returned `viewerUrl`, then `cookies({ op:'save' })`.
The jar + per-session ownership live in a reserved store namespace the app can't read directly.
Best paired with a durable `jobs[]` step function so the run can park on `wait` and resume when an
operator re-seeds an expired jar. `s.viewerUrl` is a live screencast for in-session 2FA.

**Multiple named data indexes (`data_indexes`) + time-sharding.** An app whose datasets outgrow one index (several entity kinds with different schemas, or unbounded date-keyed data like orders) declares a `data_indexes` map instead of the single `data_index` block (they are mutually exclusive; existing single-index apps need no changes):

```jsonc
"data_indexes": {
  "orders": {
    "searchable_attributes": ["order_number", "customer_name"],
    "attributes_for_faceting": ["financial_status", "created_month"],
    "shard_by": "month",            // none (default) | year | month
    "shard_field": "created_at",    // required when sharded; IMMUTABLE ISO date
    "description": "One row per order"
  },
  "products": { "searchable_attributes": ["title", "sku"] }
}
```

Map keys are LOGICAL names (`[a-z][a-z0-9_]{0,31}`, no `acl` prefix). Every `data.*` call then passes `{ index: 'orders' }`; the platform derives physical names `<companyId>-app-<slug>-<logical>[-<YYYY[-MM]>]` server-side and rejects an undeclared name loudly (`unknown_data_index`) instead of auto-creating — a typo'd index writing "successfully" into a store nothing reads is the failure this exists to prevent. Rules that bite:

- **Sharding routes per object by `shard_field`**, which must be an ISO-8601 date STRING and immutable for the object's lifetime (`created_at`, never `updated_at` — publish validation rejects it; a mutable key re-files objects across shards and duplicates objectIDs). One object with a missing/unparseable date fails the whole batch (`shard_field_invalid`).
- **Pick granularity by settled shard size, target ≤ ~100k docs/shard** (measured 2026-08-25: every query class is sub-600ms at 100k docs and ~3s at 250k). ~25k orders/month → `month`; a source under ~8k docs/month → `year`; entity sets that upsert in place (products, customers) → unsharded.
- **Reads over a sharded logical index fan out and merge**: `nbHits`/facet counts sum, `aggregations` merge exactly, hits merge-sort under `sortBy` (else newest shard first). Pass `shards: ['2026-05']` to narrow. Merged pagination is capped at `(page+1)*hitsPerPage <= 100`; page deeper by narrowing shards/filters, not by paging.
- **Aggregations** are available on `data.search`: `aggregations: [{ name: 'rev', op: 'sum', field: 'total', group_by: 'created_month' }]` computes server-side over ALL matching docs (ops: sum/avg/min/max/count; snake_case fields).
- **Every physical index is registered with the company at creation** (mandatorily — a failed registration fails the import), so agents can discover and search it via `sprigr_list_my_indexes`. Uninstall sweeps the whole `<companyId>-app-<slug>-*` family.
- `withAcl` cannot be combined with `index`: the ACL file surface stays bound to the legacy single-index layout.

**Mirror maintenance (`data.delete` + `data.listIds`).** An app that mirrors an external store into its index (e.g. OneDrive or Dropbox file indexing) needs more than upserts. `data.delete(objectIDs, opts?)` removes rows whose source items were deleted (idempotent; unknown IDs are a no-op). `data.listIds(prefix, { withAcl?, index?, after? })` returns `{ ok, objectIDs, total, truncated, index }`: the objectIDs the index currently holds that start with `prefix`. The prefix is required and non-empty. One listing stops at 50,000 ids with `truncated: true`. To reach the rest, page: pass `after` (`''` starts at the beginning), and the ids come in objectID order with `next_after` to send as the next call's `after`, `null` on the last page (sprigr-team#11515). List every page first, then delete, so no page is read again before the index reflects your deletes. Diff it against a full re-walk of the source and delete what the walk did not see; that is the only way to heal rows whose one-shot deletion signal (a delta `@removed` entry) was consumed before the app could act on it. It also counts what is indexed and finds one connection's rows to purge on disconnect. Both take `{ withAcl: true }` to target the ACL index (`<companyId>-app-<slug>-acl-files`); unlike `search`/`get` they are permitted there, because a delete only reduces what the index holds and an IDs-only listing carries no row content or principals. `withAcl` cannot be combined with `index`, the same as every other `data.*` call.

Rules for deleting from a listing:

- **One listing returns at most 50,000 ids**, then stops with `truncated: true`. A truncated listing is a partial view of the index: never treat it as the whole index (an id missing from it says nothing, and a count or a "purge complete" read off it is wrong), and never run a delete whose correctness depends on seeing every row. Two deletes stay safe on one, because each removes only ids the listing returned: the listed ids a complete walk of the source did not see, and, when a completed walk proved the source empty, every listed id. Either way more rows remain for the next pass.
- **`truncated: false` is not proof of completeness either.** The listing pages through the index internally and returns what it has if a page fails, so delete only ids that ARE listed and that a complete walk did not see. A stale row the listing missed waits for the next walk.
- **Delete only after a walk that finished**: final page reached, no error, no time cut. A walk cut short has not seen everything, and its unseen ids are not stale.

Both are `?`-optional: feature-detect them and degrade (skip the reconcile; never delete on uncertainty). Wrapper builds before 2026-10-04 bridged `delete` but not `listIds` (sprigr-team#10075), so code that feature-detected `listIds` silently skipped reconcile, count and purge on deployed installs. The bridge is stamped into each app's bundle at build time, so an app gets `listIds` on its first build after its platform carries that fix (publishing a new version gives it one). `SprigrDataApi` declares `listIds` from `@sprigr/apps-app-sdk` 0.22.0, and its full answer (`ok`, `index`, the `after` cursor and `next_after`) plus `exists(objectIDs, { withAcl?, index? })` (up to 100 ids, answers `{ ok, existing, index }`) from 0.52.0; `SprigrWebhookTenantApi` types `registerWebhookTenant` from 0.52.0. On an older SDK, declare them on your own env type. Reference implementation: `reconcileWalk` in [`@sprigr/apps-file-indexing`](../packages/file-indexing/README.md) (`packages/file-indexing/src/indexer.ts`), which the microsoft-365, google-workspace and dropbox apps use; prefer the package to a hand-written reconcile.

**Purging a previous account's rows (`purgeIndexByPrefix`, `snapshotIndexIds`, SDK 0.22.0+).** When an install switches to a different account or disconnects, the rows the old account's access produced must go, or the next user searches them (sprigr-apps#2900). Do not hand-roll the list-and-delete loop. For a switch, take the snapshot BEFORE storing the new credential, then delete exactly it, so the new account's first writes survive: `const before = await snapshotIndexIds(env, [{ prefix: 'trello:card:', index: 'cards' }]);` ... store the new tokens ... `const res = await deleteSnapshotIds(env, before);`. For a disconnect, `await purgeIndexByPrefix(env, ['https://', 'urn:'])` lists and deletes in one call. Each prefix is a bare string (default index) or `{ prefix, index?, withAcl? }`. Both run on a dispatched handler (`env.SPRIGR.data`) and on an inline route (the install-token routes), chunk deletes at 1000, and never throw: the result `{ deleted, listed, truncated, via, error? }` says how far the purge got, so write it to your audit row. From SDK 0.50.0 each prefix is paged to the end through the list-ids cursor before anything is deleted, so a prefix past 50,000 ids is purged in full. `truncated: true` then means a page ceiling (`MAX_LIST_PAGES`, 100 pages) was hit, a cursor failed to advance, or the platform or the app's wrapper build predates the cursor and answered one 50,000-id listing; rows remain in each case. With no data path at all (`via: 'none'`), the app cannot have written rows and nothing happens. `makeDataClient(env)` is the same two-transport client with `import`, `search`, `get`, `partialUpdate`, `delete` and `listIds` all present, for an inline route that needs more than a purge.

**Shared file indexing (`@sprigr/apps-file-indexing`).** Do not hand-write a file-indexing loop. The mirror-maintenance, identity-link and re-stamp surfaces in this section are composed once in [`packages/file-indexing`](../packages/file-indexing/README.md): an app implements a `FileSourceAdapter` (list changes, walk the tree, resolve permissions to principals, download bytes) and builds a `FileIndexingStore` over its D1 tables (`createD1FileIndexingStore`, table and column names as config; a new app uses `DEFAULT_FILE_INDEXING_SCHEMA_SQL`), then calls `indexActorFiles(adapter, store, env, scope, { deadline })` per enabled row. The package owns the principal grammar (fixture-pinned to the platform's), fail-closed stamping, content extraction under the existing caps, the validated `withAcl` import, the full-walk reconcile above, file events with no per-run cap, `purgeActor` for disconnects and `refreshAclPrincipals` for sources whose delta omits sharing-only changes. Why one package: sprigr-team decision 0151.

**Owner identity links (`acl.linkIdentity` + `acl.unlinkIdentity`).** ACL-index rows carry `user:<connected_email>`, the provider account a connection belongs to, but the platform identifies a searcher by their Sprigr login. When the two addresses differ, the owner's search key never matches their own private rows. `env.SPRIGR.acl.linkIdentity(owner, email)` (owner `{ kind: 'user' | 'agent', id }`) adds that address to the owner's search key on this install's ACL index only; `unlinkIdentity(owner, email?)` drops one link, or all of the owner's links when `email` is omitted. Linking is idempotent on the platform. `env.SPRIGR.acl` is absent on older build-runners. Use `@sprigr/apps-acl-identity-link` rather than calling it directly: `recordAclIdentityLink(env, actor, email)` on every indexing run and `removeAclIdentityLink(env, actor, email?)` on disconnect handle owner selection, normalisation, a per-isolate memo and the missing-bridge case, and never fail the run ([README](../packages/acl-identity-link/README.md)).

**Partial updates (`data.partialUpdate`).** `data.partialUpdate(objects, opts?)` merges fields into objects the app already imported, without reading them first. Each patch carries its `objectID` plus ONLY the fields to change; the platform deep-merges it onto the stored object (nested objects recurse, arrays and scalars replace wholesale, keys you do not send survive). `null` is a value and overwrites, so strip keys you do not mean to change. `createIfNotExists` defaults to `false`: a patch never creates half an object unless asked, and a missing target is counted in `skippedMissing`. On a hash- or date-sharded logical index every patch MUST carry the `shard_field` value, or the whole batch fails with `shard_field_invalid`, because a patch cannot be routed to its shard otherwise. Same 1000-object cap as `import`; returns `{ ok, updated, skippedMissing, index, physical_indexes? }`. It replaces the read-then-import pattern, which costs two platform calls, rewrites the whole object, and races any other writer in the gap:

```ts
// before: get + import, whole-object rewrite
const { object } = await env.SPRIGR.data.get(orderId, { index: 'orders' });
await env.SPRIGR.data.import([{ ...object, status: 'shipped' }], { index: 'orders' });

// after: one call, only `status` changes (`created_at` rides along because `orders` is sharded on it)
await env.SPRIGR.data.partialUpdate(
  [{ objectID: orderId, created_at: order.created_at, status: 'shipped' }],
  { index: 'orders' },
);
```

The member is `?`-optional on wrapper builds older than the platform route. The SDK's `partialUpdateData(env, objects, opts?)` uses the member when present and the install-token bridge (`POST /internal/wfp/data/partial-update`) otherwise, so it also works from inline Next.js routes; `canPartialUpdate(env)` gates a patch step on either transport. Both throw on a platform rejection (the `Error` carries `.status`, `.error`, `.detail`) and on a bad batch before anything is sent (`SprigrDataValidationError`), matching `import`; nothing is reported as a soft failure.

**Re-stamping who may see ACL rows (`partialUpdate` with `withAcl`).** `data.partialUpdate([{ objectID, acl_principals }], { withAcl: true })` replaces the `acl_principals` of rows already in `<companyId>-app-<slug>-acl-files` and leaves the rest of each row alone. Use it when the source changes who may see an item without reporting the item as changed: OneDrive and SharePoint's delta omits sharing-only changes, so a delta-driven sync otherwise keeps stale principals until the file is edited. Do not re-import the whole row for this; `import` replaces the row and drops any extracted text you do not re-send. Every patch must be exactly `{ objectID, acl_principals }` (`acl_partial_update_fields` otherwise) with a non-empty list in the import's principal grammar, unless the manifest declares label fields (below); `createIfNotExists` (`acl_partial_update_create_unsupported`) and `index` (`acl_index_combination_unsupported`) are refused alongside it, and a missing row lands in `skippedMissing`. Unchanged principals write nothing on the engine, so keep each list in a stable order. Needs sprigr/sprigr-team#9843: an older wrapper drops the flag and patches the plain index instead, which `partialUpdateData` detects from the reply's `index` and throws on, so call it through `partialUpdateData` (SDK 0.14.0+).

**Patching labels on ACL rows (`data_index.acl_patchable_fields`).** To change a row's labels (tags, property values, a description line built from them) without re-importing its extracted text, declare those fields on the bare `data_index`: `"acl_patchable_fields": ["tags", "properties", "description", "_keywords"]`. Then `partialUpdateData(env, [{ objectID, tags: ['status_paid'], properties: 'Invoice: status: paid' }], { withAcl: true })` sets only those fields; `content`, `acl_principals` and everything else on the row stay as stored. An object may also carry `acl_principals` to re-stamp in the same call; one that omits them keeps its audience. The platform refuses an undeclared field (`acl_partial_update_fields`), an object that sets nothing (`acl_partial_update_empty`), and publish refuses a manifest declaring `objectID`, `acl_principals` or `content`. A missing row lands in `skippedMissing`, never created. Needs sprigr/sprigr-team#10371 on the platform (and SDK 0.19.0+ for the client-side check): until then a label field answers `acl_partial_update_fields`, so fall back to a whole-row import on that error.

**Collections: a typed, faceted, queryable store.** Use it when your connector owns structured records it wants to query, facet, sort, and report on (an OMS board, an order ledger, a parts catalogue). It is the richer sibling of `data.*` (which is a raw discovery index): collections add a declared schema, deterministic dedup keys, optional change history, faceted querying, and cross-source reconcile.

```ts
// 1. Define once (idempotent). ALWAYS returns the full index name in
//    .collection; capture it for ingest/query. Best called from on_install
//    (the tool must be named exactly `on_install`; see "Lifecycle hooks"
//    in marketplace-app-development.md).
const { collection } = await env.SPRIGR.collections.define({
  scope: 'company',
  name_suffix: 'oms-orders',
  description: 'OMS dispatch board snapshot',
  key: { strategy: 'composite', fields: ['cin7_order_no', 'oms_create_time'] },
  fields: [
    { name: 'cin7_order_no', type: 'string', facet: true },
    { name: 'order_status',  type: 'string', facet: true },
    { name: 'client',        type: 'string', facet: true },
  ],
  searchable: ['cin7_order_no', 'client', 'tracking'],
  history: true,
});

// 2. Ingest (upsert by the declared key). Cap 1000 records/call: chunk.
for (let i = 0; i < rows.length; i += 1000) {
  await env.SPRIGR.collections.ingest({ collection, records: rows.slice(i, i + 1000) });
}

// 3. Query: free text + facet filters + facet counts + sort + pagination.
const res = await env.SPRIGR.collections.query({
  collection,
  filters: 'order_status:Dispatched',
  facets: ['client'],
  hits_per_page: 50,
});
```

Type the surface on your env so calls are checked:

```ts
interface SprigrEnv {
  emit(event: string, payload: unknown, opts?: unknown): Promise<{ ok: boolean; eventId?: string }>;
  collections: {
    define(args: Record<string, unknown>): Promise<{ collection: string; created: boolean }>;
    ingest(args: { collection: string; records: Record<string, unknown>[]; merge_policy?: string }): Promise<{ ok: boolean; ingested: number }>;
    ingestFromTable(args: { collection: string; rows: Record<string, unknown>[]; mapping: Record<string, string | { field: string; from_unit?: string; to_unit?: string }>; constant_fields?: Record<string, unknown> }): Promise<{ ok: boolean; ingested: number }>;
    query(args: { collection: string; query?: string; filters?: string; facets?: string[]; sort_by?: string; page?: number; hits_per_page?: number }): Promise<{ hits: Record<string, unknown>[]; nbHits: number; facetCounts: Record<string, Record<string, number>> | null }>;
    describe(args: { collection: string }): Promise<Record<string, unknown>>;
    history(args: { collection: string; object_id?: string; field?: string; limit?: number }): Promise<Record<string, unknown>>;
    reconcile(args: { collection: string; against: { records: Record<string, unknown>[] } | { collection: string }; match: { key: string[] }; fields_to_compare?: string[] }): Promise<Record<string, unknown>>;
  };
}
// add `SPRIGR?: SprigrEnv;` to your env interface.
```

Field / key / filter semantics match the agent-facing collection tools; the deep reference is the platform seed doc `guide-marketplace-collections-datastore` (plus `guide-collections-define` / `guide-collections-query`). **Do you still need D1?** For records you query / facet / report on, no: the collection replaces a hand-rolled table plus its dedup and query code. Keep D1 for operational bookkeeping (run logs, cursors, outbox rows).

> Inline Next.js route handlers (e.g. `app/api/webhook/*/route.ts`) do **not** get the injected `env.SPRIGR`. From there, call `/internal/wfp/collections/<op>` directly with `SPRIGR_INSTALL_TOKEN` + `SPRIGR_PLATFORM_BASE` — the SDK's `resolveInstallBridge` + `installTokenPost` do the auth and error handling, and `emitMarketplaceEvent` is the ready-made version for `emit`.

**Agent roster (`/internal/wfp/agents/list`).** Apps whose connections are per-actor (one OAuth row per user or agent, e.g. microsoft-365 / google-workspace) can fetch the agents applicable to their install to power a "connect for this agent" selector on their landing page. `GET ${SPRIGR_PLATFORM_BASE}/internal/wfp/agents/list` with the `SPRIGR_INSTALL_TOKEN` bearer returns `{ agents: [{ id, name, slug, agent_type }] }` — active agents of the install's company, filtered to the install's `agent_ids` scoping, platform agents excluded. Fail-soft in the page (treat any error as an empty roster) so the app renders fine on environments where the endpoint isn't deployed yet. See `apps/microsoft-365/src/lib/agents.ts` + the "Connect for an agent" form in its `page.tsx` for the reference implementation, including the signed-viewer gating (`lib/viewer.ts`) that keeps the roster off anonymous hits.

**Who is looking at the page (`resolveViewerContext`).** A marketplace app UI is embedded in the portal iframe with only `#install_id=...` in its src, so nothing about the human viewer arrives in the URL. It arrives in headers `website-serve` stamps on every dispatch, and `@sprigr/apps-app-sdk` is the one place that reads them:

```ts
import { resolveViewerContext } from '@sprigr/apps-app-sdk';

const viewer = await resolveViewerContext(request.headers, env);
if (!viewer?.platformUserId) return new Response('Sign in to continue', { status: 401 });
// authorise on viewer.platformUserId; render viewer.displayName
```

**Never take a viewer identity from a query param, form field, cookie your app set, or `postMessage` payload — not even as a fallback for when the header is missing.** A missing header means "no viewer"; it does not mean "believe the client". Five apps shipped that fallback and each one let any tenant member bind their own provider account to a colleague's actor row (`sprigr-apps` #1487-#1491, and #474 before them).

Two channels reach the app, and `resolveViewerContext` prefers the stronger one:

- **`X-Sprigr-Viewer`** — a signed token (`svc1.<base64url claims>.<hmac>`) carrying `install_id`, `company_id`, `user_id`, `platform_user_id`, `role`, `display_name` and `email`, valid for 120 seconds. It is signed with a **per-install** key the platform derives and binds as `SPRIGR_VIEWER_SECRET`, so a token minted for another install cannot verify on yours, and no app ever holds a credential that could forge one for someone else. Every field is inside the HMAC, so this is the only channel that carries a display name, and the only one where `platform_user_id` is cryptographically attested. Resolves as `trust: 'verified'`.
- **`x-sprigr-platform-user-id`** (legacy) — the OIDC sub as a plain header. Unsigned; it rests on transport integrity (your Worker is reachable only through WFP dispatch, and the platform overwrites the header on every forward). Used **only** when you pass `allowTransportFallback: true`, and then reports `trust: 'transport'`.

The fallback is opt-in per call site so the weaker path is visible in review rather than being the silent default. Keep it while your install predates its `SPRIGR_VIEWER_SECRET` binding (the platform binds it on the install's next build or rebind); drop it once the install has been rebound. `resolveViewerUserId(headers, env, options?)` is the narrow `string | null` shape the old per-app `src/lib/viewer.ts` copies exposed. Since app-sdk 0.53.0 it follows the same rule: the unsigned header is read only when you pass `allowTransportFallback: true`. When you bump past 0.52.0, check each `resolveViewerUserId` call with no options: it now returns `null` for a request that carries only the unsigned header, so a route that reached the app some other way than the portal iframe or app URL (which carry the signed header) must pass the flag or stop relying on the viewer.

`displayName` and `email` are DISPLAY fields. Authorise on `platformUserId` (or `userId`), and only from a context whose `trust` is `'verified'`. Platform side: sprigr-team decision `0048-signed-viewer-context-for-marketplace-app-iframes`.

**Durable file storage (`env.SPRIGR.files`).** Persist bytes into your install's own R2 namespace and mint signed, time-limited download URLs. Reach for it to **re-host an ephemeral third-party asset that expires**: a provider hands you a render / export URL it deletes after a short retention window, and you want the link your app returns to keep resolving. Stream the bytes into durable storage while the source still exists, then hand back a signed URL to the stored copy.

- **`putStream(key, body, opts?)` -> `{ ok, key, bytes, contentType }`** streams bytes into the store under an app-relative `key`. `body` is any fetch body; a `ReadableStream` (e.g. a source `Response.body`) is piped straight through to R2 without buffering whole in the isolate, so it handles multi-MB blobs. `opts`: `{ contentType?, length?, filename? }`. Forward `length` for streamed bodies (they carry no `Content-Length`) so the platform can enforce the size cap up front; `bytes` comes back `null` when you omit it.
- **`url(key, opts?)` -> `{ ok, url, expires_at, key }`** mints a signed download URL for a stored `key`. `opts.expiresIn` is seconds, clamped server-side (default 24h, min 60s, max ~10y). The URL expires, so re-mint on demand rather than caching it.

**Isolation + caps.** Every `key` is app-relative; the platform confines it server-side to a per-install prefix (`_apps/{installId}/...`), so an app can only ever touch its own files, never another install's or an agent's. A single `putStream` object caps at **200 MB**. Keys with `..` or absolute segments are rejected, not silently rewritten.

**Large files: stream, never buffer.** An app worker has about 128 MB of memory, so `await resp.arrayBuffer()` on a large attachment, or base64-encoding it for `files.put`, runs out of memory ("Worker exceeded memory limit"). Pipe the provider's `Response.body` into `files.putStream`, mint `files.url`, and return `{ file_key, download_url }`, never the bytes. In the other direction, `openFileRef` (below) hands you a `ReadableStream` to pipe into the provider's upload, through its chunked upload session for big files. The limits that apply:

- `putStream`: 200 MB per object, checked up front only against the declared `length`. Always pass `length`; when the source gives none, refuse or buffer under a small cap of your own (Microsoft 365 uses 25 MB).
- `files.put` (base64) and `files.get` (inline): 10 MB. Above that, use `putStream` and `url`.
- `openFileRef`: 20 s default, covering the body; raise `timeoutMs` for a large send.
- **Time is the real ceiling.** The whole tool call, download and `putStream` included, must finish inside one dispatch: 28 s for a read-named tool, 25 s for a write, 110 s for a schedule fire. A file that cannot move in that time belongs in a durable job (`jobs` in the manifest), whose steps get up to 270 s each.

Reference: sprigr-apps `apps/microsoft-365`, `outlookMailDownloadAttachment` in `src/handlers/mail-tools.ts` (Graph `/$value` streamed into `putStream` under the per-user prefix `outlook/attachments/`) and `src/lib/mail-attachments.ts` (`openFileRef` streams pumped into a Graph upload session).

**Per-user storage (`actor_scoped_storage_prefixes`).** The install namespace is one per COMPANY, so a copy of one user's data (a Drive read, a mail attachment, an edited document) is visible to every colleague who can name its key. Declare the prefixes where you keep such copies, e.g. `"actor_scoped_storage_prefixes": ["drive/reads/", "edited/", "created/"]`, and the platform stores every key under them per verified caller (`_apps/{installId}/~u/{ownerHash}/...`, the hash derived server-side from the signed actor the wrapper forwards on every `env.SPRIGR.files` call: the bound user, else the agent). Keep using app-relative keys and never add your own owner tag: user B asking for user A's key simply gets B's own object (`not_found`). Without an actor (schedule, webhook, event) a per-user key is refused (`actor_required`) except for maintenance: `files.list(prefix)` returns every user's copies with an opaque `owner_ref` for `files.delete(key, { owner_ref })`, and `files.list(prefix, { ownerless: true })` / `files.delete(key, { ownerless: true })` sweep copies written before the prefix was declared, which nothing can read any more. When a user disconnects, `files.purgeOwner()` (called on that user's own dispatch) deletes every per-user copy of theirs on the install that was uploaded before the call, across all declared prefixes, and returns `{ ok, purge_id }`; the platform does it within minutes, keeps anything the user writes afterwards, and refuses a call with no actor (`actor_required`). Feature-detect it: wrappers built before sprigr-team#13242 lack it. A `files.edit` of a per-user file must write under a declared prefix (declare `edited/`, or pass an `output_key` under one), else `output_not_owner_scoped`. Agents' `read_file` / `generate_url` open a per-user key only for its owner. Use `env.SPRIGR.files` for this, not the standalone HTTP helpers below, which carry no actor. Platform side: sprigr-team decision `0140-marketplace-app-files-under-declared-prefixes-are-stored-per-verified-caller`.

Re-host a provider's expiring asset, mirroring Motion's `persistVideo` (`apps/motion/src/handlers/motion-tool.ts`):

```ts
// Best-effort + guarded: a re-host hiccup must never fail the job, so fall
// back to the ephemeral URL on any miss.
async function persistVideo(env, renderId, sourceUrl) {
  const files = env.SPRIGR?.files;
  if (!files?.putStream || !files?.url) return sourceUrl; // bridge not injected yet
  try {
    const resp = await fetch(sourceUrl);                  // fetch while the source still exists
    if (!resp.ok || !resp.body) return sourceUrl;
    const key = `renders/${renderId}.mp4`;
    const len = Number(resp.headers.get('content-length'));
    await files.putStream(key, resp.body, {
      contentType: 'video/mp4',
      length: Number.isFinite(len) ? len : undefined,
      filename: `${renderId}.mp4`,
    });
    const minted = await files.url(key, { expiresIn: 365 * 24 * 60 * 60 });
    return minted?.url || sourceUrl;                       // durable URL the agent keeps
  } catch {
    return sourceUrl;                                      // never fail the job over a re-host
  }
}
```

Type the namespace from the SDK instead of re-declaring it: `import type { SprigrFilesApi } from './vendor/app-sdk'` and add `files?: SprigrFilesApi` to your `env.SPRIGR` interface. From **inline route handlers** (no injected `env.SPRIGR`), use the SDK's standalone `putAppFileStream` / `appFileUrl` helpers, which hit the same `/internal/wfp/file/*` endpoints with `SPRIGR_INSTALL_TOKEN` + `SPRIGR_PLATFORM_BASE`.

**Accepting a file from an agent (`readFileRef`, app-sdk 0.21.0).** The platform resolves no file argument for an app: a tool that takes a file declares a `file_key` and/or `file_url` string input (nested inside a dispatcher's `input` works the same) and turns it into bytes itself. Use `resolveFileRef(ref, { installId: env.INSTALL_ID, companyId: env.COMPANY_ID })` to validate before any side effect (it makes no request), then `readFileRef(env, ref, { maxBytes })` to read. Accepted: a key in this install's store (app-relative, absolute `_apps/<installId>/...`, or its signed link), or an https link on `files.sprigr.com` / `staging-files.sprigr.com` (a company link must carry its `token` and `expires` and be in this company). Refused, with a message telling the agent what to pass instead: a workspace key (`comp_.../`, `agt_.../`; the agent mints a link with the files tool's `generate_url` and passes it as `file_url`), another install's key, any other host. Reads are size-capped (on the declared length and on the bytes as they arrive), time-capped (20 s default, covering the body) and refuse redirects. To pass a large file on without buffering it, `openFileRef(env, ref, { maxBytes, timeoutMs })` returns the same read as a `ReadableStream` that errors with a `FileRefError` if the cap or time runs out. Put `FILE_REF_SOURCES_HELP` in the tool's input description so the agent knows what to pass; the refusals for a missing argument or a foreign host repeat it.

**Document engine (`env.SPRIGR.files.edit` / `.create`).** The platform runs the same sandboxed engines the agent document tools use (python-docx / openpyxl for Office, PyMuPDF for PDF), against files in YOUR install's namespace. `edit({ file_key, format: 'docx'|'xlsx'|'pdf'|'xer'|'pmxml'|'mspdi', operations, output_filename?, output_key?, allow_lossy?, skip_validation?, job_token? })` applies a surgical operations list to a stored file and returns `{ ok, out_file_key, operations_applied, failed_operations? }`; `create({ format: 'docx'|'xlsx', spec, properties?, output_filename?, output_key?, job_token? })` builds a NEW docx/xlsx from a content spec and returns `{ ok, out_file_key }` (create is Office-only: a new PDF is a rendering concern, so build a docx and convert). PDF edit ops: `{type:'list_fields'}` (read-only probe, field data comes back in `operations_applied`), `{type:'fill_form', fields, flatten?}`, `{type:'replace_text', find, replace, page?}` (a `replacements: 0` entry lands in `failed_operations`). Typical provider round-trip: download the provider file, `putStream` it, `edit(...)`, then write `out_file_key`'s bytes back to the provider (see `apps/microsoft-365/src/handlers/onedrive-tools.ts`).

**Schedule formats (`xer` / `pmxml` / `mspdi`) are the exception to the cold-start warning below**: Primavera P6 and MS Project XML edits run a pure-TS engine in-worker (no sandbox), so they return inline. Operations use the platform schedule edit vocabulary (`xer_row_patch`, `xer_row_add`, `xer_row_delete`, bulk `xer_row_patch_where`/`xer_row_delete_where`; `pmxml_activity_leaf_set`, `pmxml_*_add`/`_delete`, bulk `pmxml_activity_leaf_set_where`; `mspdi_task_leaf_set`, `mspdi_*_add`/`_delete`, bulk `mspdi_task_leaf_set_where` — see the m365 `onedrive_edit_schedule` tool description for the full list). `operations_applied` entries are `{kind, matched?}` with `matched` counts on the bulk where-clause kinds. The platform refuses to write on referential-integrity violations (predecessor references a missing task, etc.) with a precise issue list; `skip_validation: true` overrides for deliberately incomplete mid-batch writes. XER output is always emitted byte-exact for P6 import (CRLF + ERMHDR header + `%E` terminator) — never hand-serialize XER around the engine. 30 MB cap per file.

**These calls are SLOW when the engine is cold** (a sandbox container boot can take 1-2 minutes), so a tool call driving them can die at the platform dispatch ceiling while the engine finishes server-side. Pass a **`job_token`** (deterministic per logical call: hash the inputs plus a content version like the provider file's cTag, `^[A-Za-z0-9_-]{8,128}$`) and the platform persists the terminal result under it; re-POSTing the SAME token replays the finished result instantly instead of re-running the engine, so an agent retry of the same tool call converges. Error results replay once, then are consumed so a fresh identical attempt re-runs. A re-POST while the first run is still in flight waits on it rather than double-running. `job(jobToken)` (feature-detect: absent on older platform wrappers) reads the record without consuming: `{ status: 'not_found'|'running'|'done'|'error', result? }`; expose it via a read-shaped (`get_`-prefixed) status tool so it gets the longer read dispatch budget. Only write back to your provider AFTER the bridge returns; that ordering is what makes replay safe (no double side effects). Tell your agents in the tool description that a timed-out call should be retried with identical arguments.

### Durable app logs: `env.SPRIGR.log` (no D1 audit table)

`env.SPRIGR.log(entry)` or `env.SPRIGR.log([entry, ...])` writes rows into the platform's `system_logs` Analytics Engine dataset: 90-day retention, scoped to the install's company, `source = 'install'`, category stored as `<app-slug>.<your category>`, metadata stamped with `app_slug` + `install_id` (platform keys win). Use it for every "we saw X" line a webhook, schedule tick, poll or tool call used to write into your own D1 as an audit row. **D1 bills every row written (plus one per index); AE does not.** One Shopify install wrote ~1.7M per-webhook audit + dedup rows a day before this surface existed (sprigr-apps#1519). Keep D1 for state you read back: cursors, dedup claims (shortest TTL that covers the provider's redelivery window, a sweep on every tick, primary key only), real records.

```ts
await env.SPRIGR.log({
  level: 'info',                          // 'debug' | 'info' | 'warn' | 'error'
  category: 'webhook.ok',                 // 1-64 chars of [A-Za-z0-9._:-]; the exact-match filter key
  summary: 'orders/create 6699 indexed',  // <= 256 chars
  metadata: { topic: 'orders/create', resource_id: '6699', ms: 41 }, // plain object, JSON <= 3840 chars
  // detail?: string (<= 4096; reserve for error text), agent_id?, trace_id? (<= 128)
});
```

Make `category` a stable outcome name (`webhook.ok`, `webhook.duplicate`, `sync.tick`) and put the varying parts in `metadata`; that is what you filter on when reading rows back (`GET /api/data/system-logs?source=install&metadata_key=app_slug&metadata_value=<slug>`, or exact `category=<slug>.webhook.ok`). Batch a busy handler into one call (up to 50 entries).

**Caps are rejections, not truncation.** An oversize or malformed entry THROWS synchronously, naming the field, its length and the cap, and nothing is sent; the platform applies the same caps and answers 400 (`summary_too_long`, `detail_too_long`, `metadata_too_large`, `too_many_entries`, `invalid_category`) with `max` and `length` in the body, all-or-nothing for a batch. Fix the entry (move the long part into `metadata`, split rows); never slice it yourself. **Fire-and-forget after validation.** The host member registers its fetch with `ctx.waitUntil`, so the row lands even when you do not await it, and the promise never rejects: `{ ok: true, written }` or `{ ok: false, error, status?, detail? }` (also a `console.warn`).

Inline route handlers do not get `env.SPRIGR`, so use the SDK there: `logToPlatform(env, entry, { waitUntil: ctx.waitUntil.bind(ctx) })` picks the injected member when present and otherwise POSTs `{ entries }` to `${SPRIGR_PLATFORM_BASE}/internal/wfp/log` with the `SPRIGR_INSTALL_TOKEN` bearer (never throws after validation). `timeoutMs` (default 5 s) bounds the wait on both paths: from app-sdk 0.69.2 a hung injected member resolves `{ ok: false, error: 'log_timeout' }` and the host still delivers the row through `ctx.waitUntil`; `withSprigrLogFallback(env, { waitUntil })` installs `env.SPRIGR.log` once for many call sites, composable with `withSprigrEmitFallback`. Declare the member on your env type as `log?: SprigrLogFn` (optional: wrapper builds older than sprigr-team#7214 do not carry it; the SDK helpers degrade to the HTTP path). `validateLogEntries` is exported on its own for tests and for hand-rolled transports.

### Feeding the Sprigr Home: the `home` block and `env.SPRIGR.home.invalidate`

An app puts its data on each person's Home through five platform-owned contracts (`sprigr/home_schedule`, `home_queue`, `home_metrics`, `home_subject_facts`, `home_identity`). It declares them in a manifest `home` block and answers them from one read-only, `internal: true` tool named `get_<slug>_home`.
- The platform calls that tool with `{ provider }`; the wrapper adds the request as `args._home` and the viewer as `args.actor`, on a genuine Home dispatch only.
- On a Home dispatch, `env.SPRIGR` is read-only: a write rejects with `home_read_only`.
- When a webhook or sync learns that the data behind a provider changed, call `env.SPRIGR.home.invalidate({ provider, owner? })`. It carries no records and never throws. From an inline route, post the same body to `/internal/wfp/home/invalidate` with the install token.

Build the tool with `homeTool` from `@sprigr/apps-home`, test it with `@sprigr/apps-home/testing` and `@sprigr/apps-home-conformance`, and read [`docs/home-contracts.md`](home-contracts.md) (the guide) and [`docs/interfaces/sprigr-home-v1.md`](interfaces/sprigr-home-v1.md) (the rules).

## 4b. Platform-routed AI (billed per tenant)

Your app (or an external service it provisions, like the intabot orchestrator on its own Linux box) can call OpenAI through the platform instead of carrying its own key. The platform injects its OpenAI key and bills the token usage to the install's company in `usage_daily` — the same ledger the quota enforcer and cost dashboard read.

Point any OpenAI-compatible client at the passthrough, using the install token as the api key:

```ts
const base = `${env.SPRIGR_PLATFORM_BASE}/internal/wfp/ai/openai/v1`;
const r = await fetch(`${base}/chat/completions`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${env.SPRIGR_INSTALL_TOKEN}`, // the api key
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ model: "gpt-4o-mini", messages: [...] }),
});
```

With the OpenAI SDK (or any tool that reads `OPENAI_BASE_URL` / `OPENAI_API_KEY`), set `base_url` to the prefix and `api_key` to `SPRIGR_INSTALL_TOKEN`.

- **Auth**: the same per-install HMAC token as `env.SPRIGR.emit()`. The platform re-checks `app_installations.status='active'` per call.
- **Billing**: real input/output/cached token counts land under `agent_id = app:{slug}:{company_id}`. Each model prices from the platform model table.
- **Models**: only a model on the platform's list is sent; any other is refused with 403 `model_not_listed`. `GET /internal/wfp/ai/models` returns the list. Declare the ones your app uses in the manifest, `"ai": { "models": ["gpt-4o-mini"] }`, and the platform refuses it any other with 403 `model_not_declared` (see [`ai`](reference/manifest.md#ai)). Without the block, an app may call any listed model.
- **Limits**: non-streaming only (`stream: true` returns 400 — usage can't be metered mid-stream). Endpoints with no `usage` object (e.g. image generation) still count as one API call but bill 0 tokens.
- **The platform key never leaves Cloudflare**; your install token is stripped before the request is forwarded to OpenAI.

Use this instead of a BYO key whenever you want the customer's AI spend on their Sprigr bill rather than your own provider account.

## 5. The build / publish pipeline

### Publish
```bash
pnpm lock:app apps/<slug>                         # per-app pnpm-lock.yaml; commit it
sprigr app publish --dir apps/<slug> --wait-fanout
```

What happens server-side:
1. The CLI POSTs `{ manifest, files: {path: content, ...} }` to `<endpoint>/api/v1/data/marketplace/apps/publish`, where `<endpoint>` is the one in your CLI credentials.
2. The platform validates the manifest and refuses an app that has dependencies but no lockfile in its directory (`lockfile_required`).
3. It stores the source map in object storage, records an immutable version row and makes it the app's current version.
4. **It then rolls the version out**: every install that tracks the latest version (the default for a new install) is upgraded and rebuilt. `--wait-fanout` waits for those builds; `sprigr app rollout <slug> <version>` reports progress later. Installs pinned to an older version stay put, and installs never move to a lower version automatically.

### Install
- A user clicks Install in the portal → `POST /api/data/apps/:slug/install` → provisioning's `handleAppInstall` creates an `app_installations` row → `provisionMarketplaceInstall` creates a `websites` row (slug shape: `<appSlug>-<lastEightOfInstallId>`, e.g. `procore-5oema5wd`) → grants the installer access in `website_users` → enqueues a build job to `BUILD_JOBS_QUEUE`.
- The build-runner installs strictly from your lockfile (`pnpm install --frozen-lockfile`), runs the framework build (OpenNext for Next.js, at a version the platform picks from your `next` version, not your `@opennextjs/cloudflare` pin; see build-guide ground rule 4) and uploads the bundle to WFP as one script per deployment. A version is compiled once; every other install of that version reuses the compiled output with its own bindings.
- Build-runner's `site-resources.ts` allocates the per-install D1 + KV if missing, then attaches all the bindings above.
- After upload, `applyMigrationsForBuild` runs the manifest's `migrations[]` against the per-install D1.

### Upgrade
- Tracking installs upgrade automatically on publish (above). A pinned install moves with `sprigr app upgrade <slug>`, `POST /api/v1/data/apps/:slug/install/upgrade`, or the portal's Upgrade banner.
- The upgrade moves the install's pinned version forward, then re-enqueues the build with the same `websiteId`. Until the new deployment is live, calls to a tool that is new in that version answer `upgrade_pending`. The new WFP script replaces the old one; the install URL stays the same; per-install D1 + secrets are preserved.

### Direct curl (for shakedown / scripting)
```bash
API_KEY=sk_mcp_...                                          # from ~/.config/sprigr/credentials.json
COMPANY_ID=comp_xxxxxxxxxxxxxxxxxxxx

# Trigger upgrade
curl -X POST "https://staging-api-team.sprigr.com/api/v1/data/apps/procore/install/upgrade?companyId=$COMPANY_ID" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json"

# Poll build status
curl "https://staging-api-team.sprigr.com/api/v1/data/apps/installations/$INSTALL_ID?companyId=$COMPANY_ID" \
  -H "Authorization: Bearer $API_KEY" \
  | jq '.installation.build_status'
```

## 6. OAuth — the publisher-shared bouncer pattern

Procore (and most third-party OAuth providers) require a **single registered redirect_uri per dev-app registration**. But every install is a different URL (`procore-5oema5wd.staging-apps.sprigr.com`, `procore-abc12345.staging-apps.sprigr.com`, ...) — you can't register them all.

The Sprigr solution: a **publisher-shared bouncer worker** at one stable URL that decodes OAuth state, looks up the install, and dispatches the callback back to the right per-install WFP script via the `DISPATCHER` namespace.

```
                      register ONCE in the Procore dev app:
                      https://staging-oauth-bouncer.sprigr.com/procore/oauth/callback

  install URL                         Procore                     bouncer (sprigr-team)
  ───────────                         ───────                     ─────────────────────
  /oauth/start  ─builds authorize URL─►
                ◄──user consents───
                                       ─redirect_uri=bouncer─►
                                                                    decodeState(state)
                                                                    → state.installId
                                                                    dispatchToInstall(installId, {
                                                                      path: '/__sprigr/tool/procore_oauth_callback',
                                                                      body: { code, redirectUri, ... }
                                                                    })
                                                                    ──────────────────►
                                                                                         install runs
                                                                                         procore_oauth_callback
                                                                                         (exchanges code,
                                                                                          stores tokens in DB)
                                                                                         ◄──────────────────
                                                                    successPage()
                                                                  ◄──redirect to /─
```

Implementation rules:
- `/oauth/start` puts the `installId` in the state (from `env.INSTALL_ID`, bound by #851), encodes with `encodeState()`, and uses the bouncer URL as `redirect_uri`. The bouncer URL is environment-aware:
  ```ts
  const isStaging = req.url.includes('staging-apps.sprigr.com');
  const defaultBouncer = isStaging
    ? 'https://staging-oauth-bouncer.sprigr.com/procore/oauth/callback'
    : 'https://oauth-bouncer.sprigr.com/procore/oauth/callback';
  const redirectUri = process.env.PROCORE_REDIRECT_URI ?? defaultBouncer;
  ```
- The bouncer dispatches to `/__sprigr/tool/<app-slug-snake-case>_oauth_callback`. Your manifest **must** declare that tool (`procore_oauth_callback` in our case) and point its `handler` at a module that exchanges the code with Procore. The full dispatch body is `{ code, state, redirectUri, environment, installId }` — `state` is the raw encoded state from `/oauth/start`, so the handler can decode it and verify the `csrf` against the `oauth_csrf` value it stashed in D1. The bouncer always sends it, so refuse a call with no `state` before any exchange (never skip the check when it is absent; sprigr-apps#2442), and declare the tool `"internal": true` so agents never see it. Report a missing state or a mismatch as `{ ok: false, error: 'expired_or_unknown_csrf' }` and the bouncer surfaces it as a real error page instead of a false success.
- When exchanging the code, use the **bouncer's** `redirectUri` (passed in the args), not the install's own URL. Procore validates the `redirect_uri` matches what was sent at `/oauth/start`.

Common failure modes:
- **"redirect uri is malformed or doesn't match"** → either you're hitting a stale OAuth state from before you fixed the redirect URI, OR the Procore dev app hasn't been registered with the staging bouncer URL. Solution: refresh, then check the URL in the address bar — `redirect_uri=staging-oauth-bouncer.sprigr.com/...` is correct.
- **`state.installId='unknown'`** → the install was built before #851 and `env.INSTALL_ID` is unbound. Solution: bump app version, trigger `/install/upgrade`.
- **CSRF mismatch on callback** → state's `csrf` isn't matching the install D1's `oauth_csrf` setting. Usually happens when you start two OAuth flows in parallel (each clobbers the other). Fix: just retry from scratch.

### Computed figures

A tool answer that sums, counts or averages over rows carries `complete` and `rows_counted` (plus `cap` and `error` when they apply), and a read cut short returns a `resume` token, never a bare total. See `marketplace-app-development.md`, "6d. Computed figures say what they covered".

## 7. Local dev

The **final shakedown still happens on the platform** — the full marketplace runtime (WFP dispatch, build-runner container, `env.SPRIGR` platform callbacks) only exists on Cloudflare infra, and `pnpm dev` in `apps/<slug>/` runs Next.js locally with no `env.DB` or platform bindings. But since CLI 0.2.0, handlers and the OAuth callback run locally first:

### `sprigr app dev` — exercise handlers + OAuth callback before first publish

`sprigr app dev --dir apps/<slug>` (Node >= 22.5) runs a local harness emulating the two platform pieces your backend touches:

- **Tool dispatch**: `POST http://localhost:8666/__sprigr/tool/<name>` with a JSON body invokes your handler with the platform's `{ ok: true, result }` envelope. Handlers get a real env: `DB` (per-install D1 backed by a local SQLite file under `.sprigr/dev/`, manifest migrations applied with the platform's ledger semantics), `INSTALL_ID`/`COMPANY_ID`/`APP_SLUG`, and your `secrets[]` values from `--secrets-file` → `.sprigr/dev/secrets.json` → the environment. `env.SPRIGR` throws with a pointer to the platform.
- **Bouncer emulation (§6)**: `GET http://localhost:8666/<slug>/oauth/callback?code&state` decodes the state and dispatches `{ code, state, redirectUri, environment, installId }` to your `<slug>_oauth_callback` tool, with the real bouncer's success/failure rendering (including the inner `ok:false` check). Register the localhost callback URL on your provider's **dev** OAuth app and set `<PREFIX>_REDIRECT_URI` to it; the whole consent → csrf-verify → token-exchange → D1-persist loop then runs on your machine. `GET /dev/state?csrf=...` mints a wire-correct state blob.
- **Local D1 seeding**: `POST /dev/sql` with `{ "sql": "...", "params": [...] }` runs a statement against the local per-install D1 — the harness doesn't serve your Next.js routes, so seed the `oauth_csrf` row your `/oauth/start` would write this way before driving the callback's success path (full recipe: build-guide step 6). Dev-only; no platform equivalent.

Handlers are re-bundled per request, so edits apply without a restart. The scaffolder gitignores `.sprigr/` and pins `esbuild` as a devDependency (the harness bundles handlers with it); apps scaffolded earlier need both added by hand.

### Platform workflow
1. Edit + typecheck locally (`pnpm typecheck`); exercise handlers + OAuth with `sprigr app dev`.
2. `sprigr app publish --dir apps/<slug>` (or via the platform MCP `publish_version`).
3. `sprigr app bouncer-status <slug>` — self-serve check that the slug is live on the shared bouncer (registered + enabled + `<slug>_oauth_callback` declared) and prints the exact callback URL to register with the provider. Exit code gates CI.
4. `POST /install/upgrade` to bump existing installs.
5. Verify on `https://<slug>-<id>.staging-apps.sprigr.com/`.

## 8. CLI / API auth

The `sprigr` binary ships as [`@sprigr/cli` on npm](https://www.npmjs.com/package/@sprigr/cli). Node >= 20 (>= 22.5 for `sprigr app dev`).

```bash
npm install -g @sprigr/cli    # or one-off: npx @sprigr/cli <command>
sprigr login                  # browser flow
sprigr --help                 # full command list
```

`sprigr app dev` and `sprigr app bouncer-status` need CLI >= 0.2.0 (`npm install -g @sprigr/cli@latest` to upgrade). Command map: `login` / `logout` / `whoami` (auth), `app validate|dev|publish|bouncer-status|upgrade|install|share|set-publisher-secrets|delete` (marketplace apps), `deploy` / `pull` / `builds list|get` (tenant sites). CLI credentials live at `~/.config/sprigr/credentials.json`:
```json
{
  "apiKey": "sk_mcp_...",
  "keyPrefix": "sk_mcp_xxxx",
  "keyId": "mkey_...",
  "companyId": "comp_...",
  "userId": "user_...",
  "endpoint": "https://staging-api-team.sprigr.com",
  "loggedInAt": "2026-05-11T23:07:13Z"
}
```

API endpoints:
- All publisher / install API: `${endpoint}/api/v1/data/...` (gateway strips `/api/v1` and forwards to provisioning)
- Auth: `Authorization: Bearer <apiKey>` + optional `x-company-id` (defaults to credentials.companyId)

## 9. Surface checklist for a new app

Minimum viable marketplace app:
- [ ] `apps/<slug>/sprigr-app.json` — manifest with `kind: integration`, `runtime.tier: ssr`, `runtime.framework: next`
- [ ] `apps/<slug>/package.json` — npm-installable, NO `workspace:*` deps
- [ ] `apps/<slug>/migrations/0001_init.sql` — per-install schema
- [ ] `apps/<slug>/docs/*.json` + `docs[]` in the manifest — AI-facing docs so agents discover your tools by search (see §2b)
- [ ] `apps/<slug>/src/lib/env.ts` — `declare global { interface CloudflareEnv extends YourEnv {} }`
- [ ] `apps/<slug>/src/lib/vendor/app-sdk/` — vendored copy of `packages/app-sdk/src/*`
- [ ] `apps/<slug>/src/app/page.tsx` — settings UI (data-bound via `getCloudflareContext({ async: true })`)
- [ ] `apps/<slug>/src/app/oauth/start/route.ts` — if you have OAuth (env-aware bouncer URL!)
- [ ] `apps/<slug>/src/handlers/oauth-callback.ts` — dispatched by the bouncer (file name is free; only the manifest `tools[].name` — `<slug>_oauth_callback` — matters)
- [ ] `apps/<slug>/src/handlers/<tool>.ts` — one per `tools[]` entry
- [ ] `apps/<slug>/src/app/api/internal/_auth.ts` — bearer for internal trigger routes; only needed if you expose `api/internal/*` routes (apps whose schedules only use `schedules[]` tool dispatch don't need it)
- [ ] Try-catch in your settings `page.tsx` `loadState()` — the per-install DB might not have migrations applied yet on a cold install

Test plan:
1. `sprigr app validate --dir apps/<slug>` — manifest schema gate.
2. `sprigr app publish --dir apps/<slug>` — first publish creates `marketplace_apps` row.
3. Install via the portal Marketplace tab. Confirm the install URL renders the diagnostic UI.
4. Confirm `/api/ping` returns 200 (proves WFP + Next.js runtime are healthy).
5. If OAuth: click Connect, follow the redirect, log into the third-party sandbox, confirm `state.installId` decodes to your install id (not `unknown`).
6. Confirm tokens land in your per-install D1's `<slug>_secrets` table.
7. Trigger sync handler via `POST /api/internal/full-sync` with the `INTERNAL_TRIGGER_SECRET` bearer. Confirm rows show up in the audit table.

## 10. References

| What | Where |
|---|---|
| Provisioning marketplace routes | `sprigr-team/workers/provisioning/src/marketplace-routes.ts` |
| Install version-upgrade endpoint | `POST /api/data/apps/:slug/install/upgrade` (added in #838) |
| Build-runner site-resources (binding stamping) | `sprigr-team/workers/build-runner/src/site-resources.ts` |
| Build-runner adapters | `sprigr-team/containers/build-runner/entrypoint/adapters/{next-opennext,astro,remix,static}.ts` |
| Sprigr-path wrapper template | `sprigr-team/containers/build-runner/entrypoint/adapters/sprigr-wrapper.ts` |
| OAuth bouncer | `sprigr-team/workers/marketplace-oauth-bouncer/` |
| dispatchToInstall helper | `sprigr-team/packages/shared/src/utils/dispatch.ts` |
| CLI | `sprigr-team/apps/cli/src/commands/app.ts` |
| Portal install settings page | `sprigr-team/apps/portal/src/app/dashboard/apps/installed/[installId]/page.tsx` |
