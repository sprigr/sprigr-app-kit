/**
 * @sprigr/apps-oauth-utils: one POST to a token endpoint, with the client
 * authenticated the way the provider wants.
 */

import { OAuthError, classifyOAuthError, describeOAuthFailure } from './errors';
import type { ProviderConfig } from './types';

/**
 * RFC 6749 section 2.3.1: each part is form-urlencoded before it is joined
 * and base64-encoded. Most ids and secrets have nothing to encode, but a
 * secret holding `:` or `+` would otherwise be read wrongly.
 */
export function basicClientAuth(clientId: string, clientSecret: string): string {
  const part = (s: string) => encodeURIComponent(s).replace(/%20/g, '+');
  return `Basic ${btoa(`${part(clientId)}:${part(clientSecret)}`)}`;
}

/**
 * POST `params` to the provider's token endpoint. With `clientAuth: 'basic'`
 * the client id and secret go in the Authorization header and stay out of
 * the body (the RFC lets a server refuse both at once); by default they go
 * in the body, as before.
 */
export function postTokenRequest(
  config: ProviderConfig,
  params: Record<string, string>,
  signal?: AbortSignal,
): Promise<Response> {
  const basic = config.clientAuth === 'basic';
  // Accept: GitHub answers form-encoded without it.
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  if (basic) headers.Authorization = basicClientAuth(config.clientId, config.clientSecret);
  const body = new URLSearchParams(
    basic ? params : { ...params, client_id: config.clientId, client_secret: config.clientSecret },
  );
  return fetch(config.tokenUrl, { method: 'POST', headers, body, signal });
}

/**
 * Read a 2xx token-endpoint reply. JSON normally; a form-encoded body is
 * read too, for a provider that ignores Accept. Some providers (GitHub)
 * answer an error with 200 and an `error` field: that is thrown as the same
 * OAuthError a 4xx would give, so its code reaches the caller's
 * classification instead of reading as a grant with no access token.
 */
export async function readTokenReply(
  config: ProviderConfig,
  response: Response,
  operation: string,
): Promise<Record<string, unknown>> {
  const text = await response.text();
  let data: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>;
  } catch {
    if ((response.headers.get('content-type') ?? '').includes('application/x-www-form-urlencoded')) {
      const form: Record<string, unknown> = Object.fromEntries(new URLSearchParams(text));
      // Form values are strings; the lifetimes are numbers in JSON.
      for (const k of ['expires_in', 'refresh_token_expires_in']) {
        if (typeof form[k] === 'string' && /^\d+$/.test(form[k] as string)) form[k] = Number(form[k]);
      }
      data = form;
    }
  }
  if (data && typeof data.error === 'string' && data.error) {
    const info = classifyOAuthError(config.provider, response.status, JSON.stringify(data));
    throw new OAuthError(
      config.provider,
      info.terminal,
      info.reason,
      response.status,
      describeOAuthFailure(config.provider, operation, response.status, info),
      info.errorCode,
    );
  }
  return data ?? {};
}

/** The reply's top-level fields other than the tokens themselves, for reading who signed in. */
export function nonSecretFields(data: Record<string, unknown>): Record<string, unknown> {
  const { access_token: _a, refresh_token: _r, id_token: _i, ...rest } = data;
  return rest;
}
