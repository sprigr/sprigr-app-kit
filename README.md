# sprigr-app-kit

Everything you need to build, test, and publish a **Sprigr marketplace app**, including a complete OAuth connection to an external system.

Sprigr marketplace apps are Next.js apps that run isolated per install on the Sprigr platform, expose tools that Sprigr agents call, keep per-install state in their own D1 database, and connect to third-party systems via OAuth through Sprigr's shared bouncer.

## What's in the box

| Path | What it is |
|---|---|
| [docs/getting-started.md](docs/getting-started.md) | **New to Sprigr? Start here.** Zero-to-published setup: machine prereqs, account signup, CLI login, scaffold, provider OAuth registration, local testing, first publish. |
| [docs/build-guide.md](docs/build-guide.md) | Step-by-step app walkthrough: scaffold, manifest, OAuth, tools, publish. Written so an AI agent can follow it end to end. |
| [docs/marketplace-app-development.md](docs/marketplace-app-development.md) | End-to-end conceptual guide to the platform surface: manifest, runtime bindings, publish pipeline, OAuth bouncer, durable jobs + scoped store, vendoring vs npm. |
| [docs/platform-reference.md](docs/platform-reference.md) | Deep reference: manifest schema, runtime bindings (`env.SPRIGR.*`), publish pipeline, bouncer contract. |
| [docs/reference/manifest.md](docs/reference/manifest.md) | Every `sprigr-app.json` field: type, limits, the error it fails with, and a complete annotated example. |
| [docs/publishing-an-app.md](docs/publishing-an-app.md) | Login, lockfile, validate, publish, the rollout to installs, secrets, sharing and listing, pins and rollback, build failures, uninstall. |
| [docs/reference/scopes-and-trust.md](docs/reference/scopes-and-trust.md) | What each scope unlocks, granting at install and on upgrade, and the four trust tiers. |
| [docs/capability-cookbook.md](docs/capability-cookbook.md) | **The coverage index.** One row per capability family: manifest field → sample file → local-vs-staging → best production exemplar. When you need feature X, start here. |
| [docs/canvas-builders-guide.md](docs/canvas-builders-guide.md) | **Building a tool that draws a company, not an app?** Step-by-step: read a company over MCP, keep it live over the company events socket, chat with agents, answer decision cards, start workflows, and push events both ways. Helpers ship as `@sprigr/canvas-kit`. Cold-built by an engineer with no Sprigr context. |
| [docs/website-hosting.md](docs/website-hosting.md) | **Not building an app?** Host a website (static or Next.js) on Sprigr entirely from the CLI: create, deploy, env vars, custom domains, rollback. |
| [examples/harvest](examples/harvest) | A complete reference app: OAuth against Harvest (time tracking), token refresh, agent tools, AI-facing docs, tests. |
| [examples/showcase](examples/showcase) + [examples/showcase-consumer](examples/showcase-consumer) | Synthetic reference apps: `showcase` declares most manifest fields and exercises many `env.SPRIGR.*` calls; `showcase-consumer` shows the cross-app consumer side. Indexed by the [capability cookbook](docs/capability-cookbook.md). |
| [docs/interfaces/fulfilment-hub-v1.md](docs/interfaces/fulfilment-hub-v1.md) | The fulfilment hub's two interfaces (`order_source`, `fulfilment_provider`) as one contract: canonical records, every op, every event, and the rules that make one adapter swappable for another. |
| [examples/mock-warehouse](examples/mock-warehouse) + [examples/mock-order-source](examples/mock-order-source) | The two sides of that contract, implemented end to end and deterministic enough to be the hub's shakedown fixtures. The worked reference for a real warehouse or selling-system adapter. |
| [packages/](packages) | The shared packages. All of them publish to npm as `@sprigr/apps-*`; exact-pin them. `app-sdk` (state codec, crypto, retrying fetch, platform types), `oauth-utils` (code exchange, race-safe refresh), `pending-oauth` (single-use OAuth handshake state + completion markers, so a replayed callback says "already connected"), `actor-connections` (per-person OAuth connections from one provider config: connect, callback with the agent-bind gate, sealed per-actor tokens and refresh, status, disconnect, actor retirement, admin connection), `actor-token-refresh` (per-user token freshness: refresh buffer, single-flight latch, optional cross-invocation lease for rotating refresh tokens), `redact` (strip credentials from strings before an audit row or `last_error` stores them), `d1-kv` (token/settings stores), `sync-cursor` (resumable provider walks, plus row backfills inside an install's D1 as a durable job: dry run, apply, verify), `dedup-latch`, `fetch-budget` (per-attempt cap + shared call deadline under the platform's 110s dispatch wall), `datasets` (writes `env.SPRIGR.datasets.append`: objectID to row_key rows, 5xx retry, 1,000-row batches, plus a manifest row check for tests), `undo-journal` (before-image store for the platform undo layer), `acl-identity-link` (tells the platform which provider account a connection belongs to, so owners see their own doc-ACL files), `webhook-registry`, `file-indexing` (the shared loop that mirrors a cloud drive into the platform's ACL-enforced file index), `fleet-conventions` (Sprigr dev-fleet GitHub comment conventions: tech-lead verdict parsing and the odd/even issue shard rule, shared with sprigr-team), `faceted-search` (catalog search UI, [guide](docs/faceted-search.md)), `dashboard-kit` (admin dashboard design system), `timezone-picker` (IANA data + SSR `<TimezoneSelect>`), `fulfilment-conformance` (drives every op of a [fulfilment-hub](docs/interfaces/fulfilment-hub-v1.md) adapter against the contract, plus a manifest check and a vitest binding), `test-clock` (a fake clock for vitest that stands still while real work runs, for tests of deadlines and timeouts). |
| [tools/](tools) | `create-app.mjs` (scaffolder, with `--template fulfilment-provider` / `order-source` for a complete hub adapter), `sync-vendor.mjs` (vendoring + drift check), `bump-version.mjs`, `check-migrations-immutable.mjs`, `check-capability-coverage.mjs`, `changelog.mjs` (what each version of a package changed: `pnpm changelog packages/app-sdk --since 0.56.0`). |

## Quick start

```bash
pnpm install
pnpm create:app my-crm          # scaffold apps/my-crm with OAuth plumbing
# or, for a fulfilment-hub adapter that is green on `pnpm test` from the start:
#   pnpm create:app acme-3pl --template fulfilment-provider
#   pnpm create:app acme-shop --template order-source
pnpm install                    # register the new workspace package
# fill the printed TODOs (provider endpoints, manifest description, tools)
pnpm -F my-crm typecheck && pnpm -F my-crm test && pnpm -F my-crm build
pnpm verify:local               # vendor drift + migration immutability guards
pnpm lock:app apps/my-crm       # per-app pnpm-lock.yaml; publish refuses an app without one
sprigr app validate --dir apps/my-crm   # after `sprigr login`; offline it is only a partial check
sprigr app publish  --dir apps/my-crm
```

Then follow [docs/build-guide.md](docs/build-guide.md) from step 3 (provider facts) onward.

## Prerequisites

Full setup walkthrough: [docs/getting-started.md](docs/getting-started.md). In short:

- Node 20+ (>= 22.5 for `sprigr app dev`), pnpm.
- A Sprigr publisher account — sign up at https://team.sprigr.com/signup (onboarding creates your workspace) — and the CLI: `npm install -g @sprigr/cli`, then `sprigr login`.
- For OAuth apps: a developer-app registration with your provider, with the Sprigr bouncer redirect URI registered (`https://oauth-bouncer.sprigr.com/<slug>/oauth/callback`) plus `http://localhost:8666/<slug>/oauth/callback` on a dev OAuth app for local testing.

## The two rules that save you days

1. **Never edit a published migration file.** The platform ledgers each migration's hash per install; a one-byte change silently blocks every install from upgrading. New schema = new numbered migration file.
2. **Never `workspace:*`-import shared code into an app.** The platform builds each app on its own, installing from the `pnpm-lock.yaml` in the app dir (`pnpm lock:app`) with no monorepo context. Depend on the published `@sprigr/apps-*` packages at exact versions (the scaffolder does this). Every package in `packages/` is published, so the `sprigrVendor` source mirror is only a fallback for a package that cannot be.

Both are enforced by `pnpm verify:local`.
