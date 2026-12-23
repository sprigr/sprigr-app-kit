/**
 * @sprigr/apps-oauth-utils — authorization code → tokens exchange.
 *
 * Called from the OAuth callback route after the user consents at the
 * provider's authorize endpoint and is redirected back with a code.
 */

import { OAuthError, classifyOAuthError, describeOAuthFailure } from './errors';
import { nonSecretFields, postTokenRequest, readTokenReply } from './token-request';
import type { AuthCodeResponse, ExchangeOptions, ProviderConfig, TokenStore } from './types';

const REFRESH_TOKEN_KEY = 'refresh_token';
const ACCESS_TOKEN_KEY = 'access_token';
const EXPIRES_AT_KEY = 'expires_at';

function key(prefix: string, suffix: string): string {
  return prefix ? `${prefix}${suffix}` : suffix;
}

/**
 * Exchange an OAuth authorization code for tokens.
 * Most providers return both access and refresh tokens here; Procore does.
 */
export async function exchangeAuthCode(
  config: ProviderConfig,
  code: string,
  opts: ExchangeOptions,
): Promise<AuthCodeResponse> {
  const response = await postTokenRequest(config, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: opts.redirectUri,
    ...(opts.extra ?? {}),
  });

  if (!response.ok) {
    const errorBody = await response.text();
    const info = classifyOAuthError(config.provider, response.status, errorBody);
    // The raw body never reaches the message: it is provider-controlled,
    // routinely echoes back `code` / `client_secret`, and every consuming
    // app persists this message into a durable audit column. See
    // describeOAuthFailure in ./errors for what survives and why
    // (sprigr/sprigr-apps#560).
    throw new OAuthError(
      config.provider,
      info.terminal,
      info.reason,
      response.status,
      describeOAuthFailure(config.provider, 'code exchange', response.status, info),
    );
  }

  const data = (await readTokenReply(config, response, 'code exchange')) as {
    access_token?: unknown;
    refresh_token?: string;
    expires_in?: number;
    token_type?: string;
    scope?: string;
    id_token?: unknown;
  } & Record<string, unknown>;

  // A 200 with no access token is not a grant. Storing it would leave a
  // connection that fails every call with no sign of why.
  if (typeof data.access_token !== 'string' || !data.access_token) {
    throw new OAuthError(
      config.provider,
      false,
      'unknown',
      response.status,
      `${config.provider} code exchange answered ${response.status} with no access_token`,
    );
  }

  if (!data.refresh_token && !opts.allowNoRefreshToken) {
    throw new Error(
      `No refresh token returned from ${config.provider}. Ensure the OAuth app is configured for offline access (use 'offline_access' scope or check the provider's docs). If this provider issues non-expiring access tokens with no refresh token (Todoist, GitHub OAuth apps), pass allowNoRefreshToken: true.`,
    );
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    expiresIn: typeof data.expires_in === 'number' ? data.expires_in : null,
    // Granted-scope echo (space-separated). Present on Google and most
    // spec-compliant providers; absent elsewhere, so it stays optional.
    ...(typeof data.scope === 'string' && data.scope.length > 0 ? { scope: data.scope } : {}),
    ...(typeof data.id_token === 'string' && data.id_token ? { idToken: data.id_token } : {}),
    fields: nonSecretFields(data),
  };
}

/**
 * Convenience: exchange + persist in one call. Most callbacks want this.
 */
export async function exchangeAndPersist(
  config: ProviderConfig,
  store: TokenStore,
  code: string,
  opts: ExchangeOptions,
  prefix = '',
): Promise<AuthCodeResponse> {
  const result = await exchangeAuthCode(config, code, opts);
  // Same write-order as refreshAndPersist — refresh_token first.
  if (result.refreshToken !== null) {
    await store.put(key(prefix, REFRESH_TOKEN_KEY), result.refreshToken);
  }
  await store.put(key(prefix, ACCESS_TOKEN_KEY), result.accessToken);
  // Non-expiring tokens persist the explicit sentinel 'never' rather than
  // omitting the key: a MISSING expires_at means a crashed partial write
  // and must trigger a refresh, not an infinite cache hit.
  const expiresAt = result.expiresIn === null ? 'never' : String(Date.now() + result.expiresIn * 1000);
  await store.put(key(prefix, EXPIRES_AT_KEY), expiresAt);
  return result;
}
