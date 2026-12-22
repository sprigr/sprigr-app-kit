/**
 * Report an actor whose provider grant is gone for good, so the platform asks
 * a person to reconnect (sprigr/sprigr-team#6149, decision 0388).
 *
 * The platform route takes only the actor key. Who is told, and the words,
 * are the platform's: the person who connected while they are an active
 * member, else the company's admins, with its own reconnect push and email.
 * It sends at most one notice per install and actor per day, so reporting on
 * every failed sync tick is fine.
 */

import { installTokenPost, resolveInstallBridge, type WfpBridgeEnv } from './wfp-bridge';

const REPORT_TIMEOUT_MS = 5_000;

/**
 * True for an `OAuthError` from `@sprigr/apps-oauth-utils` that the provider
 * marked terminal: the grant itself was refused (revoked, expired), not a
 * network error, a 5xx or a refresh race. Matched by name, not instanceof, so
 * a second copy of oauth-utils in the bundle still matches.
 */
export function isConnectionLostError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.name === 'OAuthError' &&
    (err as { terminal?: unknown }).terminal === true &&
    !isAppCredentialsRejectedError(err)
  );
}

/**
 * True for an `OAuthError` refusing the app's own OAuth client
 * (`invalid_client`, `unauthorized_client`; sprigr/sprigr-app-kit#353). No
 * person's reconnect fixes it, so it is never reported as connection-lost.
 */
export function isAppCredentialsRejectedError(err: unknown): boolean {
  if (!(err instanceof Error) || err.name !== 'OAuthError') return false;
  const code = (err as { errorCode?: unknown }).errorCode;
  return code === 'invalid_client' || code === 'unauthorized_client';
}

/**
 * Tell the platform that `actorKey` (`u:<platform user id>` or `a:<agent id>`)
 * lost its connection. Never throws: a failed report must not mask the
 * original error. Resolves true when the platform accepted it.
 */
export async function reportConnectionLost(env: WfpBridgeEnv, actorKey: string): Promise<boolean> {
  const bridge = resolveInstallBridge(env);
  if (!bridge) {
    console.warn('[connection-lost] SPRIGR_PLATFORM_BASE / SPRIGR_INSTALL_TOKEN are not bound; nobody will be asked to reconnect');
    return false;
  }
  try {
    await installTokenPost(bridge, '/internal/wfp/connection-lost', { actor_key: actorKey }, {
      label: 'connection lost',
      timeoutMs: REPORT_TIMEOUT_MS,
    });
    return true;
  } catch (err) {
    console.warn(`[connection-lost] report for ${actorKey} failed:`, err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * `env.SPRIGR.connect`: tell the platform an actor's connection works again,
 * so it lifts the trigger hold it placed on that actor after a 412 with
 * `scope: 'actor'` (sprigr-team decision 0404). The platform route
 * (`POST /internal/wfp/connection-restored`) and this method exist
 * (sprigr-team#15328). Apps call `reportConnectionRestored` rather than this
 * directly.
 *
 * Like every `connect` verb it throws on a failed call rather than resolving
 * `ok: false`; `cleared` is false when no hold was open for that actor.
 */
export interface SprigrConnectApi {
  restored(actorKey: string): Promise<{ ok: true; cleared: boolean }>;
  /** Absent on a platform from before decision 0530. Call `reportConnectionState` instead. */
  reportState?(actorKey: string, state: { connected: boolean; label?: string | null }): Promise<unknown>;
}

/**
 * Tell the platform that `actorKey` connected again, so it lifts that actor's
 * trigger hold at once instead of at the next probe run, up to 6 hours later
 * (sprigr/sprigr-team#17763). Call it from the OAuth callback once the new
 * grant is stored.
 *
 * Uses the injected `env.SPRIGR.connect.restored` when it is there, else the
 * install-token POST, so it also works where no host object is injected.
 * Never throws: a failed report must not fail the reconnect. Resolves true
 * when the platform accepted it, whether or not a hold was open.
 */
export async function reportConnectionRestored(env: WfpBridgeEnv, actorKey: string): Promise<boolean> {
  const connect = (env.SPRIGR as { connect?: Partial<SprigrConnectApi> } | undefined)?.connect;
  if (typeof connect?.restored === 'function') {
    // Why no HTTP retry on a throw: the platform answers the binding and the
    // POST the same, and a retry after a timeout could send it twice.
    try {
      await connect.restored(actorKey);
      return true;
    } catch (err) {
      console.warn(`[connection-restored] report for ${actorKey} failed:`, err instanceof Error ? err.message : err);
      return false;
    }
  }
  const bridge = resolveInstallBridge(env);
  if (!bridge) {
    console.warn('[connection-restored] SPRIGR_PLATFORM_BASE / SPRIGR_INSTALL_TOKEN are not bound; the hold lifts at the next probe');
    return false;
  }
  try {
    await installTokenPost(bridge, '/internal/wfp/connection-restored', { actor_key: actorKey }, {
      label: 'connection restored',
      timeoutMs: REPORT_TIMEOUT_MS,
    });
    return true;
  } catch (err) {
    console.warn(`[connection-restored] report for ${actorKey} failed:`, err instanceof Error ? err.message : err);
    return false;
  }
}
