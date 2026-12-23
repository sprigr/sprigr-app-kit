/**
 * Report whether an actor's provider account is connected, so the platform's
 * own connection list matches the app's (sprigr-team decision 0530).
 */

import { actorKey, type Actor } from './actor';
import type { SprigrConnectApi } from './connection-lost';
import { installTokenPost, resolveInstallBridge, type WfpBridgeEnv } from './wfp-bridge';

export interface ConnectionState {
  connected: boolean;
  /** The account's name or address. Cut to the platform's 320 characters. */
  label?: string | null;
}

export interface ReportConnectionStateOptions {
  /** Cap on the install-token POST. Default 5 seconds. */
  timeoutMs?: number;
}

/** The platform refuses a longer label. */
const LABEL_MAX = 320;

/**
 * Tell the platform an actor's connection state. `actor` is an `Actor` or a
 * ready `u:` / `a:` key. Uses `env.SPRIGR.connect.reportState` when it is
 * injected, else the install-token POST. Never throws: a failed report must
 * not fail the connect, disconnect or refresh it follows. The warning leaves
 * the actor out, because the key holds a person's id.
 */
export async function reportConnectionState(
  env: WfpBridgeEnv,
  actor: Actor | string,
  state: ConnectionState,
  opts: ReportConnectionStateOptions = {},
): Promise<void> {
  try {
    const key = typeof actor === 'string' ? actor : actorKey(actor);
    if (!key) {
      console.warn('[connect-state] no actor to report for; nothing was sent');
      return;
    }
    const body: ConnectionState = { connected: state.connected };
    if (state.label !== undefined) body.label = state.label === null ? null : state.label.slice(0, LABEL_MAX);

    const connect = (env.SPRIGR as { connect?: Partial<SprigrConnectApi> } | undefined)?.connect;
    if (typeof connect?.reportState === 'function') {
      await connect.reportState(key, body);
      return;
    }
    const bridge = resolveInstallBridge(env);
    if (!bridge) {
      console.warn('[connect-state] SPRIGR_PLATFORM_BASE / SPRIGR_INSTALL_TOKEN are not bound; the state was not reported');
      return;
    }
    await installTokenPost(bridge, '/internal/wfp/connect/state', { actor_key: key, ...body }, {
      label: 'connect state',
      timeoutMs: opts.timeoutMs ?? 5_000,
    });
  } catch (err) {
    console.warn('[connect-state] report failed:', err instanceof Error ? err.message : err);
  }
}
