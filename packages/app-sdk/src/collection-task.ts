/**
 * Wait for a queued collections ingest to land (sprigr/sprigr-app-kit#358).
 *
 * A collections ingest the engine queued answers `queued: true` plus a
 * `task_id` (sprigr/sprigr-team#18014). The rows are not readable until the
 * engine applies the task, so an app that reads straight after the ingest can
 * see none of them. The platform's `task_status` op says where the task is:
 *
 *   POST ${SPRIGR_PLATFORM_BASE}/internal/wfp/collections/task_status
 *   Authorization: Bearer ${SPRIGR_INSTALL_TOKEN}
 *   { collection, task_id }
 *
 * It answers `{ collection, task_id, status, error?, queue_lag_seconds? }`:
 *   - `published`: the rows are stored.
 *   - `failed`: the engine gave up on the write; `error` says why. The rows
 *     are not stored.
 *   - `pending`: not applied yet; `queue_lag_seconds` when the engine reports
 *     it. Also the answer for an expired task (the engine keeps a status for
 *     24 hours), a wrong `task_id`, and a status the engine failed to record
 *     (sprigr/sprigr-search#1304). It never turns into "unknown".
 * Errors: 400 without `task_id`, 404 for a collection the install did not
 * define, 503 `task_status_unavailable` (retryable, with Retry-After) when the
 * engine read fails.
 *
 * The injected `env.SPRIGR.collections` has no `taskStatus` yet, so these go
 * over the install-token bridge, which works from any app context.
 */

import { describeMissingBridge, installTokenPost, resolveInstallBridge } from './wfp-bridge';
import type { WfpBridgeEnv } from './wfp-bridge';

export type CollectionTaskStatus = 'published' | 'failed' | 'pending';

/** The `task_status` op's answer, returned unchanged. */
export interface CollectionTaskStatusReply {
  collection: string;
  task_id: string;
  status: CollectionTaskStatus;
  /** Why the engine gave up, on `failed`. */
  error?: string;
  /** How far behind the engine's queue is, on `pending` when it reports it. */
  queue_lag_seconds?: number;
}

/**
 * The fields a queued ingest adds to its answer. Intersect it with your own
 * ingest result type until `env.SPRIGR` is typed in the SDK:
 *
 *   const r = (await env.SPRIGR.collections.ingest(args)) as MyIngestResult & CollectionIngestQueued;
 *   if (r.queued && r.task_id) await waitForCollectionTask(env, { collection, task_id: r.task_id, timeoutMs: 20_000 });
 */
export interface CollectionIngestQueued {
  queued?: boolean;
  task_id?: string;
}

export interface CollectionTaskArgs {
  collection: string;
  task_id: string;
}

export interface CollectionTaskStatusOptions {
  /** Ceiling on the platform call. None by default, like `installTokenPost`. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface WaitForCollectionTaskArgs extends CollectionTaskArgs {
  /** How long to wait in total. Required; capped at `MAX_TASK_WAIT_MS`. */
  timeoutMs: number;
  /** Gap between polls. Defaults to 2000, never below 500. */
  intervalMs?: number;
  signal?: AbortSignal;
}

/** A settled reply, or `pending` with `timed_out: true` at the deadline. */
export type CollectionTaskWaitResult =
  | CollectionTaskStatusReply
  | { collection: string; task_id: string; status: 'pending'; timed_out: true };

/** Longest wait: a Worker request must not be held open for longer. */
export const MAX_TASK_WAIT_MS = 60_000;
export const DEFAULT_TASK_POLL_INTERVAL_MS = 2_000;
export const MIN_TASK_POLL_INTERVAL_MS = 500;

function requireNonEmpty(value: unknown, name: string): void {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`collections.task_status: ${name} must be a non-empty string`);
  }
}

/**
 * Ask once where a queued ingest is. Returns the platform's answer unchanged.
 * A non-2xx throws exactly as `installTokenPost` does, with `.status`,
 * `.error` and `.retryAfterSeconds` on the `Error`. Throws before sending
 * when `collection` or `task_id` is empty, or when the install-token bridge
 * is not bound.
 *
 * `pending` also covers an expired (24 h), wrong or unrecorded task, so it
 * never proves the rows are missing: count the collection's rows to decide.
 */
export async function collectionTaskStatus(
  env: WfpBridgeEnv,
  args: CollectionTaskArgs,
  opts?: CollectionTaskStatusOptions,
): Promise<CollectionTaskStatusReply> {
  requireNonEmpty(args?.collection, 'collection');
  requireNonEmpty(args?.task_id, 'task_id');
  const bridge = resolveInstallBridge(env);
  if (!bridge) throw new Error(describeMissingBridge(env));
  return (await installTokenPost(
    bridge,
    '/internal/wfp/collections/task_status',
    { collection: args.collection, task_id: args.task_id },
    { label: 'collections.task_status', timeoutMs: opts?.timeoutMs, signal: opts?.signal },
  )) as unknown as CollectionTaskStatusReply;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortReason(signal));
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal as AbortSignal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Poll `collectionTaskStatus` until the task is `published` or `failed`, and
 * return that reply. Never throws on `pending`: at the deadline it returns
 * `{ collection, task_id, status: 'pending', timed_out: true }`.
 *
 * After a timeout (or any `pending`), count the collection's rows before
 * concluding anything: `pending` is also the answer for an expired task (the
 * engine keeps a status for 24 hours), a wrong `task_id`, and a status the
 * engine failed to record (sprigr/sprigr-search#1304), so the rows may well
 * be stored.
 *
 * A 503 (`task_status_unavailable`) counts as pending: it waits the reply's
 * Retry-After (capped by the time left) and keeps polling. Any other error
 * (400, 404, a missing bridge, an aborted `signal`) throws at once.
 * `timeoutMs` is required and capped at 60 s so a Worker request is never
 * held open; `intervalMs` defaults to 2000 and is never below 500.
 */
export async function waitForCollectionTask(
  env: WfpBridgeEnv,
  args: WaitForCollectionTaskArgs,
): Promise<CollectionTaskWaitResult> {
  requireNonEmpty(args?.collection, 'collection');
  requireNonEmpty(args?.task_id, 'task_id');
  const { collection, task_id, signal } = args;
  if (typeof args.timeoutMs !== 'number' || !Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0) {
    throw new TypeError('collections.task_status: timeoutMs must be a positive number');
  }
  const timeoutMs = Math.min(args.timeoutMs, MAX_TASK_WAIT_MS);
  const intervalMs = Math.max(
    typeof args.intervalMs === 'number' && Number.isFinite(args.intervalMs)
      ? args.intervalMs
      : DEFAULT_TASK_POLL_INTERVAL_MS,
    MIN_TASK_POLL_INTERVAL_MS,
  );
  const timedOut = { collection, task_id, status: 'pending' as const, timed_out: true as const };
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    if (signal?.aborted) throw abortReason(signal);
    let waitMs = intervalMs;
    try {
      const reply = await collectionTaskStatus(
        env,
        { collection, task_id },
        { timeoutMs: Math.max(deadline - Date.now(), 1), signal },
      );
      if (reply.status === 'published' || reply.status === 'failed') return reply;
    } catch (err) {
      if (signal?.aborted) throw err;
      const e = err as { name?: unknown; status?: unknown; retryAfterSeconds?: unknown };
      if (e?.status === 503) {
        if (typeof e.retryAfterSeconds === 'number') {
          waitMs = Math.max(e.retryAfterSeconds * 1000, MIN_TASK_POLL_INTERVAL_MS);
        }
      } else if (e?.name === 'AbortError' && e.status === undefined && Date.now() >= deadline) {
        // The per-call ceiling (the time left) cut the request off.
        return timedOut;
      } else {
        throw err;
      }
    }
    const left = deadline - Date.now();
    if (left <= 0) return timedOut;
    await sleep(Math.min(waitMs, left), signal);
    if (Date.now() >= deadline) return timedOut;
  }
}
