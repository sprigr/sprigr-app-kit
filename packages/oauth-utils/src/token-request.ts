/**
 * @sprigr/apps-oauth-utils: one POST to a token endpoint, with the client
 * authenticated the way the provider wants.
 */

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
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (basic) headers.Authorization = basicClientAuth(config.clientId, config.clientSecret);
  const body = new URLSearchParams(
    basic ? params : { ...params, client_id: config.clientId, client_secret: config.clientSecret },
  );
  return fetch(config.tokenUrl, { method: 'POST', headers, body, signal });
}

/** The reply's fields other than the tokens themselves, for reading who signed in. */
export function nonSecretFields(data: Record<string, unknown>): Record<string, unknown> {
  const { access_token: _a, refresh_token: _r, id_token: _i, ...rest } = data;
  return rest;
}
