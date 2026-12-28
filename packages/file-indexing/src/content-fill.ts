/**
 * Content fills (sprigr-apps#2702): files a pass imported WITHOUT their text.
 *
 * A pass stops fetching content at its deadline, after MAX_EXTRACTIONS_PER_RUN
 * binaries, and for a drive that answered 429. Before 0.1.2 those files were
 * imported metadata-only, the cursor moved past them, and nothing came back
 * for them until they next changed: a 300-file burst into Dropbox left 215
 * files searchable by name only, with the status still `ok`, and agents then
 * told users the text did not exist.
 *
 * Now each such file is recorded in the app's existing pending-extraction
 * table (no migration) under a content-fill token, `content-fill:<walkKey>`,
 * so the rows belong to the scope that can fetch them. Every rule the package
 * already applies to that table holds for them: a walk that imports the file
 * WITH text drops the row, a walk that re-imports it without text refreshes
 * the stored record (new revision, name, path and principals), a deleted file
 * forgets its row, and the reconcile and the disconnect purge remove them.
 *
 * The drain runs at the end of every indexing pass of the same scope, inside
 * whatever is left of the pass deadline and its own slice
 * (CONTENT_FILL_BUDGET_MS, or IDLE_CONTENT_FILL_BUDGET_MS on a pass whose walk
 * fetched no content), so it never makes a pass longer than its deadline.
 * 0.1.2 filled one row at a time, about 13 rows per 15 s slice on Dropbox, so
 * a 300-file burst took hours to become searchable by its text
 * (sprigr-apps#2725); 0.1.3 works on CONTENT_FILL_CONCURRENCY rows at once.
 * Per row it re-reads the file when the adapter has `refetchEntry`
 * (a vanished file is dropped; the row is re-stamped from the current entry,
 * so text never lands under principals the file no longer has), fetches the
 * text the same way the walk does, and imports the row through the validated
 * withAcl path. The cursor is never touched: the cursor may advance, and this
 * queue carries the gap.
 */

import type { Deadline } from '@sprigr/apps-fetch-budget';
import {
  MAX_EXTRACTIONS_PER_RUN,
  contentKindFor,
  fetchObjectContent,
  type ExtractionBudget,
} from './content';
import { importFileObjects, partitionValidObjects } from './import';
import { stampEntries } from './stamp';
import { KnownFiles } from './text-known';
import { MIN_ITEM_BUDGET_MS, remainingBudgetMs } from './tick-budget';
import { writePastFailures } from './write-past-failures';
import type {
  FileIndexingContext,
  FileIndexingScope,
  FileIndexingStore,
  FileSourceAdapter,
  IndexedFileObject,
  PendingExtractionRow,
} from './types';

/** Marks a pending row as a content fill, not a platform extraction job. */
export const CONTENT_FILL_TOKEN_PREFIX = 'content-fill:';

/** The content-fill drain's own slice on a pass whose walk had content work
 *  of its own. The pass deadline still bounds it: the drain starts no row
 *  once either is spent. On a pass with a backlog the walk also stops its own
 *  content fetches this long before the pass deadline (0.1.3), so a busy walk
 *  can no longer leave the drain nothing. */
export const CONTENT_FILL_BUDGET_MS = 15_000;

/** 0.1.3 (sprigr-apps#2725): the drain's slice on a pass with a deadline whose
 *  walk started no content fetch (nothing changed, or only metadata). Still
 *  bounded by the pass deadline, so it never runs a pass longer. */
export const IDLE_CONTENT_FILL_BUDGET_MS = 45_000;

/** 0.1.3 (sprigr-apps#2725): rows the drain works on at once. Each row is
 *  about three source calls (re-read, permissions, download), so 4 rows is
 *  about 12 calls in flight at most; a 429 stops new rows on its key. */
export const CONTENT_FILL_CONCURRENCY = 4;

/** sprigr-team#13478: binaries an idle drain may extract in one pass, in
 *  place of MAX_EXTRACTIONS_PER_RUN. A binary row cost about 6.7 s on LSR's
 *  Dropbox (2026-11-04: re-read 0.5 s, download 0.7 s, stage 1.6 s, extract
 *  3.8 s), so 16 at 4 in flight is about 27 s of the 45 s idle slice, and
 *  about 40 s at the slowest calls measured. The slice still stops new rows. */
export const IDLE_CONTENT_FILL_MAX_BINARIES = 16;

/** sprigr-team#13478: rows an idle drain works on at once. Binaries are the
 *  slow part (8 to 12 s a row on LSR's Dropbox), so at 4 one account's 16 used
 *  the pass and a second account filled none. */
export const IDLE_CONTENT_FILL_CONCURRENCY = 8;

/** sprigr-team#13478: binary bytes in flight at once, from each row's recorded
 *  size. A download without a content-length buffers whole in the 128 MB
 *  isolate, and 8 rows near the 16 MB inline ceiling would fill it. A row over
 *  the cap still starts when no other binary is in flight. */
export const MAX_BINARY_BYTES_IN_FLIGHT = 48 * 1024 * 1024;

/** sprigr-team#13478: with a pass deadline and no reserve from the caller, a
 *  binary row is not started with less than this left. One still in flight at
 *  the deadline loses its index write, so its extraction is thrown away. */
export const DEFAULT_FILL_BINARY_START_RESERVE_MS = 12_000;

/** Rows one pass's drain reads (and at most fills). 100 before 0.1.3. */
export const MAX_CONTENT_FILLS_PER_PASS = 200;

/** Filled rows per `data.import` call of the drain (0.1.3): the most one
 *  0.1.2 drain sent in its single call. */
export const CONTENT_FILL_IMPORT_CHUNK = 100;

/** Failed fetches after which a fill is dropped and the file stays
 *  metadata-only until it next changes (logged). */
export const MAX_CONTENT_FILL_ATTEMPTS = 5;

/** 0.2.16: how long a main-walk binary waits after its first failed try from
 *  the queue; doubled after each further one. Five tries then span at least
 *  two and a half hours, so a source that is down for an hour neither uses
 *  them up nor sends the same file over and over. */
export const FAILED_BINARY_RETRY_WAIT_MS = 10 * 60_000;

/** The token every content-fill row of one scope carries. */
export function contentFillToken(walkKey: string): string {
  return `${CONTENT_FILL_TOKEN_PREFIX}${walkKey}`;
}

export function isContentFillToken(token: unknown): boolean {
  return typeof token === 'string' && token.startsWith(CONTENT_FILL_TOKEN_PREFIX);
}

/**
 * What a waiting row (a fill or a job) of an extra scope's file carries in
 * `format` (0.2.15). Nothing lists such a file as new again, so a row that
 * ends without its text must be retried or the file's version forgotten. The
 * walk's refresh of a row leaves `format` alone.
 */
export interface RelistedRow {
  walkKey: string;
  scopeId: string;
  mime: string;
  /** Extraction jobs of this version that ended without text. */
  jobFailures: number;
}

const RELISTED_FORMAT_PREFIX = 'relisted:';

export function relistedFormat(r: RelistedRow): string {
  return RELISTED_FORMAT_PREFIX + JSON.stringify([r.walkKey, r.scopeId, r.mime, r.jobFailures]);
}

/** Null for every other row's `format`. */
export function parseRelistedFormat(format: string): RelistedRow | null {
  if (!format.startsWith(RELISTED_FORMAT_PREFIX)) return null;
  const [walkKey, scopeId, mime, jobFailures] = JSON.parse(format.slice(RELISTED_FORMAT_PREFIX.length)) as [string, string, string, number];
  return { walkKey, scopeId, mime, jobFailures };
}

/** Whether a store can hold and drain content fills. */
export function storeSupportsContentFills(store: FileIndexingStore): boolean {
  return typeof store.listPendingContentFills === 'function';
}

/**
 * Record files for a later content fill. A file that already has a pending
 * row that is NOT a content fill (a platform extraction job, an app's own
 * queue such as Dropbox's Riviera rows) is left alone: that job is already
 * getting its text, and overwriting the token would lose it. Those files come
 * back in `left`: the job may be for an older version. Never throws: a write
 * failure comes back in `error`.
 */
export async function recordContentFills(
  store: FileIndexingStore,
  ctx: Pick<FileIndexingContext, 'walkKey'>,
  items: Array<{ object: IndexedFileObject; mime: string }>,
  opts: {
    label?: string;
    /** The extra scope that lists these files (0.2.15), see RelistedRow. */
    relistedScope?: string;
  } = {},
): Promise<{ recorded: number; left?: string[]; error?: string }> {
  const label = opts.label ?? '[file-indexing]';
  if (items.length === 0) return { recorded: 0 };
  if (!storeSupportsContentFills(store)) {
    console.warn(
      `${label} ${items.length} file(s) import without their text and cannot be queued for a content fill: the store has no content-fill methods (createD1FileIndexingStore has them)`,
    );
    return { recorded: 0 };
  }
  if (!ctx.walkKey) return { recorded: 0, error: 'no walk key for this scope' };
  const walkKey = ctx.walkKey;
  const token = contentFillToken(walkKey);
  const scopeId = opts.relistedScope;
  try {
    // Later occurrences win, as they do in the import.
    const latest = new Map<string, { object: IndexedFileObject; mime: string }>();
    for (const it of items) latest.set(it.object.objectID, it);
    const existing = await store.listPendingExtractionsFor([...latest.keys()]);
    let unchanged = 0;
    const known = new Map<string, (typeof existing)[number]>();
    const left: string[] = [];
    for (const row of existing) {
      if (!isContentFillToken(row.job_token)) {
        latest.delete(row.object_id);
        left.push(row.object_id);
      } else if (row.job_token === token) known.set(row.object_id, row);
    }
    const rows: Array<{ objectId: string; jobToken: string; recordJson: string; format: string }> = [];
    for (const { object, mime } of latest.values()) {
      const recordJson = JSON.stringify(object);
      // Already queued with this very record (a re-listed scope defers the
      // same tail every pass): no write, D1 bills every row written.
      const queued = known.get(object.objectID);
      // An extra scope's row queued before 0.2.15 is written once more, to say so.
      const marked = scopeId === undefined || queued?.format === undefined || parseRelistedFormat(queued.format) !== null;
      if (queued?.record_json === recordJson && marked) {
        unchanged++;
        continue;
      }
      const format = scopeId === undefined ? mime : relistedFormat({ walkKey, scopeId, mime, jobFailures: 0 });
      rows.push({ objectId: object.objectID, jobToken: token, recordJson, format });
    }
    if (rows.length > 0) {
      if (store.upsertPendingContentFills) await store.upsertPendingContentFills(rows);
      else for (const row of rows) await store.upsertPendingExtraction(row);
    }
    return { recorded: rows.length + unchanged, ...(left.length > 0 ? { left } : {}) };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(`${label} recording ${items.length} content fill(s) failed: ${detail}`);
    return { recorded: 0, error: detail };
  }
}

/**
 * Files of this scope waiting for their text: searchable by name only until
 * the drain fills them. Null when the store cannot count them.
 */
export async function countPendingContentFills(
  store: FileIndexingStore,
  scope: FileIndexingScope,
): Promise<number | null> {
  if (!store.countPendingContentFills) return null;
  const walkKey = store.walkKey(scope);
  if (!walkKey) return 0;
  return store.countPendingContentFills(contentFillToken(walkKey));
}

/**
 * What a status tool should say about a content backlog, or null when there
 * is none. Written for the agent reading the status: on sprigr-apps#2702 an
 * agent searched the index, found nothing, saw "ok" and told the user the
 * text did not exist.
 */
export function describeContentPending(count: number | null | undefined): string | null {
  if (!count || count <= 0) return null;
  const head =
    count === 1
      ? '1 file is searchable by name only until its text is processed'
      : `${count} files are searchable by name only until their text is processed`;
  return `${head}; a search by what a file says can miss it until then, so read the file itself before saying its text does not exist.`;
}

export interface ContentFillOptions {
  /** The pass deadline. No row starts once it, or the drain's own slice, is spent. */
  deadline?: Deadline;
  /** The drain's own slice (default CONTENT_FILL_BUDGET_MS). */
  budgetMs?: number;
  /** Rows read per drain (default MAX_CONTENT_FILLS_PER_PASS). */
  maxFills?: number;
  /** Rows in flight at once (default CONTENT_FILL_CONCURRENCY; at least 1). */
  concurrency?: number;
  /** Least time left to START a row (default MIN_ITEM_BUDGET_MS; never below 1). */
  minItemMs?: number;
  /** The pass's extraction counter, so the binary cap stays per pass. */
  budget?: ExtractionBudget;
  /** Throttle keys that answered 429 this pass; they are not asked again. */
  throttled?: Set<string>;
  label?: string;
  /** Binaries this drain may extract, counted on `budget` with the walk's
   *  (default MAX_EXTRACTIONS_PER_RUN). */
  maxBinaries?: number;
  /** 0.1.4 (sprigr-team#10300): a binary row is not STARTED with less than
   *  this left before the pass `deadline`; it stays waiting (no attempt is
   *  spent) for a pass with room. Default with a `deadline`:
   *  DEFAULT_FILL_BINARY_START_RESERVE_MS. */
  binaryStartReserveMs?: number;
  /** Binary bytes in flight at once (default MAX_BINARY_BYTES_IN_FLIGHT). */
  maxBinaryBytesInFlight?: number;
}

export interface ContentFillOutcome {
  /** Rows read from the queue. */
  considered: number;
  /** Rows whose text was imported. */
  filled: number;
  /** Rows turned into a durable platform extraction job (pptx, very large). */
  converted: number;
  /** Rows dropped: the file vanished, is no longer eligible, lost every
   *  principal, its fetch failed MAX_CONTENT_FILL_ATTEMPTS times, or its text
   *  came back empty. */
  dropped: number;
  /** Rows left for a later pass: throttled, budget, a failure that may pass. */
  waiting: number;
  /** Rows not started because the deadline or slice was spent. */
  deferred: number;
  /** Most rows that were in flight at once (0.1.3). */
  peakInFlight: number;
  error?: string;
}

const emptyFillOutcome = (): ContentFillOutcome => ({
  considered: 0,
  filled: 0,
  converted: 0,
  dropped: 0,
  waiting: 0,
  deferred: 0,
  peakInFlight: 0,
});

/** Whether an error a source call threw is the source rate-limiting us. */
export function isThrottleError(adapter: FileSourceAdapter<any, any>, err: unknown): boolean {
  if (adapter.isThrottleError) return adapter.isThrottleError(err);
  return typeof err === 'object' && err !== null && (err as { status?: unknown }).status === 429;
}

/**
 * Fill a bounded batch of this scope's waiting rows. Called by
 * indexActorFiles at the end of each pass (inside the adapter's runExclusive
 * lease, when it has one); call it directly only under the same serialisation.
 * Never throws.
 *
 * 0.1.3 (sprigr-apps#2725): up to `concurrency` rows are in flight at once.
 * Each row still runs its own refetch, stamp and fetch in order; what runs in
 * parallel is different rows. A row starts only while at least `minItemMs` is
 * left of both the slice and the pass deadline, and only while its throttle
 * key has not answered 429 this pass; rows already in flight when either
 * happens finish. The filled rows are imported in chunks of
 * CONTENT_FILL_IMPORT_CHUNK, each one `data.import` call.
 */
export async function drainContentFills<TEntry>(
  adapter: FileSourceAdapter<TEntry, any>,
  store: FileIndexingStore,
  ctx: FileIndexingContext,
  opts: ContentFillOptions = {},
): Promise<ContentFillOutcome> {
  const label = opts.label ?? adapter.logLabel ?? '[file-indexing]';
  const out = emptyFillOutcome();
  if (!store.listPendingContentFills || !ctx.walkKey) return out;
  const now = ctx.now;
  const sliceAt = now() + (opts.budgetMs ?? CONTENT_FILL_BUDGET_MS);
  const deadline: Deadline = { at: opts.deadline ? Math.min(opts.deadline.at, sliceAt) : sliceAt };
  const minItemMs = Math.max(1, opts.minItemMs ?? MIN_ITEM_BUDGET_MS);
  const concurrency = Math.max(1, Math.floor(opts.concurrency ?? CONTENT_FILL_CONCURRENCY) || 1);
  const budget = opts.budget ?? { extracted: 0, deferred: 0 };
  const maxBinaries = opts.maxBinaries ?? MAX_EXTRACTIONS_PER_RUN;
  const reserveMs = opts.binaryStartReserveMs ?? (opts.deadline ? DEFAULT_FILL_BINARY_START_RESERVE_MS : undefined);
  const maxBytes = opts.maxBinaryBytesInFlight ?? MAX_BINARY_BYTES_IN_FLIGHT;
  let bytesInFlight = 0;
  const throttled = opts.throttled ?? new Set<string>();
  const token = contentFillToken(ctx.walkKey);

  let rows: PendingExtractionRow[];
  try {
    if (remainingBudgetMs(deadline, now) < minItemMs) return out;
    rows = await store.listPendingContentFills(token, opts.maxFills ?? MAX_CONTENT_FILLS_PER_PASS);
  } catch (err) {
    out.error = err instanceof Error ? err.message : String(err);
    console.warn(`${label} content-fill drain: listing failed; skipping this pass: ${out.error}`);
    return out;
  }
  out.considered = rows.length;

  const drop = async (row: PendingExtractionRow, why: string): Promise<void> => {
    console.warn(`${label} content fill dropped for ${row.object_id}: ${why}`);
    await store.deletePendingExtraction(row.object_id);
    out.dropped++;
  };
  /** Rows of extra scopes to drop once their files' versions are forgotten,
   *  so the next listing that shows the file reads it again. */
  const toForget = new Map<string, string[]>();
  const dropAndForget = async (row: PendingExtractionRow, why: string): Promise<void> => {
    const relisted = parseRelistedFormat(row.format);
    if (!relisted) return drop(row, why);
    console.warn(`${label} content fill dropped for ${row.object_id}: ${why}`);
    toForget.set(relisted.scopeId, [...(toForget.get(relisted.scopeId) ?? []), row.object_id]);
  };
  const retry = async (row: PendingExtractionRow, why: string): Promise<void> => {
    if (row.attempts + 1 >= MAX_CONTENT_FILL_ATTEMPTS) {
      await drop(row, `${why}; gave up after ${row.attempts + 1} attempts, the file stays searchable by name only until it changes`);
      return;
    }
    await store.bumpPendingExtraction(row.object_id);
    out.waiting++;
  };
  /** The source says the file is gone. An extra scope still lists it, or its
   *  row would have gone with it, so that answer may pass. */
  const gone = (row: PendingExtractionRow, why: string): Promise<void> =>
    parseRelistedFormat(row.format) ? retry(row, why) : drop(row, why);
  const keyOf = (object: IndexedFileObject): string =>
    adapter.throttleKeyOf ? adapter.throttleKeyOf(object) : String(object.driveId ?? '');
  const markThrottled = (key: string): void => {
    if (throttled.has(key)) return;
    throttled.add(key);
    console.warn(`${label} ${key} is rate-limited (429); content fills for it wait for a later pass`);
  };

  /** Whether a binary failed in this pass, or too short a time ago to try again. */
  const failedRecently = (row: PendingExtractionRow): boolean => {
    if (budget.failed?.has(row.object_id)) return true;
    if (row.attempts === 0) return false;
    const age = now() - row.updated_at;
    // A clock that went back must not hold a row.
    return age >= 0 && age < FAILED_BINARY_RETRY_WAIT_MS * 2 ** (row.attempts - 1);
  };

  /** One row, start to finish. Returns the object to import, or null when
   *  the row was settled (dropped, retried, converted, left waiting). */
  const fillOne = async (row: PendingExtractionRow): Promise<IndexedFileObject | null> => {
    let object: IndexedFileObject;
    try {
      object = JSON.parse(row.record_json) as IndexedFileObject;
    } catch {
      await dropAndForget(row, 'unparseable stored record');
      return null;
    }
    // A key that answered 429 this pass (the walk, or a row in flight) is
    // not asked again, not even for the re-read.
    if (throttled.has(keyOf(object))) {
      out.waiting++;
      return null;
    }
    const relisted = parseRelistedFormat(row.format);
    let mime = relisted?.mime ?? row.format;
    // sprigr-team#13478: a binary the cap cannot take waits before its
    // re-read and permission read, not after; it spends no attempt.
    if (contentKindFor(adapter, ctx, object, mime)?.kind === 'binary') {
      if (!relisted && failedRecently(row)) {
        out.waiting++;
        return null;
      }
      if (budget.extracted >= maxBinaries) {
        budget.deferred++;
        out.waiting++;
        return null;
      }
    }
    if (adapter.refetchEntry) {
      let entry: TEntry | null;
      try {
        entry = await adapter.refetchEntry(object, ctx);
      } catch (err) {
        if (isThrottleError(adapter, err)) {
          // Not the row's fault: it waits without spending an attempt.
          markThrottled(keyOf(object));
          out.waiting++;
          return null;
        }
        await retry(row, `re-reading the file failed: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
      if (entry === null) {
        await gone(row, 'the file no longer exists');
        return null;
      }
      const stamped = await stampEntries(adapter, ctx, [entry]);
      if (stamped.unresolved > 0) {
        // Permissions could not be read right now: never import on a guess.
        await retry(row, 'its permissions could not be read');
        return null;
      }
      const fresh = stamped.objects[0];
      if (!fresh || fresh.objectID !== row.object_id) {
        await dropAndForget(row, fresh ? `the file now maps to ${fresh.objectID}` : 'no principal may see it now');
        return null;
      }
      object = fresh;
      mime = stamped.mimes[0]?.[1] ?? mime;
    } else if (partitionValidObjects([object]).valid.length === 0) {
      await dropAndForget(row, 'the stored record fails principal validation');
      return null;
    }
    const kind = contentKindFor(adapter, ctx, object, mime);
    if (!kind) {
      await dropAndForget(row, 'the file no longer qualifies for text (type, size or route)');
      return null;
    }
    const throttleKey = keyOf(object);
    if (throttled.has(throttleKey)) {
      out.waiting++;
      return null;
    }
    let held = 0;
    if (kind.kind === 'binary') {
      // Same rule as the walk's enrichment: a binary started this late would
      // run past the pass's ceiling. It waits, without spending an attempt.
      if (reserveMs !== undefined && remainingBudgetMs(opts.deadline, now) < reserveMs) {
        out.waiting++;
        return null;
      }
      if (budget.extracted >= maxBinaries) {
        budget.deferred++;
        out.waiting++;
        return null;
      }
      const size = typeof object.size === 'number' && object.size > 0 ? object.size : 0;
      if (bytesInFlight > 0 && bytesInFlight + size > maxBytes) {
        out.waiting++;
        return null;
      }
      budget.extracted++;
      bytesInFlight += size;
      held = size;
    }
    let got: Awaited<ReturnType<typeof fetchObjectContent>>;
    try {
      got = await fetchObjectContent(adapter, ctx, object, mime, kind);
    } finally {
      bytesInFlight -= held;
    }
    if (got.status === 'filled') {
      if (got.text.length === 0) {
        // Nothing to add: the row already holds empty content.
        await store.deletePendingExtraction(row.object_id);
        out.dropped++;
        return null;
      }
      object.content = got.text;
      return object;
    }
    if (got.status === 'job') {
      object.content = '';
      await store.upsertPendingExtraction({
        objectId: row.object_id,
        jobToken: got.jobToken,
        recordJson: JSON.stringify(object),
        format: relisted ? relistedFormat({ ...relisted, mime }) : kind.kind === 'binary' ? kind.format : mime,
      });
      out.converted++;
      return null;
    }
    if (got.status === 'throttled') {
      markThrottled(throttleKey);
      out.waiting++;
      return null;
    }
    if (got.status === 'missing') {
      await gone(row, 'the source says the file no longer exists');
      return null;
    }
    await retry(row, 'the content fetch failed');
    return null;
  };

  // A bounded pool: each worker takes the next row while the slice allows.
  const results: Array<IndexedFileObject | null> = new Array(rows.length).fill(null);
  let next = 0;
  let stopped = false;
  let inFlight = 0;
  const worker = async (): Promise<void> => {
    while (!stopped && next < rows.length) {
      const left = remainingBudgetMs(deadline, now);
      if (left <= 0 || left < minItemMs) {
        stopped = true;
        return;
      }
      const i = next++;
      const row = rows[i]!;
      inFlight++;
      if (inFlight > out.peakInFlight) out.peakInFlight = inFlight;
      try {
        results[i] = await fillOne(row);
      } catch (err) {
        // A store write failed: leave the row as it is for the next pass.
        console.warn(
          `${label} content-fill drain: error handling ${row.object_id}; leaving it queued:`,
          err instanceof Error ? err.message : String(err),
        );
        out.waiting++;
      } finally {
        inFlight--;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, () => worker()));
  out.deferred = rows.length - next;

  for (const [scopeId, ids] of toForget) {
    try {
      await KnownFiles.forget(store, ctx.walkKey, scopeId, ids, label);
      await store.deletePendingExtractions(ids);
      out.dropped += ids.length;
    } catch (err) {
      // Dropped but still remembered would lose the text: keep both.
      console.warn(`${label} content-fill drain: ${ids.length} row(s) stay queued:`, err instanceof Error ? err.message : String(err));
      out.waiting += ids.length;
    }
  }

  // Queue order, so a re-run imports the same rows the same way.
  const ready: Array<{ row: PendingExtractionRow; object: IndexedFileObject }> = [];
  for (const [i, row] of rows.entries()) {
    const object = results[i];
    if (object) ready.push({ row, object });
  }
  for (let i = 0; i < ready.length; i += CONTENT_FILL_IMPORT_CHUNK) {
    // A row in flight at the deadline finishes after it, and an index write
    // started then can outlive the dispatch. Checked against the tick deadline,
    // not the fill slice; unwritten rows stay queued for the next pass.
    if (opts.deadline && remainingBudgetMs(opts.deadline, now) < 0) {
      const rest = ready.length - i;
      console.warn(`${label} content-fill drain: tick deadline passed before the index write; ${rest} row(s) stay queued`);
      out.waiting += rest;
      break;
    }
    const chunk = ready.slice(i, i + CONTENT_FILL_IMPORT_CHUNK);
    // The chunk continues past a row the index keeps failing on. That row
    // spends an attempt, unless nothing landed at all (the index is down).
    const landed: string[] = [];
    const failing = new Map<string, string>();
    let settled = 0;
    let failure: unknown;
    try {
      await writePastFailures(chunk.map((r) => r.object), {
        write: async (batch) => {
          const updated = await importFileObjects(ctx.env, batch, { label });
          landed.push(...batch.map((o) => o.objectID));
          return { updated, skippedMissing: 0 };
        },
        owed: new Set(),
        landed: out.filled > 0,
        owe: async (id, error) => void failing.set(id, error),
        remainingMs: () => remainingBudgetMs(opts.deadline, now),
        label,
      });
    } catch (err) {
      failure = err;
    }
    try {
      if (landed.length > 0) await store.deletePendingExtractions(landed);
      out.filled += landed.length;
      settled = landed.length;
      for (const { row } of chunk) {
        if (!failing.has(row.object_id)) continue;
        await retry(row, `the index write failed: ${failing.get(row.object_id)}`);
        settled++;
      }
    } catch (err) {
      failure ??= err;
    }
    if (failure !== undefined) {
      // What did not land stays queued, with the chunks after it, and is
      // fetched again next pass.
      const rest = ready.length - i - settled;
      out.error = `content_fill_import_failed: ${failure instanceof Error ? failure.message : String(failure)}`;
      console.warn(`${label} ${out.error}; ${rest} row(s) stay queued`);
      out.waiting += rest;
      break;
    }
  }
  if (out.filled > 0 || out.dropped > 0 || out.deferred > 0) {
    console.log(
      `${label} content-fill drain: filled ${out.filled}, converted ${out.converted}, dropped ${out.dropped}, waiting ${out.waiting}, not started ${out.deferred} (up to ${out.peakInFlight} in flight)`,
    );
  }
  return out;
}
