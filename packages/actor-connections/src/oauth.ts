/**
 * Authorize URLs, the bouncer redirect URI, PKCE and the agent-bind gate.
 */

import { installTokenPost, resolveInstallBridge, resolveOAuthBouncerBase, type Actor, type WfpBridgeEnv } from '@sprigr/apps-app-sdk';
import { codeChallengeS256, newCodeVerifier } from '@sprigr/apps-oauth-utils';
import type { ConnectionSettings, ProviderSpec, RevokeOutcome } from './types';

/** The env fields the bouncer URL is resolved from. */
export interface BouncerEnv {
  SPRIGR_PLATFORM_BASE?: string;
  OAUTH_BOUNCER_BASE?: string;
}

/**
 * The bouncer callback for this environment. Shared by the connect tool, an
 * `/oauth/start` route and the callback's fallback, so the authorize URL and
 * the code exchange always name the same redirect_uri.
 */
export function bouncerRedirectUri(providerId: string, env: BouncerEnv, reqUrl?: string | null): string {
  const base = resolveOAuthBouncerBase({
    reqUrl: reqUrl ?? null,
    platformBase: env.SPRIGR_PLATFORM_BASE ?? null,
    override: typeof env.OAUTH_BOUNCER_BASE === 'string' && /^https?:\/\//.test(env.OAUTH_BOUNCER_BASE) ? env.OAUTH_BOUNCER_BASE : null,
  });
  return `${base}/${providerId}/oauth/callback`;
}

export function resolveUrl(u: string | ((s: ConnectionSettings) => string), settings: ConnectionSettings): string {
  return typeof u === 'function' ? u(settings) : u;
}

export interface AuthorizeUrlArgs {
  clientId: string;
  redirectUri: string;
  state: string;
  scopes: readonly string[];
  settings?: ConnectionSettings;
  /** PKCE challenge, when the provider uses PKCE. */
  codeChallenge?: string;
}

/** The provider's authorize URL. `scope` is explicit whenever there are scopes. */
export function buildAuthorizeUrl<Env>(provider: Pick<ProviderSpec<Env>, 'authorizeUrl' | 'authorizeParams' | 'scopeSeparator'>, args: AuthorizeUrlArgs): string {
  const url = new URL(resolveUrl(provider.authorizeUrl, args.settings ?? {}));
  url.searchParams.set('client_id', args.clientId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', args.redirectUri);
  for (const [k, v] of Object.entries(provider.authorizeParams ?? {})) url.searchParams.set(k, v);
  // No scopes: no scope parameter. An empty `scope=` is refused by some
  // providers, and a provider with fixed scopes takes none.
  if (args.scopes.length) url.searchParams.set('scope', args.scopes.join(provider.scopeSeparator ?? ' '));
  url.searchParams.set('state', args.state);
  if (args.codeChallenge) {
    url.searchParams.set('code_challenge', args.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
  }
  return url.toString();
}

export async function newPkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = newCodeVerifier();
  return { verifier, challenge: await codeChallengeS256(verifier) };
}

/**
 * A revoke that POSTs the token as a Bearer header (Dropbox's
 * auth/token/revoke shape). A 401 on a fresh token means the provider no
 * longer knows the grant, which is the end state a revoke wants.
 */
export function bearerRevoker(url: string): (accessToken: string, ctx: { fetch: typeof fetch; timeoutMs: number }) => Promise<RevokeOutcome> {
  return async (accessToken, ctx) => {
    try {
      const res = await ctx.fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(ctx.timeoutMs) });
      if (res.ok) return 'revoked';
      if (res.status === 401) return 'already_invalid';
      return 'failed';
    } catch {
      return 'failed';
    }
  };
}

/** An agent with no bound person: a shared agent calling as itself. */
export function isSharedAgentCaller(actor: Actor | undefined): boolean {
  return !!actor?.agentId && !actor.platformUserId;
}

/** `env.SPRIGR.connect`, as far as this package uses it. Every verb is optional. */
export interface ConnectBridge {
  checkAgentBind?(agentId: string, email: string): Promise<{ allowed?: boolean; reason?: string; detail?: string } | null | undefined>;
  reportState?(actorKey: string, report: ConnectionStateReport): Promise<{ ok: true; changed: boolean } | unknown>;
}

/** What `env.SPRIGR.connect.reportState` takes. The platform refuses a label over 320 characters. */
export interface ConnectionStateReport {
  connected: boolean;
  label?: string | null;
}

/** The longest label the platform's reportState accepts. */
export const REPORT_LABEL_MAX = 320;

/** The fallback POST's cap, so a slow platform cannot hold a connect or disconnect. */
const STATE_POST_TIMEOUT_MS = 5_000;

/** The label to report for an account: its label, else its email, cut to the platform's limit. */
export function reportLabel(account: { label?: string | null; email?: string | null } | null | undefined): string | null {
  const label = account?.label?.trim() || account?.email?.trim() || null;
  return label ? label.slice(0, REPORT_LABEL_MAX) : null;
}

export function connectBridge(env: unknown): ConnectBridge | undefined {
  return (env as { SPRIGR?: { connect?: ConnectBridge } } | undefined)?.SPRIGR?.connect;
}

/**
 * The connect-time agent-bind gate: a person's account may only be bound to
 * an AGENT when the platform says so. Fails closed: no address, no bridge,
 * or a throw all refuse. Returns the refusal reason, or null when allowed.
 */
export async function agentBindRefusal(env: unknown, providerName: string, agentId: string, email: string | null): Promise<string | null> {
  if (!email) return `could not read which ${providerName} account signed in, so the agent bind cannot be checked`;
  const bridge = connectBridge(env);
  if (typeof bridge?.checkAgentBind !== 'function') return 'the platform agent-bind check is not available on this install yet';
  try {
    const decision = await bridge.checkAgentBind(agentId, email);
    if (decision?.allowed === true) return null;
    return decision?.detail ?? decision?.reason ?? `a person's ${providerName} can only be connected to that person`;
  } catch {
    return 'the platform agent-bind check failed, so the bind was refused';
  }
}

/**
 * Tell the platform an actor's connection state changed: through the bridge's
 * `reportState`, else by an install-token POST to the same route, so an
 * install whose host object lacks the verb still reports. False when neither
 * is available. Never throws: a failed report must not fail a connect or
 * disconnect, so it is caught and logged.
 */
export async function reportConnectionState(env: unknown, actorKey: string, report: ConnectionStateReport, logLabel = '[actor-connections]'): Promise<boolean> {
  const bridge = connectBridge(env);
  const install = typeof bridge?.reportState === 'function' ? null : resolveInstallBridge((env ?? {}) as WfpBridgeEnv);
  if (typeof bridge?.reportState !== 'function' && !install) return false;
  try {
    const label = report.label == null ? report.label : report.label.slice(0, REPORT_LABEL_MAX);
    const body = label === undefined ? { connected: report.connected } : { connected: report.connected, label };
    if (install) await installTokenPost(install, '/internal/wfp/connect/state', { actor_key: actorKey, ...body }, { label: 'connect state', timeoutMs: STATE_POST_TIMEOUT_MS });
    else await bridge!.reportState!(actorKey, body);
    return true;
  } catch (err) {
    console.warn(`${logLabel} connection state report for ${actorKey} failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}
