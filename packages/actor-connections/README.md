# @sprigr/apps-actor-connections

Per-person (and per-agent) OAuth connections for a Sprigr marketplace app,
from one provider config. Every person who uses the app connects their own
account; a shared agent with no person can have an account of its own; a
tool call resolves the CALLER's connection or refuses. It never falls back to
another actor's connection or to an install-wide token.

It replaces the `src/lib/oauth.ts`, `src/lib/tokens.ts` and
`src/lib/pending-oauth.ts` each per-user app used to carry (450 to 1,200
lines each), and builds on `app-sdk`, `oauth-utils`, `pending-oauth`,
`actor-token-refresh`, `d1-kv` and `redact`.

Depend on it at an exact version:

```json
{ "dependencies": { "@sprigr/apps-actor-connections": "0.1.0" } }
```

## What an app writes

### 1. The provider config (`src/lib/connections.ts`)

```ts
import { createActorConnections, bearerRevoker } from '@sprigr/apps-actor-connections';
import type { AcmeEnv } from './env';

export const connections = createActorConnections<AcmeEnv>({
  provider: {
    id: 'acme',                                   // bouncer path: /acme/oauth/callback
    name: 'Acme',
    authorizeUrl: 'https://acme.com/oauth/authorize',
    tokenUrl: 'https://acme.com/oauth/token',     // or (settings) => `https://${settings.site}/token`
    scopes: ['read', 'write', 'offline_access'],  // always sent explicitly
    pkce: true,
    authorizeParams: { prompt: 'consent' },
    clientId: (env) => env.ACME_CLIENT_ID,
    clientSecret: (env) => env.ACME_CLIENT_SECRET,
    rotatesRefreshToken: true,                    // turns on the durable refresh lease
    readAccount: async (token, { fetch }) => {
      const me = await (await fetch('https://api.acme.com/me', { headers: { Authorization: `Bearer ${token}` } })).json();
      return { id: me.id, email: me.email, label: me.name };
    },
    revoke: (token, ctx) => bearerRevoker('https://api.acme.com/oauth/revoke')(token, ctx),
    // Per-connection settings (realm, org, site, company file), stored as JSON on the row:
    settings: { fromCallbackArgs: (args) => (typeof args.realmId === 'string' ? { realm: args.realmId } : {}) },
  },
  kek: (env) => env.ACME_TOKEN_KEK,
  audit: (env, entry) => audit(env.DB, entry),     // optional lifecycle audit
  admin: { scopes: ['admin'] },                    // optional second grant for background work
});
```

### 2. The migration (`migrations/000N_connections.sql`)

Print the schema once and paste it into a new numbered migration. The package
never runs DDL, and migrations stay immutable once published.

```ts
import { migrationSql } from '@sprigr/apps-actor-connections';
console.log(migrationSql('acme', { settings: true, lease: true, admin: true }));
```

Tables: `acme_connections` (one row per actor key, nothing secret),
`acme_secrets` (tokens sealed under the install KEK as `<actorKey>:<field>`),
`acme_pending_oauth`, `acme_oauth_completions`, `acme_oauth_refusals`, and
optionally `acme_refresh_lease` and `acme_admin_connections`. An app that
already has tables of its own names passes them in `tables`, and
`refusals: null` when it has no refusals table.

### 3. The handlers

```ts
import { createToolWrappers } from '@sprigr/apps-app-sdk';
import { connections } from '../lib/connections';

export const { tool, actorTool } = createToolWrappers<AcmeEnv>(connections.toolWrapperOptions());

export default {
  ...connections.handlers({ actorTool }),
  // acme_connect, acme_oauth_callback, acme_connection_status,
  // acme_disconnect, on_actor_retired, and acme_connect_admin with `admin`.
};
```

Declare them in `sprigr-app.json`: the callback `internal`, and the connect
tool with `connections.hints.connectToolDescription` as its description (the
platform finds a connect tool by a name matching `connect|oauth` and a
description promising an "authorize URL").

### 4. Tool code

```ts
const { accessToken, connection } = await connections.getAccessToken(env, actor);
```

Throws app-sdk's `NotConnectedError` (412 `not_connected` with the connect
hint, through `actorTool`) when the caller has no connection of its own.

Background work with no caller (schedules, webhooks, indexing) uses the admin
connection, never a person's: `connections.getBackgroundAccessToken(env)`.

## What it does for you

- **connect**: mints a single-use pending row for the calling actor (only the
  csrf travels in the state, under 500 characters), PKCE when configured, and
  answers `{ authorize_url, expires_at, already_connected, connected_email,
  connects: 'user' | 'agent', hint, summary }`. A shared agent's link says it
  binds the agent, not the person.
- **callback**: refuses a state naming another install (decision 0190) and any
  csrf this install did not mint, before any code exchange. The pending row
  says who is connecting (decision 0389). A reload of a completed connect reads
  `already_connected`; a reload of a refused one repeats the refusal. For an
  agent actor it asks `env.SPRIGR.connect.checkAgentBind` before writing
  anything and fails closed when the check is absent, throws or refuses (the
  grant is revoked). On success: tokens sealed, row upserted, completion
  recorded, `reportConnectionRestored`, and
  `env.SPRIGR.connect.reportState(actorKey, { connected: true, label })`. When
  the bridge lacks `reportState`, the same report is an install-token POST to
  `/internal/wfp/connect/state` (5 s cap); with no install token either,
  nothing is sent. The label is the account's label, else its email, cut
  to 320 characters. A report that throws is logged and never fails the
  connect or disconnect.
- **getAccessToken**: refresh `REFRESH_BUFFER_MS` before expiry, one refresh
  per actor per isolate (latch), plus the durable lease for rotating providers.
  A terminal `invalid_grant` records the failure, reports the connection lost
  and throws `NotConnectedError`. A refused client secret throws
  `AppCredentialsError`, which no person's reconnect can fix.
- **disconnect / on_actor_retired** (decision 0154): refresh a stale token,
  revoke, delete that actor key's tokens and row only, report
  `{ connected: false }`. The disconnect tool takes no arguments, so the
  portal's Disconnect can run it as the actor.
  Retirement keeps a connection whose revoke the provider did not confirm and
  answers `done: false` until delivery 4.

## Hooks for a richer app

`hooks.onConnectStarted`, `hooks.afterConnect` (account switch, indexing,
webhooks; returns extra result fields and audit detail), `hooks.onRefreshed`
(re-read the account), `admin.onCallback` (prove the grant is an admin one and
store the app's own admin row), and `AccountInfo.columns` for extra columns on
the connection row. The pieces behind the handlers are exported too
(`run.*`, `disconnectActor`, `mintAuthorizeUrl`, `personal`, `admin`, `rows`).

## Provider options (0.1.2)

Each is optional; leaving it out keeps the behaviour above.

- `tokenAuth: 'basic'`: the client authenticates at the token endpoint with
  an HTTP Basic header instead of body fields (Klaviyo, Gorgias).
- `revokeWith: 'refresh_token'`: `revoke` gets the stored refresh token, with
  no refresh first (Xero, Asana). Either way its `ctx` carries `actorKey` and
  `refreshToken`, and a refused agent bind revokes the new grant the same way.
- `classifyRefreshError(err)`: read a refused refresh the provider's way.
  Return `'lost'` (the person reconnects; Atlassian's 403
  `unauthorized_client`), `'app_credentials'`, `'transient'`, or undefined for
  the default.
- `refreshLeaseTtlMs`: how long one refresh holds the durable lease, which is
  also how long a redemption that never answered blocks the next one, for
  single-use refresh tokens.
- `minRefreshBudgetMs` and `unansweredRefreshCooldownMs`, the guards for
  single-use refresh tokens (simPRO, sprigr-apps#4765; 5 s and 5 min there).
  A refresh is not started with less than `minRefreshBudgetMs` left before
  `getAccessToken`'s `deadline`. After a redemption that got no answer
  (network error, abort), the stored refresh token is left alone for
  `unansweredRefreshCooldownMs`. Either way a usable cached token is served,
  else `RefreshDeferredError` (retryable, not a lost connection). Separately,
  a refusal for a refresh token another caller already rotated is
  `RefreshDeferredError` too, never a lost connection.
- `clientId(env, settings)` and `clientSecret(env, settings)` get the
  connection's settings, for a key pair per environment.
- `scopes: []` sends no `scope` parameter.
- `readAccount(token, ctx)`: on a connect `ctx.grant` is the exchanged grant,
  with `idToken` and `fields` (the token response minus the tokens), for a
  provider that names who signed in only there.

And on the calls:

- The connect and admin connect tools take `return_to`. It is kept on the
  pending row, put in the state for the bouncer (left out whole when too long
  for the platform to sign), and the callback answers `returnTo`. The admin
  connect takes the same settings args as the connect tool. Set
  `config.appSlug` when the marketplace slug is not the provider id.
- `getAccessToken(env, actor, { ctx })`: with the execution context, a
  refresh that outlives the caller's wait runs on under `waitUntil` until its
  tokens are stored. Every `FreshToken` now carries `expiresAt`.
- Connections made before the app moved onto this package were never
  reported with `reportState`. Each is reported once (a marker beside its
  tokens) on its next refresh or status read, and `reportUnreported(env)`
  reports them all: call it from a scheduled tick after the upgrade.
- GitHub's `bad_refresh_token` reads as a lost connection and
  `incorrect_client_credentials` as the app's credentials (oauth-utils 0.6.1
  surfaces them; GitHub sends them with a 200).
- `getBackgroundAccessToken` tries admin connections with no recorded refresh
  failure first, then the others, so one transient failure does not park the
  admin connection.

## Upgrading

What changes with no option set, so an app bumping its pin knows what it gets.

From 0.1.1 to 0.1.2:

- A refusal for a refresh token another caller already rotated is
  `RefreshDeferredError`, not a lost connection.
- Each connection is reported with `reportState` once, on its next refresh or
  status read. An app coming from 0.1.1 never wrote the marker, so every
  existing connection is reported one more time; reportState is idempotent.
  The report runs inside the refresh latch, so a slow platform bridge adds to
  that one refresh's wait.
- An empty `scopes` list sends no `scope` parameter.
- `getBackgroundAccessToken` tries admin rows with no recorded failure first.
- GitHub's `bad_refresh_token` reads as a lost connection and
  `incorrect_client_credentials` as the app's credentials.
- A 200 token reply with no access token is refused, not stored
  (oauth-utils 0.6.0).

From 0.1.2 to 0.1.3 (oauth-utils 0.6.1):

- Every token request sends `Accept: application/json`; a form-encoded reply
  is still read.
- A 2xx token reply carrying an `error` is an `OAuthError` with that code, so
  GitHub's 200 errors reach `classifyRefreshError` and the codes above.
- A 200 refresh reply with a new refresh token but no access token stores the
  new refresh token before it is refused.

From 0.1.3 to 0.1.4 (oauth-utils 0.6.2):

- A connection is reported as connected only while status() reads it as
  connected (a refresh token is stored, or its access token never expires)
  and no refresh has failed since the last success. A skipped
  connection is reported once it recovers. `hooks.reportable(env, row)` adds
  the app's own test (simPRO: not revoked), and
  `reportUnreported(env, { filter })` takes a one-off one.
- The report's label falls back from display_name to email to account_id.
  `hooks.reportLabel(env, row)` supplies the app's own; a null from it takes
  the same fallback.
- With `classifyRefreshError` set, a refusal it reads as 'lost' or
  'app_credentials' is sent once: oauth-utils no longer retries it after its
  jitter, and it does not count toward the invalid_grant streak. A provider
  with no classifier keeps the retry.

## Not covered

- Several connections per actor (two mailboxes, several companies): one
  actor key holds one connection, because the key is what the platform
  reports, disconnects and retires. An app that needs more keeps its own rows
  and uses the helpers (`agentBindRefusal`, `reportConnectionState`).
- Migrating an old install-wide token: the per-user moves are a clean break.
