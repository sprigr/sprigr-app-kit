#!/usr/bin/env node
/**
 * create-app - scaffold a new marketplace app under `apps/<slug>/`.
 *
 * Every app in this repo shares the same skeleton (package.json,
 * tsconfig, next/open-next/wrangler/vitest configs, env typing, D1
 * settings/secrets tables, OAuth plumbing through the publisher-shared
 * bouncer). Before this script, new apps were hand-copied from an
 * existing one, which drags along stale business logic and misses the
 * newest conventions. This generates the skeleton from templates that
 * match the current repo shape.
 *
 * Usage:
 *   pnpm create:app <slug> [--kind integration|tool|agent]
 *                          [--name "Display Name"] [--no-oauth]
 *                          [--template default|fulfilment-provider|order-source]
 *                          [--out-dir <dir>]
 *
 *   <slug>      kebab-case app directory + manifest slug (e.g. my-crm)
 *   --kind      manifest `kind` (default: integration)
 *   --name      display name (default: Title Case of the slug)
 *   --no-oauth  skip the OAuth files, manifest secrets, and oauth-utils
 *               vendor dependency (for apps with no third-party login).
 *               With OAuth on (the default) the connection is install-wide,
 *               so the generated /oauth/start route and the settings page's
 *               Connect/Reconnect controls are owner or admin only
 *               (src/lib/viewer.ts, sprigr-apps#2357).
 *   --template  which skeleton to generate. `default` is the single-
 *               integration starter this script has always produced.
 *               `fulfilment-provider` and `order-source` generate a complete
 *               fulfilment-hub v1 adapter: every op claimed with a `provides`
 *               tag, handlers that already keep the contract, the events the
 *               hub subscribes to, and a conformance test that is green from
 *               the first `pnpm test`. See docs/interfaces/fulfilment-hub-v1.md.
 *   --out-dir   where to write the app (default: apps/<slug>). Used by the
 *               scaffolder's own tests to generate into a temp directory.
 *
 * After generating, the script prints the manual follow-up checklist
 * (manifest description/scopes, OAuth app registration, etc.). Shared
 * kit code arrives as exact-pinned @sprigr/apps-* npm deps; run
 * `pnpm install` after scaffolding to resolve them.
 *
 * Like sync-vendor.mjs this is dependency-free (Node stdlib only).
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, dirname, isAbsolute, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  ADAPTER_TEMPLATES,
  adapterFiles,
  adapterManifest,
  adapterNextSteps,
} from "./templates/fulfilment-adapter.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const APPS_DIR = join(ROOT, "apps");

// ---------------------------------------------------------------------------
// CLI parsing + validation
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
/** Values that follow a flag are not positional, whatever they look like. */
const VALUE_FLAGS = ["--kind", "--name", "--template", "--out-dir"];
const positional = args.filter(
  (a, i) => !a.startsWith("--") && !VALUE_FLAGS.includes(args[i - 1]),
);
const SLUG = positional[0];
const kindIdx = args.indexOf("--kind");
const nameIdx = args.indexOf("--name");
const templateIdx = args.indexOf("--template");
const outDirIdx = args.indexOf("--out-dir");
const TEMPLATE = templateIdx >= 0 ? args[templateIdx + 1] : "default";
const IS_ADAPTER = ADAPTER_TEMPLATES.includes(TEMPLATE);
// A fulfilment-hub adapter talks to its vendor and to the hub. Which auth the
// vendor needs is the author's call, so the template does not presume OAuth;
// add it from examples/harvest when the vendor wants it.
const NO_OAUTH = args.includes("--no-oauth") || IS_ADAPTER;
const KIND = kindIdx >= 0 ? args[kindIdx + 1] : IS_ADAPTER ? "tool" : "integration";

function usage(msg) {
  if (msg) console.error(`[create-app] ERROR: ${msg}\n`);
  console.error(
    'Usage: pnpm create:app <slug> [--kind integration|tool|agent] [--name "Display Name"] [--no-oauth]\n' +
      "                            [--template default|" + ADAPTER_TEMPLATES.join("|") + "] [--out-dir <dir>]",
  );
  process.exit(1);
}

if (!SLUG) usage("missing <slug>");
if (!["default", ...ADAPTER_TEMPLATES].includes(TEMPLATE)) {
  usage(`--template must be default|${ADAPTER_TEMPLATES.join("|")} (got "${TEMPLATE}")`);
}
if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(SLUG)) {
  usage(`slug "${SLUG}" must be kebab-case: lowercase letters, digits, single hyphens`);
}
if (!["integration", "tool", "agent"].includes(KIND)) {
  usage(`--kind must be integration|tool|agent (got "${KIND}")`);
}
const OUT_ROOT = outDirIdx >= 0 ? args[outDirIdx + 1] : APPS_DIR;
const APP_DIR = join(isAbsolute(OUT_ROOT) ? OUT_ROOT : join(process.cwd(), OUT_ROOT), SLUG);
/** How the app dir is spelled in the log, relative to the repo when it is inside it. */
const APP_LABEL = APP_DIR.startsWith(ROOT) ? relative(ROOT, APP_DIR) : APP_DIR;
if (existsSync(APP_DIR)) usage(`${APP_LABEL} already exists`);

const SLUG_U = SLUG.replace(/-/g, "_"); // table + tool name segment
const PASCAL = SLUG.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join("");
const ENV_PREFIX = SLUG_U.toUpperCase(); // manifest secret prefix
const NAME =
  nameIdx >= 0
    ? args[nameIdx + 1]
    : SLUG.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

// The kit packages a fresh app starts with, consumed as exact-pinned npm deps.
// Every package under packages/ is on npm, so the rest (dashboard-kit,
// timezone-picker, faceted-search, sync-cursor, dedup-latch, webhook-registry)
// are a plain `npm install` away when an app needs them. Vendoring via
// sprigrVendor + pnpm sync:vendor is only a fallback for a package that cannot
// be published.
const KIT_DEPS = NO_OAUTH ? ["app-sdk", "d1-kv"] : ["app-sdk", "oauth-utils", "d1-kv"];
// Pinned per package, because they do not move together. d1-kv 0.2.0 is the
// first version with the required `encryption` option this scaffolder emits;
// pinning 0.1.0 alongside that code would not compile.
// app-sdk 0.9.0 is the first version that exports `resolveViewerContext`,
// which the generated src/lib/viewer.ts gates the install-wide connection on
// (sprigr-apps#2357); 0.15.1 adds the putAppFileStream transient-R2 retry;
// 0.58.0 adds `isCrossOriginWrite`, which the same gate checks first.
// oauth-utils 0.3.0 adds the opt-in `timeoutMs` refresh bound and
// `allowNoRefreshToken`, and builds OAuthError messages without the raw
// provider body (0.2.0). packages/fulfilment-conformance's
// scaffold-connection-gate test typechecks a generated app against these exact
// pins by borrowing them from a workspace member that installed them, so
// examples/harvest pins the same versions; bump both together.
const KIT_DEP_VERSIONS = {
  "app-sdk": "0.61.0",
  "oauth-utils": "0.3.0",
  "d1-kv": "0.2.0",
};

const defaultManifest = {
  sprigr_app: { version: "1" },
  metadata: {
    name: NAME,
    slug: SLUG,
    version: "0.0.1",
    description: `TODO: one-sentence description of what ${NAME} does for an installing tenant.`,
    author: { name: "Sprigr Company", email: "platform@sprigr.com" },
    category: "TODO",
    tags: [],
  },
  kind: KIND,
  runtime: {
    entry: "src/app/page.tsx",
    tier: "ssr",
    framework: "next",
  },
  permissions: {
    scopes: ["tools:register"],
    // Declarative allowlist, not a runtime firewall — but the inbound-OAuth
    // SSRF guard and the agent code-mode sandbox read it. List every host the
    // app calls, INCLUDING the provider's OAuth login host.
    network_domains: NO_OAUTH
      ? []
      : ["TODO-api.example.com", "TODO-login.example.com"],
  },
  secrets: [
    // Minted per install by the platform, never seen by the publisher. This
    // is what lets the generated token store encrypt from its first write.
    {
      key: `${ENV_PREFIX}_TOKEN_KEK`,
      label: "Token encryption key",
      type: "secret",
      required: true,
      auto_generate: true,
      description: `AES-GCM key that wraps the credentials this install stores in ${SLUG_U}_secrets. The platform mints a fresh 32-byte random value per install; neither the publisher nor the brand ever sees it. It is minted once and never regenerated, because regenerating it would make every value already sealed under it unreadable.`,
    },
    ...(NO_OAUTH
      ? []
      : [
        {
          key: `${ENV_PREFIX}_CLIENT_ID`,
          label: `${NAME} OAuth client id`,
          type: "secret",
          required: true,
          publisher_provides: true,
          description: `Publisher-provided OAuth client id for the ${NAME} developer app.`,
        },
        {
          key: `${ENV_PREFIX}_CLIENT_SECRET`,
          label: `${NAME} OAuth client secret`,
          type: "secret",
          required: true,
          publisher_provides: true,
          description: `Publisher-provided OAuth client secret for the ${NAME} developer app.`,
        },
      ]),
  ],
  migrations: [
    {
      file: "migrations/0001_init.sql",
      version: 1,
      description: "Initial schema: settings + secrets key-value tables, plus the idempotent-write claims table.",
    },
  ],
  tools: [
    {
      name: `${SLUG_U}_tool`,
      description: `TODO: describe what the ${NAME} agent tool does. Agents pick tools by this description.`,
      handler: `src/handlers/${SLUG}-tool.ts`,
      // If this tool MUTATES, declare BOTH of the next two lines together, and
      // wire the matching dedup block in src/handlers/${SLUG}-tool.ts:
      //
      //   effects: "write",                   // force the write dispatch tier
      //   idempotency: { mode: "request" },   // get a content-stable write key
      //
      // `effects: "write"` forces the write tier (shorter budget, no blind
      // auto-retry after a timeout) for a mutating action whose NAME reads like
      // a read (`*_or_create_*`, `sync_*`, `reconcile_*`, `list_and_stage_batch`).
      // `idempotency: { mode: "request" }` makes the platform forward a
      // content-stable `args._write_key`, so the agent's verify-then-retry of a
      // timed-out write (and, from sprigr-team decision 0294 onward, the
      // platform's own retry) is deduped by makeIdempotentWrite against the
      // ${SLUG_U}_write_keys table instead of writing twice. Declare them as a
      // PAIR: a write tier with no idempotency loses the retry under 0294.
      // Omit both and the name heuristic decides, the behaviour every app has
      // today. See docs/marketplace-app-development.md section 2, "Declaring a
      // tool's side effects".
      input_schema: {
        type: "object",
        properties: {
          action: { type: "string", description: "TODO: replace with the real tool contract." },
        },
        required: ["action"],
      },
    },
    ...(NO_OAUTH
      ? []
      : [
          {
            name: `${SLUG_U}_oauth_callback`,
            description: `Dispatched by the publisher-shared OAuth bouncer after ${NAME} redirects with a code. Exchanges the code and persists tokens to per-install D1.`,
            handler: "src/handlers/oauth-callback.ts",
            // Only the bouncer calls this. `internal: true` keeps it off the
            // agent tool list (the bouncer still dispatches it), and `state`
            // is required because the bouncer always sends it: an agent that
            // could call this with no state could bind the install-wide
            // connection to another provider account (sprigr-apps#2442).
            internal: true,
            input_schema: {
              type: "object",
              properties: {
                code: { type: "string" },
                redirectUri: { type: "string" },
                state: {
                  type: "string",
                  description:
                    "Raw encoded state from /oauth/start; decode and verify csrf against the stored oauth_csrf. A call without it is refused.",
                },
                environment: { type: "string" },
                installId: { type: "string" },
              },
              required: ["code", "redirectUri", "state"],
            },
          },
        ]),
  ],
};

/** `default` keeps the historical starter; an adapter template replaces it wholesale. */
const manifest = IS_ADAPTER
  ? adapterManifest({ slug: SLUG, slugU: SLUG_U, name: NAME, template: TEMPLATE })
  : defaultManifest;

const packageJson = {
  name: SLUG,
  version: "0.0.1",
  private: true,
  scripts: {
    build: "next build",
    dev: "next dev",
    start: "next start",
    typecheck: "tsc --noEmit",
    test: "vitest run",
    "test:watch": "vitest",
  },
  dependencies: {
    ...Object.fromEntries(KIT_DEPS.map((p) => [`@sprigr/apps-${p}`, KIT_DEP_VERSIONS[p]])),
    "@opennextjs/cloudflare": "1.20.2",
    next: "15.5.28",
    react: "19.0.0",
    "react-dom": "19.0.0",
  },
  devDependencies: {
    "@cloudflare/workers-types": "^5.20260722.1",
    "@types/node": "^22.0.0",
    "@types/react": "^19.0.0",
    "@vitest/coverage-v8": "2.1.9",
    // `sprigr app dev` bundles handler modules with esbuild resolved from
    // the app's node_modules; without this pin the harness exits before
    // binding its port.
    esbuild: "^0.24.0",
    typescript: "^5.6.0",
    vitest: "^2.0.0",
    // The fulfilment-hub conformance harness: drives every op of the
    // interface against this app's handler map and manifest. Exact-pinned
    // like every other kit package. 0.5.0 is the first that drives two
    // simultaneous push_order deliveries (sprigr-app-kit#78), the case the
    // generated claim-first push_order exists for; on an older pin a
    // generated adapter could drift back to read-then-push and still pass.
    ...(IS_ADAPTER ? { "@sprigr/apps-fulfilment-conformance": "0.5.0" } : {}),
    // Declared explicitly so the marketplace build-runner's no-lockfile npm
    // install never has to auto-pick wrangler as OpenNext's peer: the
    // auto-pick is engine-filtered by the BUILDER's node version and has
    // resolved to wrangler 4.86.0 (workers-types peer ^4, conflicting with
    // the ^5 above) on older builders. Keep the wrangler major-pairing rule:
    // wrangler <=4.107.1 peers workers-types ^4; >=4.108.0 peers ^5.
    wrangler: "^4.110.0",
  },
};

const tsconfig = {
  compilerOptions: {
    target: "ES2022",
    lib: ["dom", "dom.iterable", "esnext"],
    module: "ESNext",
    moduleResolution: "Bundler",
    strict: true,
    noUncheckedIndexedAccess: true,
    skipLibCheck: true,
    esModuleInterop: true,
    resolveJsonModule: true,
    isolatedModules: true,
    incremental: true,
    allowJs: true,
    noEmit: true,
    jsx: "preserve",
    paths: { "@/*": ["./src/*"] },
    plugins: [{ name: "next" }],
  },
  include: ["next-env.d.ts", ".next/types/**/*.ts", "src/**/*.ts", "src/**/*.tsx"],
  exclude: ["node_modules", ".next", ".open-next"],
};

const nextConfigJs = `/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
};

module.exports = nextConfig;
`;

const openNextConfigTs = `const config = {
  default: {
    override: {
      wrapper: 'cloudflare-node',
      converter: 'edge',
      proxyExternalRequest: 'fetch',
      incrementalCache: 'dummy',
      tagCache: 'dummy',
      queue: 'dummy',
    },
  },
  edgeExternals: ['node:crypto'],
  middleware: {
    external: true,
    override: {
      wrapper: 'cloudflare-edge',
      converter: 'edge',
      proxyExternalRequest: 'fetch',
      incrementalCache: 'dummy',
      tagCache: 'dummy',
      queue: 'dummy',
    },
  },
};

export default config;
`;

const wranglerJsonc = `{
  "name": "${SLUG}",
  "main": ".open-next/worker.js",
  "compatibility_date": "2024-09-23",
  "compatibility_flags": ["nodejs_compat"]
}
`;

// sprigr-apps#3821: a repo whose apps sit at <repo>/apps/<slug> next to a
// shared vitest base (sprigr-apps' vitest.shared.ts: the repo-wide timeouts,
// enforced there by tools/check-vitest-shared.mjs) gets the merge form; a
// bare defineConfig there runs on vitest's 5 s default. Anywhere else (a
// standalone scaffold, this repo's own --out-dir tests) stays bare, so the
// config never imports a file that is not there.
const SHARED_VITEST = ["vitest.shared.ts", "vitest.shared.mts", "vitest.shared.js"].some((f) =>
  existsSync(join(APP_DIR, "..", "..", f)),
);

const vitestTestBlock = `  // tsconfig sets \`jsx: "preserve"\` for Next's compiler, which would leave
  // JSX untransformed here. A test that imports src/app/page.tsx (the
  // scaffolded connection-admin test does) needs the automatic runtime.
  esbuild: { jsx: 'automatic' },
  test: {
    include: ['__tests__/**/*.test.ts'],
    exclude: ['__tests__/__helpers__/**', '**/node_modules/**', '**/dist/**'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/vendor/**'],
    },
  },`;

const vitestHeader = `/**
 * Vitest config for the ${SLUG} marketplace app.
 *
 * Test files live under \`__tests__/\` (mirroring the source tree).
 * Coverage is opt-in via \`pnpm test -- --coverage\`; vendored packages
 * are excluded because they're tested upstream in \`packages/\`.
 */`;

const vitestConfigTs = SHARED_VITEST
  ? `${vitestHeader}
import { defineConfig, mergeConfig } from 'vitest/config';
import { baseConfig } from '../../vitest.shared';

export default mergeConfig(
  baseConfig,
  defineConfig({
${vitestTestBlock}
  }),
);
`
  : `${vitestHeader}
import { defineConfig } from 'vitest/config';

export default defineConfig({
${vitestTestBlock}
});
`;

const gitignore = `node_modules/
.next/
.open-next/
out/
*.log
.DS_Store
.env*
*.tsbuildinfo
# sprigr app dev harness state: local per-install SQLite + optional secrets file
.sprigr/
`;

const nextEnvDts = `/// <reference types="next" />
/// <reference types="next/image-types/global" />

// NOTE: This file should not be edited
// see https://nextjs.org/docs/app/api-reference/config/typescript for more information.
`;

const readme = `# ${NAME} (\`${SLUG}\`)

TODO: what this app does, which third-party service it talks to, and any
publisher-side setup (developer app registration, webhook subscriptions).

Scaffolded by \`pnpm create:app\`. See
[docs/build-guide.md](../../docs/build-guide.md) for the full
build/publish guide.
`;

const migration = `-- Per-install D1 schema for the ${NAME} marketplace app.
--
-- D1 is allocated one-per-install by the marketplace runtime and bound
-- as env.DB to handlers + Next.js route code.
--
-- NOTE: this file is IMMUTABLE once shipped (see the ground rules in
-- docs/build-guide.md). Schema changes go in new numbered migration files.

-- Key-value table backing the OAuth TokenStore / handler-written
-- secrets (refresh_token, access_token, expires_at, ...).
CREATE TABLE ${SLUG_U}_secrets (
  key             TEXT PRIMARY KEY,
  value           TEXT NOT NULL,
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Non-secret key-value settings: OAuth CSRF, feature toggles,
-- sync cursors, etc.
CREATE TABLE ${SLUG_U}_settings (
  key             TEXT PRIMARY KEY,
  value           TEXT NOT NULL,
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Idempotent-write claims for a tool that declares \`idempotency: { mode:
-- 'request' }\` (sprigr-team decision 0260). The platform forwards a
-- content-stable \`args._write_key\`; makeIdempotentWrite (see the write-tool
-- block in src/handlers/${SLUG}-tool.ts) claims it here so a timed-out write's
-- retry replays the first outcome instead of writing twice. Harmless if no
-- tool is a write yet: it just stays empty. Rows are swept, not indexed (D1
-- rows are a bill).
CREATE TABLE ${SLUG_U}_write_keys (
  id              TEXT PRIMARY KEY,
  state           TEXT NOT NULL,   -- running | done | interrupted | unknown
  result          TEXT,            -- JSON of the result once done
  claimed_at      TEXT NOT NULL,   -- ISO 8601
  expires_at      TEXT NOT NULL    -- ISO 8601
);
`;

const envTs = `/**
 * ${NAME} - per-install env binding contract.
 *
 * The marketplace runtime binds these onto the per-install WFP script:
 *   - DB          - per-install D1 (always)
 *   - INSTALL_ID / COMPANY_ID / APP_SLUG - runtime-injected identifiers
 *   - COMPANY_TIMEZONE - the company's IANA zone, when it has one (read it
 *     with getCompanyTimezone from @sprigr/apps-app-sdk)
 *   - SPRIGR_VIEWER_SECRET - verifies the signed viewer context
 *   - SPRIGR_INSTALL_TOKEN / SPRIGR_PLATFORM_BASE - platform API access${
   NO_OAUTH
     ? ""
     : `
 *   - ${ENV_PREFIX}_CLIENT_ID / ${ENV_PREFIX}_CLIENT_SECRET - publisher-
 *     provided manifest secrets, shared across installs (seeded via
 *     \`sprigr app set-publisher-secrets\`)`
 }
 */

import type { D1Like } from '@sprigr/apps-app-sdk';

export interface ${PASCAL}Env {
  DB: D1Like;
  /** \`auto_generate\` manifest secret: the AES-GCM key that wraps this
   *  install's credentials at rest. The platform mints it per install. */
  ${ENV_PREFIX}_TOKEN_KEK: string;${
    NO_OAUTH
      ? ""
      : `
  ${ENV_PREFIX}_CLIENT_ID: string;
  ${ENV_PREFIX}_CLIENT_SECRET: string;`
  }
  /** Optional - only present when the runtime injects it. */
  INSTALL_ID?: string;
  /** Optional - only present when the runtime injects it. */
  COMPANY_ID?: string;
  /** Optional - only present when the runtime injects it. */
  APP_SLUG?: string;
  /** The company's IANA zone (e.g. "Australia/Brisbane"). Absent when the
   *  company has none; read it with getCompanyTimezone(env), which also
   *  drops a value Intl does not accept. */
  COMPANY_TIMEZONE?: string;
  /** Per-install key the platform derives and binds so the app can verify
   *  the signed \`X-Sprigr-Viewer\` context (resolveViewerContext in
   *  @sprigr/apps-app-sdk). Absent where the platform has no signing key
   *  configured; the viewer then arrives on the platform-stamped headers. */
  SPRIGR_VIEWER_SECRET?: string;
  /** Anything else CloudflareEnv has - keeps the type assignable to
   *  the OpenNext-cloudflare CloudflareEnv constraint. */
  [key: string]: unknown;
}

/**
 * Augment the global CloudflareEnv interface (declared by
 * @opennextjs/cloudflare) so \`getCloudflareContext()\` returns an env
 * with our manifest-declared bindings typed.
 */
declare global {
  interface CloudflareEnv extends ${PASCAL}Env {}
}

export {};
${
  NO_OAUTH
    ? ""
    : `
export function requireClientId(env: ${PASCAL}Env): string {
  if (!env.${ENV_PREFIX}_CLIENT_ID) {
    throw new Error('${ENV_PREFIX}_CLIENT_ID not set. Seed publisher secrets before use.');
  }
  return env.${ENV_PREFIX}_CLIENT_ID;
}

export function requireClientSecret(env: ${PASCAL}Env): string {
  if (!env.${ENV_PREFIX}_CLIENT_SECRET) {
    throw new Error('${ENV_PREFIX}_CLIENT_SECRET not set. Seed publisher secrets before use.');
  }
  return env.${ENV_PREFIX}_CLIENT_SECRET;
}
`
}`;

const storeTs = `/**
 * ${NAME} - per-install D1 stores.
 *
 * Thin wrappers around the vendored d1-kv package, pinned to this
 * app's table names (created by migrations/0001_init.sql).
 */

import { makeSettingsStore, makeD1TokenStore } from '@sprigr/apps-d1-kv';
import type { D1Like } from '@sprigr/apps-app-sdk';
import type { ${PASCAL}Env } from './env';

export const settings = (db: D1Like) => makeSettingsStore({ db, table: '${SLUG_U}_settings' });

/**
 * Token store for oauth-utils.
 *
 * Encrypts at rest under this install's own key. \`${ENV_PREFIX}_TOKEN_KEK\` is
 * an \`auto_generate\` manifest secret, so the platform mints 32 random bytes
 * per install and neither the publisher nor the brand ever sees it. A missing
 * key throws rather than degrading to cleartext, which is the point: a silent
 * fallback would look exactly like a working store.
 *
 * A NEW app can go straight to \`encrypt\` because a fresh install receives the
 * secret at install time. An app that ALREADY has installs cannot: the key
 * only reaches those on their next upgrade, so it ships \`decrypt-only\` first
 * and flips to \`encrypt\` once every install holds one. See sprigr-apps#1450.
 */
export const tokens = (env: ${PASCAL}Env) =>
  makeD1TokenStore({
    db: env.DB,
    table: '${SLUG_U}_secrets',
    encryption: { mode: 'encrypt', kek: env.${ENV_PREFIX}_TOKEN_KEK },
  });

export async function getSetting(db: D1Like, key: string): Promise<string | null> {
  return settings(db).get(key);
}

export async function setSetting(db: D1Like, key: string, value: string): Promise<void> {
  return settings(db).set(key, value);
}

export async function deleteSetting(db: D1Like, key: string): Promise<void> {
  return settings(db).delete(key);
}
`;

const oauthTs = `/**
 * ${NAME} - OAuth flow primitives.
 *
 * OAuth runs through the publisher-shared bouncer
 * (oauth-bouncer.sprigr.com / staging-oauth-bouncer.sprigr.com): one
 * redirect URI per environment, registered once on the ${NAME}
 * developer app. The bouncer decodes \`state\`, finds this install via
 * the WFP DISPATCHER, and dispatches into the \`${SLUG_U}_oauth_callback\`
 * handler.
 */

import { exchangeAndPersist, type ProviderConfig, type AuthCodeResponse } from '@sprigr/apps-oauth-utils';
import type { ${PASCAL}Env } from './env';
import { tokens } from './store';

// TODO: replace with the real ${NAME} endpoints.
export const AUTHORIZE_URL = 'https://TODO.example.com/oauth/authorize';
export const TOKEN_URL = 'https://TODO.example.com/oauth/token';

export function providerConfig(clientId: string, clientSecret: string): ProviderConfig {
  return {
    provider: '${SLUG}',
    tokenUrl: TOKEN_URL,
    clientId,
    clientSecret,
  };
}

/** Build the authorize URL for the "Connect ${NAME}" button. */
export function buildAuthorizeUrl(args: { clientId: string; redirectUri: string; state: string }): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: args.clientId,
    redirect_uri: args.redirectUri,
    state: args.state,
    // TODO: add provider-required params (scope, audience, ...).
  });
  return \`\${AUTHORIZE_URL}?\${params}\`;
}

/** Exchange an authorization code for tokens and persist to D1. */
export async function completeOAuthCallback(args: {
  env: ${PASCAL}Env;
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
}): Promise<AuthCodeResponse> {
  const store = tokens(args.env);
  const config = providerConfig(args.clientId, args.clientSecret);
  return exchangeAndPersist(config, store, args.code, { redirectUri: args.redirectUri });
}
`;

const layoutTsx = `export const metadata = {
  title: '${NAME} - Sprigr',
  description: '${NAME} integration for Sprigr',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: 'system-ui, sans-serif', margin: 0, padding: '2rem', maxWidth: 760 }}>
        {children}
      </body>
    </html>
  );
}
`;

const pageTsx = NO_OAUTH
  ? `/**
 * ${NAME} - per-install settings UI (SSR).
 *
 * This is the manifest \`runtime.entry\`: what a tenant sees when they
 * open the app from the Sprigr portal. Replace with the real settings
 * surface (connection status, configuration, sync history, ...).
 */

export const dynamic = 'force-dynamic';

export default async function Page() {
  return (
    <main>
      <h1>${NAME}</h1>
      <p>TODO: replace with the real per-install settings UI.</p>
    </main>
  );
}
`
  : `/**
 * ${NAME} - per-install settings UI (SSR).
 *
 * This is the manifest \`runtime.entry\`: what a tenant sees when they
 * open the app from the Sprigr portal. Replace with the real settings
 * surface (connection status, configuration, sync history, ...).
 *
 * The ${NAME} connection is install-wide, so only a company owner or admin
 * sees the Connect and Reconnect controls; everyone else gets a read-only
 * note. The routes behind those controls check the role themselves (see
 * lib/viewer.ts); hiding them here only keeps a member from walking into a
 * 403. Put any control you add that changes the install-wide connection
 * (an account, site or workspace picker) behind \`canManage\` too.
 */

import { headers } from 'next/headers';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { canManageConnection, resolveViewer } from '../lib/viewer';

export const dynamic = 'force-dynamic';

/** Is the viewer a company owner or admin? Fails closed to false. */
async function viewerCanManage(): Promise<boolean> {
  try {
    const { env } = await getCloudflareContext({ async: true });
    const h = await headers();
    return canManageConnection(await resolveViewer(new Headers(Array.from(h.entries())), env));
  } catch {
    // headers() throws outside a request scope (for example at prerender).
    return false;
  }
}

export default async function Page() {
  const canManage = await viewerCanManage();
  return (
    <main>
      <h1>${NAME}</h1>
      <p>TODO: replace with the real per-install settings UI.</p>
      {canManage ? (
        <>
          <p>
            <a href="oauth/start">Connect ${NAME}</a>
          </p>
          <p>
            <a href="oauth/start?reconnect=1">Reconnect ${NAME}</a>
          </p>
        </>
      ) : (
        <p>{ADMIN_ONLY}</p>
      )}
    </main>
  );
}

const ADMIN_ONLY =
  ${JSON.stringify(`Only a company owner or admin can connect or reconnect ${NAME}, because every agent in the company uses this one connection.`)};
`;

const oauthStartRoute = `/**
 * GET /oauth/start
 *
 * Initiates the OAuth flow: mints a CSRF token (stashed in D1 so the
 * callback can verify), packs install_id + CSRF into \`state\`, and
 * redirects the user to ${NAME}'s authorize URL with the publisher-
 * shared bouncer as redirect_uri.
 *
 * Owner or admin only. The connection is install-wide: whoever completes
 * this flow decides which ${NAME} account every agent in the company acts
 * as, so a member gets a 403 before anything is read or written. See
 * lib/viewer.ts.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { buildAuthorizeUrl } from '../../../lib/oauth';
import { setSetting } from '../../../lib/store';
import { encodeState, randomHex } from '@sprigr/apps-app-sdk';
import { requireClientId } from '../../../lib/env';
import { requireConnectionAdmin } from '../../../lib/viewer';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest): Promise<NextResponse> {
  const { env } = await getCloudflareContext({ async: true });
  // First, before any D1 read or write: a refused member must not even
  // re-arm oauth_csrf.
  const gate = await requireConnectionAdmin(req, env);
  if (!gate.ok) return gate.response;
  const url = new URL(req.url);
  const returnTo = url.searchParams.get('return_to') ?? undefined;
  const installId = env.INSTALL_ID ?? 'unknown';

  // Refuse to restart a completed flow unless explicitly asked
  // (?reconnect=1): a drive-by GET must not clobber a pending csrf or
  // needlessly re-arm the flow once connected.
  const wantsReconnect = url.searchParams.get('reconnect') === '1';
  if (!wantsReconnect) {
    const connected = await env.DB
      .prepare("SELECT value FROM ${SLUG_U}_secrets WHERE key = 'access_token'")
      .bind()
      .first<{ value: string }>();
    if (connected?.value) {
      return NextResponse.redirect(new URL('/', req.url), 303);
    }
  }

  const csrf = randomHex(16);
  await setSetting(env.DB, 'oauth_csrf', csrf);

  // The bouncer is auto-detected from the request hostname so the same
  // bundle works on prod and staging. Override with ${ENV_PREFIX}_REDIRECT_URI
  // for single-install development setups.
  const isStaging = req.url.includes('staging-apps.sprigr.com') || req.url.includes('staging-team.sprigr.com');
  const defaultBouncer = isStaging
    ? 'https://staging-oauth-bouncer.sprigr.com/${SLUG}/oauth/callback'
    : 'https://oauth-bouncer.sprigr.com/${SLUG}/oauth/callback';
  const redirectUri = process.env.${ENV_PREFIX}_REDIRECT_URI ?? defaultBouncer;

  const state = encodeState({
    installId,
    csrf,
    returnTo,
    iat: Date.now(),
  });

  const authorizeUrl = buildAuthorizeUrl({
    clientId: requireClientId(env),
    redirectUri,
    state,
  });

  return NextResponse.redirect(authorizeUrl);
}
`;

const viewerTs = `/**
 * ${NAME} - who may change the install-wide connection.
 *
 * This app keeps ONE ${NAME} connection per install (one token set in
 * ${SLUG_U}_secrets) that every agent in the company uses. The install's
 * pages are served to every signed-in company member, so a route that
 * starts or restarts that connection (\`GET /oauth/start\`, first connect
 * and \`?reconnect=1\`), or re-pins other install-wide state (a selected
 * account, site or workspace), must check the viewer's company role itself.
 * Without the check any member could authorize the install with their own
 * ${NAME} account, and every agent would then act as that member
 * (sprigr-apps#2312, #2357). Call \`requireConnectionAdmin\` FIRST in every
 * such route you add.
 *
 * The viewer comes from the SDK's \`resolveViewerContext\`: the signed
 * \`X-Sprigr-Viewer\` token first, then the platform-stamped
 * \`x-sprigr-role\` header where the install has no \`SPRIGR_VIEWER_SECRET\`
 * binding (the platform only binds it where its signing key is configured).
 * website-serve overwrites those headers on every forward and the app has no
 * other ingress, so a browser cannot supply its own role. Never take a role
 * from a query param, form field or cookie.
 *
 * Fails CLOSED: no viewer, a signed-out viewer, or a viewer with no role is
 * refused. Only \`owner\` and \`admin\` pass; \`manager\` is a team-level role,
 * not a company admin.
 *
 * A write (any method but GET, HEAD or OPTIONS) that another page made the
 * browser send is refused before the role check. The session cookie is
 * shared across *.sprigr.com, so a tenant site or another app's install is
 * same-site with this one and its auto-submitted form arrives carrying the
 * admin's real session (sprigr-app-kit#293).
 *
 * A per-user connection (each member links their own ${NAME} account, keyed
 * by the viewer's \`platformUserId\`) is a different shape and does not take
 * this gate: there every signed-in member connects for themselves.
 */

import { NextResponse } from 'next/server';
import { resolveViewerContext, type ViewerContext } from '@sprigr/apps-app-sdk';
import { isCrossOriginWrite } from '@sprigr/apps-app-sdk';
import type { ${PASCAL}Env } from './env';

/** Roles allowed to connect, reconnect or re-pin the install-wide connection. */
export const CONNECTION_ADMIN_ROLES: ReadonlySet<string> = new Set(['owner', 'admin']);

/** The resolved viewer, or null when there is none (or it cannot be read). */
export async function resolveViewer(headers: Headers, env: ${PASCAL}Env): Promise<ViewerContext | null> {
  return resolveViewerContext(headers, env, { allowTransportFallback: true }).catch(() => null);
}

/** May this viewer change the install-wide connection? */
export function canManageConnection(viewer: ViewerContext | null): boolean {
  if (!viewer || !viewer.platformUserId || !viewer.role) return false;
  return CONNECTION_ADMIN_ROLES.has(viewer.role.toLowerCase());
}

export type ConnectionAdminGate =
  | { ok: true; viewer: ViewerContext; platformUserId: string }
  | { ok: false; response: NextResponse };

/**
 * Gate a route that changes the install-wide connection. Call it FIRST with
 * the route's request, before any D1 read or write, and return \`response\`
 * when \`ok\` is false: 403 for a cross-origin write, 401 when there is no
 * signed-in viewer, 403 when the viewer is not an owner or admin.
 */
export async function requireConnectionAdmin(req: Request, env: ${PASCAL}Env): Promise<ConnectionAdminGate> {
  if (isCrossOriginWrite(req)) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          ok: false,
          error: 'cross_origin_forbidden',
          hint: 'This change must come from this app\\'s own page. Open the install from the Sprigr portal and try again there.',
        },
        { status: 403 },
      ),
    };
  }
  const viewer = await resolveViewer(req.headers, env);
  if (!viewer || !viewer.platformUserId) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          ok: false,
          error: 'not_authenticated',
          hint: 'No verified viewer on this request. Open this install from the Sprigr portal while signed in.',
        },
        { status: 401 },
      ),
    };
  }
  if (!canManageConnection(viewer)) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          ok: false,
          error: 'admin_required',
          hint: ${JSON.stringify(`Only a company owner or admin can connect or reconnect ${NAME}, because every agent in the company uses this one connection.`)},
        },
        { status: 403 },
      ),
    };
  }
  return { ok: true, viewer, platformUserId: viewer.platformUserId };
}
`;

const oauthCallbackHandler = `/**
 * ${NAME} - OAuth callback handler.
 *
 * The publisher-shared OAuth bouncer receives ${NAME}'s redirect,
 * decodes \`state\` to find this install, and dispatches here with
 * { code, state, redirectUri, environment, installId }. Verifies the
 * csrf from \`state\`, then exchanges the code and persists tokens to
 * per-install D1.
 *
 * A call with no \`state\` is refused before anything is exchanged. The
 * bouncer always sends one, so a stateless call can only come from
 * something else, and waving it through would let that caller exchange a
 * code minted for its own ${NAME} account and rebind the install-wide
 * connection to it (sprigr-apps#2442). The manifest also declares this
 * tool \`internal: true\`, which keeps it off the agent tool list; keep
 * both, so dropping either one alone does not reopen the hole.
 */

import { completeOAuthCallback } from '../lib/oauth';
import { requireClientId, requireClientSecret } from '../lib/env';
import { getSetting, deleteSetting } from '../lib/store';
import { constantTimeEqual, decodeState } from '@sprigr/apps-app-sdk';
import type { ${PASCAL}Env } from '../lib/env';

interface CallbackArgs {
  code: string;
  redirectUri: string;
  /** Raw encoded state from /oauth/start. Required: the bouncer always sends it. */
  state: string;
}

type CallbackResult = { ok: true } | { ok: false; reason: string; error?: string };

export async function runOAuthCallback(env: ${PASCAL}Env, args: CallbackArgs): Promise<CallbackResult> {
  try {
    // Verify the csrf minted at /oauth/start before anything else. A
    // missing, stale or replayed state must fail loudly; the bouncer
    // surfaces \`error\` to the user.
    if (typeof args.state !== 'string' || args.state === '') {
      return { ok: false, reason: 'missing state', error: 'expired_or_unknown_csrf' };
    }
    const { csrf } = decodeState(args.state) as { csrf?: unknown };
    const expected = await getSetting(env.DB, 'oauth_csrf');
    if (!expected || typeof csrf !== 'string' || !constantTimeEqual(csrf, expected)) {
      return { ok: false, reason: 'csrf mismatch', error: 'expired_or_unknown_csrf' };
    }
    // Burn it before the exchange: one state completes at most one connect.
    await deleteSetting(env.DB, 'oauth_csrf');
    await completeOAuthCallback({
      env,
      clientId: requireClientId(env),
      clientSecret: requireClientSecret(env),
      code: args.code,
      redirectUri: args.redirectUri,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export default {
  ${SLUG_U}_oauth_callback: async (args: CallbackArgs, env: ${PASCAL}Env) => runOAuthCallback(env, args),
};
`;

const toolHandler = `/**
 * ${NAME} - the agent-facing tool handler.
 *
 * Registered in sprigr-app.json as \`${SLUG_U}_tool\`. Agents on the
 * installing tenant call this with the manifest-declared input_schema.
 */

import type { ${PASCAL}Env } from '../lib/env';

interface ToolArgs {
  action: string;
  // Set by the platform ONLY when this tool declares
  // \`idempotency: { mode: 'request' }\` in sprigr-app.json: a content-stable key
  // (turn + step + tool + input, no per-call id) that dedups a write across the
  // agent's, and from sprigr-team decision 0294 the platform's, retry.
  _write_key?: string;
}

type ToolResult = { ok: true; result: unknown } | { ok: false; reason: string };

export async function runTool(env: ${PASCAL}Env, args: ToolArgs): Promise<ToolResult> {
  // ── Is this a WRITE tool? Dedup the mutation so a retried timeout cannot
  // write twice. Declare \`effects: "write"\` + \`idempotency: { mode: "request" }\`
  // in sprigr-app.json (as a pair), add the dep (\`pnpm add
  // @sprigr/apps-dedup-latch@0.2.0\`), then uncomment this block. The
  // ${SLUG_U}_write_keys table is already created by migrations/0001_init.sql.
  //
  //   import { makeIdempotentWrite, idempotentToolResult } from '@sprigr/apps-dedup-latch';
  //
  //   const writes = makeIdempotentWrite({ db: env.DB, table: '${SLUG_U}_write_keys' });
  //   const outcome = await writes.run(args._write_key, async () => {
  //     // The real mutation. Its return value is stored and replayed verbatim
  //     // on a deduped retry, so a timed-out write never runs twice.
  //     return await doTheWrite(env, args);
  //   });
  //   return idempotentToolResult(outcome) as ToolResult;

  // TODO: implement the real tool. env.DB is the per-install D1.
  return { ok: false, reason: \`not implemented (action=\${args.action})\` };
}

export default {
  ${SLUG_U}_tool: async (args: ToolArgs, env: ${PASCAL}Env) => runTool(env, args),
};
`;

const smokeTest = `/**
 * Scaffold smoke test - replace with real coverage as handlers gain
 * logic. Keeps \`pnpm test\` green from day one so CI wiring is proven.
 */
import { describe, it, expect } from 'vitest';
${
  NO_OAUTH
    ? `import { runTool } from '../src/handlers/${SLUG}-tool';

describe('${SLUG_U}_tool', () => {
  it('reports not-implemented until the real tool lands', async () => {
    const res = await runTool({ DB: {} as never }, { action: 'ping' });
    expect(res.ok).toBe(false);
  });
});
`
    : `import { runTool } from '../src/handlers/${SLUG}-tool';
import { requireClientId } from '../src/lib/env';

describe('${SLUG_U}_tool', () => {
  it('reports not-implemented until the real tool lands', async () => {
    const res = await runTool({ DB: {} as never } as never, { action: 'ping' });
    expect(res.ok).toBe(false);
  });
});

describe('env guards', () => {
  it('requireClientId throws until publisher secrets are seeded', () => {
    expect(() => requireClientId({ DB: {} as never } as never)).toThrow(/${ENV_PREFIX}_CLIENT_ID/);
  });
});
`
}`;

const connectionAdminTest = `/**
 * Only a company owner or admin can start or restart the install-wide
 * ${NAME} connection (sprigr-apps#2357).
 *
 * The install's pages are served to every signed-in company member, and the
 * connection is one token set that every agent uses. This drives the real
 * \`GET /oauth/start\` route and the settings page with the viewer arriving
 * both ways the platform sends it: the signed \`X-Sprigr-Viewer\` token
 * (checked against SPRIGR_VIEWER_SECRET) and the platform-stamped headers.
 *
 * Keep it as the app grows: add every route that changes the install-wide
 * connection (an account, site or workspace picker) to it.
 */
import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const ctx = vi.hoisted(() => ({ env: null as unknown, headers: new Headers() }));
vi.mock('@opennextjs/cloudflare', () => ({
  getCloudflareContext: async () => ({ env: ctx.env }),
}));
vi.mock('next/headers', () => ({
  headers: async () => ctx.headers,
}));

import { GET as startRoute } from '../src/app/oauth/start/route';
import Page from '../src/app/page';
import { AUTHORIZE_URL } from '../src/lib/oauth';
import { requireConnectionAdmin } from '../src/lib/viewer';

const INSTALL = 'inst_test';
const VIEWER_SECRET = 'viewer-secret-for-tests';

function b64url(bytes: Buffer | string): string {
  return Buffer.from(bytes).toString('base64').replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
}

/** A signed X-Sprigr-Viewer token, the shape website-serve mints. */
function viewerToken(role: string, platformUserId = \`usr_\${role}\`, secret = VIEWER_SECRET): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(
    JSON.stringify({
      install_id: INSTALL,
      company_id: 'comp_test',
      user_id: \`u_\${role}\`,
      platform_user_id: platformUserId,
      role,
      issued_at: now - 5,
      expires_at: now + 120,
    }),
  );
  const mac = b64url(createHmac('sha256', secret).update(\`svc1.\${payload}\`).digest());
  return \`svc1.\${payload}.\${mac}\`;
}

type Viewer = Record<string, string>;
const signed = (role: string): Viewer => ({ 'x-sprigr-viewer': viewerToken(role) });
/** The platform-stamped headers, for an install without its viewer secret. */
const transport = (role: string): Viewer => ({ 'x-sprigr-platform-user-id': \`usr_\${role}\`, 'x-sprigr-role': role });
const NO_VIEWER: Viewer = {};

/** A D1 stand-in that records every statement prepared and every write. */
function fakeDb() {
  const statements: string[] = [];
  const writes: unknown[][] = [];
  const db = {
    prepare(sql: string) {
      statements.push(sql);
      return {
        bind: (...args: unknown[]) => ({
          first: async () => null,
          all: async () => ({ results: [] }),
          run: async () => {
            writes.push(args);
            return { success: true };
          },
        }),
      };
    },
  };
  return { db, statements, writes };
}

let d1: ReturnType<typeof fakeDb>;

beforeEach(() => {
  d1 = fakeDb();
  ctx.env = {
    DB: d1.db,
    INSTALL_ID: INSTALL,
    SPRIGR_VIEWER_SECRET: VIEWER_SECRET,
    ${ENV_PREFIX}_TOKEN_KEK: 'test-kek',
    ${ENV_PREFIX}_CLIENT_ID: 'client-id',
    ${ENV_PREFIX}_CLIENT_SECRET: 'client-secret',
  };
  ctx.headers = new Headers();
});

function start(viewer: Viewer, query = '?reconnect=1') {
  return startRoute(new NextRequest(\`https://\${INSTALL}.example.com/oauth/start\${query}\`, { headers: viewer }));
}

const csrfArmed = () => d1.writes.some((args) => args[0] === 'oauth_csrf');

describe('GET /oauth/start is owner or admin only', () => {
  it.each([
    ['a member, signed context', signed('member')],
    ['a member, platform-stamped headers', transport('member')],
    ['a manager', signed('manager')],
  ])('%s gets a 403 and D1 is never touched', async (_label, viewer) => {
    const res = await start(viewer);

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false, error: 'admin_required' });
    expect(d1.statements).toEqual([]);
  });

  it('a member cannot make the first connect either', async () => {
    const res = await start(signed('member'), '');

    expect(res.status).toBe(403);
    expect(d1.statements).toEqual([]);
  });

  it.each([
    ['no viewer at all', NO_VIEWER],
    ['a signed-out viewer', { 'x-sprigr-viewer': viewerToken('anonymous', 'anonymous') }],
    ['a token signed with the wrong key and no fallback headers', { 'x-sprigr-viewer': viewerToken('owner', 'usr_owner', 'wrong-secret') }],
    ['a role header with no viewer id', { 'x-sprigr-role': 'owner' }],
  ])('%s fails closed with a 401 and D1 is never touched', async (_label, viewer) => {
    const res = await start(viewer);

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ ok: false, error: 'not_authenticated' });
    expect(d1.statements).toEqual([]);
  });

  it('a signed member context outranks a transport header claiming owner', async () => {
    const res = await start({ ...signed('member'), ...transport('owner') });

    expect(res.status).toBe(403);
    expect(d1.statements).toEqual([]);
  });

  it.each([
    ['an owner, signed context', signed('owner')],
    ['an admin, signed context', signed('admin')],
    ['an admin, platform-stamped headers', transport('admin')],
  ])('%s is redirected to ${NAME} with a csrf armed', async (_label, viewer) => {
    const res = await start(viewer);

    expect(res.status).toBe(307);
    const location = new URL(res.headers.get('location') ?? '');
    const authorize = new URL(AUTHORIZE_URL);
    expect(location.origin + location.pathname).toBe(authorize.origin + authorize.pathname);
    expect(csrfArmed()).toBe(true);
  });
});

/**
 * The session cookie is shared across *.sprigr.com, so a page on a tenant
 * site or another app's install is same-site with this one: a form it
 * auto-submits arrives with the admin's real session (sprigr-app-kit#293).
 * Every write behind requireConnectionAdmin refuses that before the role
 * check. Add each POST route you put behind the gate here too.
 */
function write(viewer: Viewer, fetchHeaders: Record<string, string>, method = 'POST') {
  const url = 'https://' + INSTALL + '.example.com/connection';
  return requireConnectionAdmin(new NextRequest(url, { method, headers: { ...viewer, ...fetchHeaders } }), ctx.env as never);
}

async function refusal(gate: Awaited<ReturnType<typeof write>>) {
  expect(gate.ok).toBe(false);
  if (gate.ok) return null;
  return { status: gate.response.status, body: await gate.response.json() };
}

describe('a cross-origin write is refused before the role check', () => {
  it.each([
    ['Sec-Fetch-Site: same-site (a tenant site or another install)', { 'sec-fetch-site': 'same-site' }],
    ['Sec-Fetch-Site: cross-site', { 'sec-fetch-site': 'cross-site' }],
    ['a foreign Origin and no Sec-Fetch-Site', { origin: 'https://x.sites.sprigr.com' }],
  ])('an admin POST with %s gets a 403', async (_label, fetchHeaders) => {
    expect(await refusal(await write(signed('admin'), fetchHeaders))).toMatchObject({
      status: 403,
      body: { ok: false, error: 'cross_origin_forbidden' },
    });
  });

  it('a member is refused as cross-origin, before the role check', async () => {
    expect(await refusal(await write(signed('member'), { 'sec-fetch-site': 'same-site' }))).toMatchObject({
      status: 403,
      body: { ok: false, error: 'cross_origin_forbidden' },
    });
  });

  it("the admin's own same-origin POST passes", async () => {
    const gate = await write(signed('admin'), { 'sec-fetch-site': 'same-origin' });
    expect(gate.ok).toBe(true);
  });

  it('a GET is never a write: a same-site link to /oauth/start still starts the flow', async () => {
    const res = await startRoute(
      new NextRequest('https://' + INSTALL + '.example.com/oauth/start?reconnect=1', {
        headers: { ...signed('admin'), 'sec-fetch-site': 'same-site' },
      }),
    );
    expect(res.status).toBe(307);
  });
});

/** Every href in a rendered element tree, read without a DOM. */
function hrefs(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(hrefs);
  if (!node || typeof node !== 'object') return [];
  const props = (node as { props?: { href?: unknown; children?: unknown } }).props;
  if (!props) return [];
  return [...(typeof props.href === 'string' ? [props.href] : []), ...hrefs(props.children)];
}

async function renderPage(viewer: Viewer): Promise<string[]> {
  ctx.headers = new Headers(viewer);
  return hrefs(await Page());
}

describe('the settings page shows the connection controls only to an owner or admin', () => {
  it.each([
    ['a member', signed('member')],
    ['a member, platform-stamped headers', transport('member')],
    ['no viewer', NO_VIEWER],
  ])('%s sees no Connect or Reconnect link', async (_label, viewer) => {
    expect(await renderPage(viewer)).toEqual([]);
  });

  it.each([
    ['an owner', signed('owner')],
    ['an admin, platform-stamped headers', transport('admin')],
  ])('%s sees Connect and Reconnect', async (_label, viewer) => {
    expect(await renderPage(viewer)).toEqual(['oauth/start', 'oauth/start?reconnect=1']);
  });
});
`;

const oauthCallbackTest = `/**
 * The OAuth callback only completes a connect that /oauth/start began on
 * this install (sprigr-apps#2442).
 *
 * The bouncer always forwards \`state\`, so a call without one, or with a
 * csrf this install never minted, is somebody else trying to bind the
 * install-wide ${NAME} connection to their own ${NAME} account. Both are
 * refused before ${NAME}'s token endpoint is called and before any token is
 * written. The bouncer's own call, carrying the csrf /oauth/start stored,
 * still connects.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeState } from '@sprigr/apps-app-sdk';
import { runOAuthCallback } from '../src/handlers/oauth-callback';
import { TOKEN_URL } from '../src/lib/oauth';
import { getSetting, setSetting, tokens } from '../src/lib/store';

type Env = Parameters<typeof runOAuthCallback>[0];

const CSRF = 'csrf-minted-by-oauth-start';
const REDIRECT_URI = 'https://oauth-bouncer.sprigr.com/${SLUG}/oauth/callback';

/** A D1 stand-in: one Map per table, enough for the d1-kv stores. */
function fakeDb() {
  const tables = new Map<string, Map<string, string>>();
  const rowsOf = (sql: string) => {
    const name = /(?:FROM|INTO)\\s+(\\w+)/i.exec(sql)?.[1] ?? '';
    let rows = tables.get(name);
    if (!rows) tables.set(name, (rows = new Map()));
    return rows;
  };
  return {
    prepare(sql: string) {
      const rows = rowsOf(sql);
      return {
        bind: (...args: unknown[]) => ({
          first: async () => {
            const value = rows.get(String(args[0]));
            return value === undefined ? null : { value };
          },
          all: async () => ({ results: [...rows].map(([key, value]) => ({ key, value })) }),
          run: async () => {
            if (/^\\s*DELETE/i.test(sql)) rows.delete(String(args[0]));
            else rows.set(String(args[0]), String(args[1]));
            return { success: true };
          },
        }),
      };
    },
  };
}

/** ${NAME}'s token endpoint, answering every exchange with a fresh token set. */
const tokenEndpoint = vi.fn(
  async (_url: string, _init?: RequestInit) =>
    new Response(JSON.stringify({ access_token: 'access-new', refresh_token: 'refresh-new', expires_in: 3600 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
);

let env: Env;

beforeEach(async () => {
  env = {
    DB: fakeDb() as never,
    INSTALL_ID: 'inst_test',
    ${ENV_PREFIX}_TOKEN_KEK: Buffer.alloc(32, 7).toString('base64'),
    ${ENV_PREFIX}_CLIENT_ID: 'client-id',
    ${ENV_PREFIX}_CLIENT_SECRET: 'client-secret',
  };
  // The install is already connected to the owner's own account, and the
  // owner has just started a reconnect, so /oauth/start armed a csrf.
  await tokens(env).put('access_token', 'access-owner');
  await tokens(env).put('refresh_token', 'refresh-owner');
  await setSetting(env.DB, 'oauth_csrf', CSRF);
  tokenEndpoint.mockClear();
  vi.stubGlobal('fetch', tokenEndpoint);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const stateWith = (csrf: string) => encodeState({ installId: 'inst_test', csrf, iat: Date.now() });

async function storedTokens() {
  const store = tokens(env);
  return { access: await store.get('access_token'), refresh: await store.get('refresh_token') };
}

const OWNER_TOKENS = { access: 'access-owner', refresh: 'refresh-owner' };

describe('${SLUG_U}_oauth_callback refuses a call /oauth/start did not begin', () => {
  it.each([
    ['no state at all', undefined],
    ['an empty state', ''],
  ])('%s: refused, the token endpoint is never called, the tokens are unchanged', async (_label, state) => {
    const res = await runOAuthCallback(env, {
      code: 'attacker-code',
      redirectUri: REDIRECT_URI,
      state: state as string,
    });

    expect(res).toMatchObject({ ok: false, reason: 'missing state', error: 'expired_or_unknown_csrf' });
    expect(tokenEndpoint).not.toHaveBeenCalled();
    expect(await storedTokens()).toEqual(OWNER_TOKENS);
  });

  it('a csrf this install never minted: refused, and the pending csrf survives', async () => {
    const res = await runOAuthCallback(env, {
      code: 'attacker-code',
      redirectUri: REDIRECT_URI,
      state: stateWith('forged-csrf'),
    });

    expect(res).toMatchObject({ ok: false, reason: 'csrf mismatch', error: 'expired_or_unknown_csrf' });
    expect(tokenEndpoint).not.toHaveBeenCalled();
    expect(await storedTokens()).toEqual(OWNER_TOKENS);
    expect(await getSetting(env.DB, 'oauth_csrf')).toBe(CSRF);
  });
});

describe('the bouncer path still connects', () => {
  it('with the csrf /oauth/start stored: exchanges the code once, persists the tokens, burns the csrf', async () => {
    const res = await runOAuthCallback(env, { code: 'owner-code', redirectUri: REDIRECT_URI, state: stateWith(CSRF) });

    expect(res).toEqual({ ok: true });
    expect(tokenEndpoint).toHaveBeenCalledTimes(1);
    const [url, init] = tokenEndpoint.mock.calls[0] ?? [];
    expect(url).toBe(TOKEN_URL);
    expect(new URLSearchParams(String(init?.body)).get('code')).toBe('owner-code');
    expect(await storedTokens()).toEqual({ access: 'access-new', refresh: 'refresh-new' });
    expect(await getSetting(env.DB, 'oauth_csrf')).toBeNull();
  });

  it('the same state a second time is refused: one state completes one connect', async () => {
    await runOAuthCallback(env, { code: 'owner-code', redirectUri: REDIRECT_URI, state: stateWith(CSRF) });
    tokenEndpoint.mockClear();

    const replay = await runOAuthCallback(env, { code: 'owner-code', redirectUri: REDIRECT_URI, state: stateWith(CSRF) });

    expect(replay).toMatchObject({ ok: false, reason: 'csrf mismatch' });
    expect(tokenEndpoint).not.toHaveBeenCalled();
  });
});
`;

// ---------------------------------------------------------------------------
// Write everything
// ---------------------------------------------------------------------------

/** Write `content` to `relPath` under the new app dir, creating parents. */
function put(relPath, content) {
  const abs = join(APP_DIR, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  console.log(`[create-app]   ${APP_LABEL}/${relPath}`);
}

console.log(
  `[create-app] scaffolding ${APP_LABEL} (template=${TEMPLATE}, kind=${KIND}, oauth=${!NO_OAUTH})`,
);

// Shared by every template: the build, test and runtime wiring is the same
// whatever the app does.
put("sprigr-app.json", JSON.stringify(manifest, null, 2) + "\n");
put("package.json", JSON.stringify(packageJson, null, 2) + "\n");
put("tsconfig.json", JSON.stringify(tsconfig, null, 2) + "\n");
put("next.config.js", nextConfigJs);
put("open-next.config.ts", openNextConfigTs);
put("wrangler.jsonc", wranglerJsonc);
put("vitest.config.ts", vitestConfigTs);
put(".gitignore", gitignore);
put("next-env.d.ts", nextEnvDts);

if (IS_ADAPTER) {
  // The adapter templates own every source file, the README and the
  // migration: a fulfilment-hub adapter's shape is decided by the interface,
  // not by the generic starter.
  const files = adapterFiles({
    slug: SLUG,
    slugU: SLUG_U,
    name: NAME,
    pascal: PASCAL,
    template: TEMPLATE,
  });
  for (const [relPath, content] of Object.entries(files)) put(relPath, content);
} else {
  put("README.md", readme);
  put("migrations/0001_init.sql", migration);
  put("src/lib/env.ts", envTs);
  put("src/lib/store.ts", storeTs);
  put("src/app/layout.tsx", layoutTsx);
  put("src/app/page.tsx", pageTsx);
  put(`src/handlers/${SLUG}-tool.ts`, toolHandler);
  put("__tests__/smoke.test.ts", smokeTest);
  if (!NO_OAUTH) {
    put("src/lib/oauth.ts", oauthTs);
    put("src/lib/viewer.ts", viewerTs);
    put("src/app/oauth/start/route.ts", oauthStartRoute);
    put("src/handlers/oauth-callback.ts", oauthCallbackHandler);
    put("__tests__/connection-admin.test.ts", connectionAdminTest);
    put("__tests__/oauth-callback.test.ts", oauthCallbackTest);
  }
}

// Mirror the declared vendor packages into the new app.
console.log(`[create-app] kit deps (exact-pinned): ${KIT_DEPS.map((p) => `@sprigr/apps-${p}@${KIT_DEP_VERSIONS[p]}`).join(", ")}`);

if (IS_ADAPTER) {
  console.log(adapterNextSteps({ slug: SLUG, name: NAME, template: TEMPLATE }));
  console.log(`Publish with (log in first, so validate runs the platform's checks):
  pnpm lock:app ${APP_LABEL}   # per-app pnpm-lock.yaml; publish refuses without it
  sprigr app validate --dir ${APP_LABEL}
  sprigr app publish  --dir ${APP_LABEL}
The hub publishes the interface definitions, so an adapter's provides tags
only bind once the hub is published; publishing first is harmless.
Subsequent releases need a version bump first (pnpm bump ${SLUG});
see docs/build-guide.md (publishing).
`);
  process.exit(0);
}

console.log(`
[create-app] done. ${APP_LABEL} scaffolded. Next steps:

  1. pnpm install                      # register the new workspace package
  2. Fill in sprigr-app.json TODOs     # description, category, tags, scopes,
                                       # real tool contracts
  ${
    NO_OAUTH
      ? "3. Implement src/handlers/ + src/app/page.tsx"
      : `3. Set the real endpoints in src/lib/oauth.ts (AUTHORIZE_URL, TOKEN_URL,
     provider-required authorize params)
  4. Register a ${NAME} developer app with BOTH bouncer redirect URIs:
       https://oauth-bouncer.sprigr.com/${SLUG}/oauth/callback
       https://staging-oauth-bouncer.sprigr.com/${SLUG}/oauth/callback
  5. Seed publisher secrets after first publish:
       sprigr app set-publisher-secrets ${SLUG} \\
         --secrets '{"${ENV_PREFIX}_CLIENT_ID":"...","${ENV_PREFIX}_CLIENT_SECRET":"..."}'
  6. The connection is install-wide, so Connect/Reconnect are owner or admin
     only (src/lib/viewer.ts). Call requireConnectionAdmin(req, env) first in
     any route you add that changes it (account/site/workspace pickers); it
     also refuses a cross-origin write. Extend
     __tests__/connection-admin.test.ts to cover that route.
  7. Keep ${SLUG_U}_oauth_callback \`internal: true\` with \`state\` required:
     only the bouncer calls it, and the handler refuses a call without a
     matching state before any exchange (__tests__/oauth-callback.test.ts).`
  }
  Then: pnpm -F ${SLUG} typecheck && pnpm -F ${SLUG} test && pnpm -F ${SLUG} build

Publish with (log in first, so validate runs the platform's checks):
  pnpm lock:app ${APP_LABEL}   # per-app pnpm-lock.yaml; publish refuses without it
  sprigr app validate --dir ${APP_LABEL}
  sprigr app publish  --dir ${APP_LABEL}
Subsequent releases need a version bump first (pnpm bump ${SLUG});
see docs/build-guide.md (publishing).
`);
