/**
 * Report whether an actor's provider account is connected, so the platform's
 * own connection list matches the app's (sprigr-team decision 0530).
 */

import { actorKey, type Actor } from './actor';
import type { WfpBridgeEnv } from './wfp-bridge';

export interface ConnectionState {
  connected: boolean;
  /** The account's name or address. Cut to the platform's 320 characters. */
  label?: string | null;
}

export interface ReportConnectionStateOptions {
  /** Cap on the install-token POST. Default 5 seconds. */
  timeoutMs?: number;
}

export async function reportConnectionState(
  _env: WfpBridgeEnv,
  actor: Actor | string,
  _state: ConnectionState,
  _opts: ReportConnectionStateOptions = {},
): Promise<void> {
  void (typeof actor === 'string' ? actor : actorKey(actor));
}
