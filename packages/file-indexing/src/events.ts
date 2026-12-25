/**
 * File change events on the platform event bus:
 * `<prefix>.file.created`, `<prefix>.file.updated`, `<prefix>.file.deleted`.
 *
 * Emission stays BEST-EFFORT per event (an event that could not be sent is
 * counted in `failed`, logged, and the pass goes on; the index is the source
 * of truth), but it is no longer CAPPED.
 * Both apps used to emit the first 50 events of a run and drop the rest with
 * a warning while the cursor moved past them, so a workflow on file.* never
 * heard about the 51st change (sprigr-apps#2521). Now every event is emitted,
 * a few at a time, inside EMIT_BUDGET_MS; if that slice runs out, the events
 * not yet attempted are reported back by page so the indexer holds the cursor
 * at the first page it could not announce, and the next pass re-walks and
 * emits from there.
 *
 * Ordering: pages go out in order, but the events within one page are sent
 * DEFAULT_FETCH_CONCURRENCY at a time, so their order is not guaranteed.
 *
 * A `file.deleted` claim (adapter.claimDeletedEvent) is taken right before its
 * emit and given back (releaseDeletedEvent) when the event could not be sent,
 * so a deletion is never latched without having been announced.
 *
 * The answer decides, not only a throw (#467): the platform answers a failed
 * queue write with HTTP 200 and `queued: false`. That, a 5xx, a 408, a 429, a
 * timeout and a network error may pass, so the event is tried again up to
 * twice, inside the slice. Any other 4xx is a refusal and is not repeated.
 * All tries of one event carry one dedupId, so the platform drops a repeat of
 * a try that did get through. An event that still fails is not sent later: the cursor
 * moves on, because holding it on an event that always fails would stop
 * indexing for good.
 */

import type { Deadline } from '@sprigr/apps-fetch-budget';
import { DEFAULT_FETCH_CONCURRENCY, deadlinePassed, mapWithConcurrency, remainingBudgetMs } from './tick-budget';
import type { FileIndexingEnv } from './types';

export interface FileEvent {
  name: string;
  payload: Record<string, unknown>;
  /** Index of the walk page the event came from (cursor-hold granularity). */
  page: number;
  /** For deletions: the objectID to claim before emitting. */
  claimObjectID?: string;
}

export interface EmitOutcome {
  emitted: number;
  /** Refused, or not sent after the repeats. Each one is logged. */
  failed: number;
  suppressed: number;
  /** Page of the first event NOT attempted because the slice ran out, or null. */
  firstUnattemptedPage: number | null;
}

export function fileEventNames(prefix: string): { created: string; updated: string; deleted: string } {
  return {
    created: `${prefix}.file.created`,
    updated: `${prefix}.file.updated`,
    deleted: `${prefix}.file.deleted`,
  };
}

/** The wait before each repeat of a failed emit, so also how many there are.
 *  Over a second each: the platform can miss a repeated dedupId sooner than
 *  that, and a try that ended in a 5xx or a timeout may have been queued. */
const REPEAT_WAITS_MS = [1_500, 1_500];
/** No repeat starts later than this after an event's first try, so one slow
 *  event cannot use up the slice (EMIT_BUDGET_MS). */
const REPEAT_WINDOW_MS = 10_000;

interface EmitFailure {
  reason: string;
  /** False for a refusal: the same event would be refused again. */
  mayPass: boolean;
}

/** The platform's injected emit throws an error with the HTTP status only in
 *  its message (`... failed: 400 event_not_declared`); the app-sdk's fallback
 *  also sets `status`. Neither means no answer came: timeout or network. */
function thrownFailure(err: unknown): EmitFailure {
  const reason = err instanceof Error ? err.message : String(err);
  const field = (err as { status?: unknown } | null | undefined)?.status;
  const status = typeof field === 'number' ? field : Number(/ failed: (\d{3})\b/.exec(reason)?.[1] ?? 0);
  const refused = status >= 400 && status < 500 && status !== 408 && status !== 429;
  return { reason, mayPass: !refused };
}

/** Only an explicit `queued: false` or `ok: false` is a failure. An older
 *  wrapper answers without `queued`, and `settled` (`no_recipients`,
 *  `deduped`) comes with `queued: true`. */
function answeredFailure(answer: unknown): EmitFailure | null {
  const a = answer as { ok?: unknown; queued?: unknown; error?: unknown } | null | undefined;
  if (a?.queued !== false && a?.ok !== false) return null;
  return { reason: `not queued${a.error ? `: ${String(a.error)}` : ''}`, mayPass: true };
}

/** Send one event, repeating a failure that may pass. Null when it was sent,
 *  else why not. */
async function sendEvent(
  emit: NonNullable<NonNullable<FileIndexingEnv['SPRIGR']>['emit']>,
  ev: FileEvent,
  opts: { deadline?: Deadline; now: () => number; sleep: (ms: number) => Promise<void> },
): Promise<string | null> {
  // New for every event, never built from the file: the platform drops a
  // second emit with the same id for 48 h, and a file can change twice, or be
  // deleted, restored and deleted again, within that time.
  const dedupId = crypto.randomUUID();
  const windowEnd: Deadline = { at: opts.now() + REPEAT_WINDOW_MS };
  const timeLeft = () => Math.min(remainingBudgetMs(opts.deadline, opts.now), remainingBudgetMs(windowEnd, opts.now));
  for (let tries = 1; ; tries++) {
    let failure: EmitFailure | null;
    try {
      failure = answeredFailure(await emit(ev.name, ev.payload, { dedupId }));
    } catch (err) {
      failure = thrownFailure(err);
    }
    if (!failure) return null;
    const reason = `${failure.reason} (tries: ${tries})`;
    const wait = REPEAT_WAITS_MS[tries - 1];
    if (!failure.mayPass || wait === undefined || timeLeft() <= wait) return reason;
    await opts.sleep(wait);
    if (timeLeft() <= 0) return reason;
  }
}

/**
 * Emit events in page order, each page's events a few at a time, checking the
 * slice between pages and before each repeat. Never throws.
 */
export async function emitFileEvents(
  env: FileIndexingEnv,
  events: FileEvent[],
  opts: {
    deadline?: Deadline;
    now?: () => number;
    /** The wait before a repeat; tests replace it. */
    sleep?: (ms: number) => Promise<void>;
    concurrency?: number;
    label?: string;
    claim?: (objectID: string) => Promise<boolean>;
    release?: (objectID: string) => Promise<void>;
  } = {},
): Promise<EmitOutcome> {
  const out: EmitOutcome = { emitted: 0, failed: 0, suppressed: 0, firstUnattemptedPage: null };
  if (events.length === 0) return out;
  const emit = env.SPRIGR?.emit;
  if (!emit) return out;
  const label = opts.label ?? '[file-indexing]';
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pages = [...new Set(events.map((e) => e.page))].sort((a, b) => a - b);
  for (const page of pages) {
    if (deadlinePassed(opts.deadline, now)) {
      out.firstUnattemptedPage = page;
      break;
    }
    const batch = events.filter((e) => e.page === page);
    await mapWithConcurrency(batch, opts.concurrency ?? DEFAULT_FETCH_CONCURRENCY, async (ev) => {
      if (ev.claimObjectID && opts.claim) {
        // Fail OPEN on a latch error: a missed notification is worse than a duplicate.
        const first = await opts.claim(ev.claimObjectID).catch(() => true);
        if (!first) {
          out.suppressed++;
          return;
        }
      }
      const failure = await sendEvent(emit, ev, { deadline: opts.deadline, now, sleep });
      if (failure === null) {
        out.emitted++;
        return;
      }
      out.failed++;
      console.warn(`${label} emit ${ev.name} failed (event skipped, sync unaffected):`, failure);
      if (ev.claimObjectID && opts.release) await opts.release(ev.claimObjectID).catch(() => {});
    });
  }
  if (out.firstUnattemptedPage !== null) {
    const left = events.filter((e) => e.page >= out.firstUnattemptedPage!).length;
    console.warn(
      `${label} event emission stopped at its budget with ${left} event(s) from page ${out.firstUnattemptedPage} on not yet emitted; the cursor holds there`,
    );
  }
  return out;
}
