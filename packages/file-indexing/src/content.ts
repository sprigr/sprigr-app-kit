/**
 * Content policy and extraction: what text goes into a row's `content`, and
 * how it gets there. Kept exactly as both apps had it (same caps, same
 * classification, same staging discipline); only the provider calls moved
 * behind the adapter.
 *
 *   - Provider-native documents (Google Docs/Sheets/Slides) export to text.
 *   - TEXT-LIKE files at or under MAX_CONTENT_BYTES are downloaded and decoded.
 *   - BINARY OOXML/PDF files go through the platform extract bridge: download,
 *     stage under a random single-use key, extract, delete the staged copy.
 *     At most MAX_EXTRACTIONS_PER_RUN per pass; pptx (and anything the
 *     platform answers needs_job for) comes back as a durable job that the
 *     extraction drain backfills later.
 *   - Folders, oversize text, binaries of MAX_EXTRACT_INLINE_BYTES or more
 *     (never downloaded), legacy .doc/.xls/.ppt and images stay
 *     metadata-only.
 *
 * Every per-file failure leaves that file's content empty and never fails the
 * pass. A file left without text that could have had it is recorded for a
 * later content fill (content-fill.ts, sprigr-apps#2702).
 */

import { deleteAppFile, hmacSha256Hex, randomHex, resolveInstallBridge } from '@sprigr/apps-app-sdk';
import type { ExtractFormat, FileIndexingContext, FileSourceAdapter, FileIndexingStore, IndexedFileObject } from './types';
import { deadlinePassed, remainingBudgetMs, type Deadline } from './tick-budget';
import { isThrottleError, recordContentFills, relistedFormat, storeSupportsContentFills } from './content-fill';

/** Only TEXT-LIKE files at or under this many bytes are downloaded. */
export const MAX_CONTENT_BYTES = 256 * 1024;

/** The stored `content` never exceeds this many characters. Both apps chose
 *  it so one row stays well inside the search engine's per-object budget
 *  while still giving a long document a useful searchable prefix. */
export const MAX_CONTENT_CHARS = 32000;

/** Files at or above this size can only extract as a durable job (the
 *  platform's inline ceiling), so they are not even downloaded. */
export const MAX_EXTRACT_INLINE_BYTES = 16 * 1024 * 1024;

/** Binary extractions (download + stage + extract) per pass. */
export const MAX_EXTRACTIONS_PER_RUN = 5;

/** Formats the platform always extracts as a durable job. */
export const DURABLE_EXTRACT_FORMATS: ReadonlySet<string> = new Set(['pptx']);

/** Where extraction bytes are staged in app storage. Shared, single-use, random
 *  keys: no provider id ever appears in one (sprigr-apps#2303, #2321). */
export const EXTRACT_STAGING_PREFIX = 'extract-tmp/';

/**
 * Appended to `content` when text was cut to MAX_CONTENT_CHARS, so a reader
 * (and an agent) can tell the row holds a prefix, not the whole document.
 * The cut keeps the marker INSIDE the cap: the stored length never exceeds
 * MAX_CONTENT_CHARS, so this adds no new limit.
 */
export const CONTENT_TRUNCATION_MARKER = '\n[content truncated: the source document is longer than the indexed text]';

const EXTRACT_FORMAT_BY_MIME: Record<string, ExtractFormat> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};

/** MIME types treated as text-like in addition to any `text/*`. */
const TEXT_CONTENT_MIME_TYPES = new Set([
  'text/plain',
  'text/csv',
  'text/markdown',
  'text/tab-separated-values',
  'text/xml',
  'application/json',
  'application/xml',
]);

/** The extract `format` for a binary mime type, or null when the engine cannot
 *  read it (legacy .doc/.xls/.ppt are not OOXML; images, ZIPs, text). */
export function extractFormatForMime(mimeType: string | undefined): ExtractFormat | null {
  if (!mimeType) return null;
  return EXTRACT_FORMAT_BY_MIME[mimeType.toLowerCase()] ?? null;
}

/** True for any `text/*` subtype or one of the explicit application/* text types. */
export function isTextLikeMimeType(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  const mime = mimeType.toLowerCase();
  return mime.startsWith('text/') || TEXT_CONTENT_MIME_TYPES.has(mime);
}

function markTruncated(text: string, label: string, what: string, originalLength: number): string {
  console.warn(
    `${label} content truncated for ${what}: ${originalLength} chars, stored the first ${
      MAX_CONTENT_CHARS - CONTENT_TRUNCATION_MARKER.length
    } plus a truncation marker (MAX_CONTENT_CHARS ${MAX_CONTENT_CHARS})`,
  );
  return text.slice(0, MAX_CONTENT_CHARS - CONTENT_TRUNCATION_MARKER.length) + CONTENT_TRUNCATION_MARKER;
}

/**
 * Cap text at MAX_CONTENT_CHARS. A cut is never silent: it logs the field and
 * both lengths and ends the stored value with CONTENT_TRUNCATION_MARKER.
 * `alreadyTruncated` marks text a producer (the extract engine, given
 * max_chars) already cut to the cap.
 */
export function capText(
  text: string,
  opts: { label?: string; what?: string; alreadyTruncated?: boolean } = {},
): string {
  const label = opts.label ?? '[file-indexing]';
  const what = opts.what ?? 'a file';
  if (text.length > MAX_CONTENT_CHARS) return markTruncated(text, label, what, text.length);
  if (opts.alreadyTruncated && !text.endsWith(CONTENT_TRUNCATION_MARKER)) {
    return markTruncated(text, label, `${what} (cut by the extract engine)`, text.length);
  }
  return text;
}

/**
 * Durable extraction job token, stable for one version of one file, so a
 * re-walk of an unchanged file converges on the job already running and an
 * edited file gets a fresh one. HMAC-keyed with an install secret because the
 * job record holds extracted text in a shared job area: a colleague who knows
 * the provider ids must not be able to compute it (sprigr-apps#2303, #2321).
 *
 * Reproduces both apps' tokens byte for byte:
 *   google-workspace: namespace 'gws-extract-job', tokenPrefix 'gwx-', ids [fileId]
 *   microsoft-365:    namespace 'ms365-extract-job', tokenPrefix 'msx-', ids [driveId, itemId]
 */
export async function buildExtractJobToken(
  secret: string,
  opts: { namespace: string; tokenPrefix: string; ids: string[]; format: string; version: string | undefined },
): Promise<string> {
  const mac = await hmacSha256Hex(
    secret,
    [opts.namespace, 'v1', ...opts.ids, opts.format, opts.version ?? ''].join('\u0000'),
  );
  return `${opts.tokenPrefix}${mac.slice(0, 40)}`;
}

/** Default staged-copy delete: `files.delete` when the wrapper has it, else
 *  the SDK's install-token delete. Logged, never thrown: the app's sweep of
 *  EXTRACT_STAGING_PREFIX removes any leftover. */
async function defaultDeleteStaged(ctx: FileIndexingContext, key: string, label: string): Promise<void> {
  const files = ctx.env.SPRIGR?.files;
  try {
    if (typeof files?.delete === 'function') {
      await files.delete(key);
      return;
    }
    if (!resolveInstallBridge(ctx.env as Parameters<typeof resolveInstallBridge>[0])) {
      console.warn(`${label} staged extraction ${key} not deleted: no files.delete and no install bridge`);
      return;
    }
    await deleteAppFile(ctx.env as Parameters<typeof deleteAppFile>[0], key);
  } catch (err) {
    console.warn(
      `${label} delete of staged extraction ${key} failed; the sweep retries it:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/**
 * Why a binary gave no text (0.2.15). Absent when it was read and holds none.
 *   - failed: a reason that may pass (network, a 5xx, storage);
 *   - unreadable: the platform refused the document. Its 422 covers both a
 *     broken file and an extractor that fell over, so it may pass too;
 *   - throttled, missing: the source's answer, as for a text download.
 */
export type ExtractFailure = 'failed' | 'unreadable' | 'throttled' | 'missing';

export interface BinaryExtractResult {
  text: string;
  deferred?: { jobToken: string };
  failure?: ExtractFailure;
}

function downloadFailure(status: number): ExtractFailure {
  if (status === 429) return 'throttled';
  return status === 404 || status === 410 ? 'missing' : 'failed';
}

/** The status of a failed platform file call. Its error carries it only in the message. */
function platformStatus(err: unknown): number | undefined {
  const said = /files\.(?:extract|putStream) failed: (\d{3})\b/.exec(err instanceof Error ? err.message : '')?.[1];
  const status = said ? Number(said) : (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

/** A 4xx is an answer about this file; anything else may pass. */
function thrownFailure(err: unknown, throttled: boolean): ExtractFailure {
  if (throttled) return 'throttled';
  const status = platformStatus(err);
  const passing = status === undefined || status >= 500 || status === 408 || status === 429;
  return passing ? 'failed' : 'unreadable';
}

/**
 * A staging put failure that may pass: a 408, any 5xx (0.2.16), or an internal
 * error carrying R2 code 10001 or 10043.
 */
function isTransientStagingPutError(err: unknown): boolean {
  const status = platformStatus(err);
  if (status !== undefined && (status >= 500 || status === 408)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('(10001)') || msg.includes('(10043)') || msg.includes('(503)');
}

/** Where one extraction got to, for its logs: the step it was on, how the
 *  bytes were staged (streamed or buffered), which put attempt, and how the
 *  stream re-download retry went (sprigr-team#13096). */
interface ExtractTrace {
  stage: 'download' | 'put' | 'extract';
  branch?: 'stream' | 'buffered';
  attempt: number;
  redownload: 'not-run' | 'skipped-deadline' | 'download-failed' | 'put-failed' | 'ok';
  redownloadStatus?: number;
}

function describeTrace(t: ExtractTrace): string {
  return (
    `stage=${t.stage}` +
    (t.attempt > 0 ? ` branch=${t.branch} attempt=${t.attempt}` : '') +
    ` redownload=${t.redownload}` +
    (t.redownloadStatus !== undefined ? ` redownload_status=${t.redownloadStatus}` : '')
  );
}

/**
 * Extract text from ONE binary file through the platform bridge: download the
 * bytes (adapter.downloadBinary), stage them under a random key, extract,
 * delete the staged copy whatever happened. A needs_job answer returns the
 * job token so the caller can record a pending row for the drain.
 *
 * A streamed staging put is spent by its first attempt, so the bridge cannot
 * retry it (sprigr-team#12697). On a fault that may pass (a 408, a 5xx, R2's 10001 or 10043)
 * the file is downloaded ONCE more and the put retried with the fresh body;
 * a buffered put is left to the bridge's own retry (sprigr-team#13096).
 */
export async function extractBinaryFileContent<TEntry>(
  adapter: FileSourceAdapter<TEntry>,
  ctx: FileIndexingContext,
  object: IndexedFileObject,
  format: ExtractFormat,
  opts: { version?: string } = {},
): Promise<BinaryExtractResult> {
  const label = adapter.logLabel ?? '[file-indexing]';
  const files = ctx.env.SPRIGR?.files;
  if (!files?.extract || !files.putStream || !adapter.downloadBinary) {
    console.warn(
      `${label} extract skipped for ${object.objectID} (${format}): extract/putStream/downloadBinary unavailable; leaving content empty`,
    );
    return { text: '' };
  }
  const tempKey = `${EXTRACT_STAGING_PREFIX}${randomHex(16)}.${format}`;
  let staged = false;
  const trace: ExtractTrace = { stage: 'download', attempt: 0, redownload: 'not-run' };
  const stage = async (resp: Response): Promise<number> => {
    // Stream straight into storage when the length is declared, so a large
    // binary never buffers whole in the isolate; buffer only without one.
    const declaredLen = Number(resp.headers.get('content-length') || '') || 0;
    const body = resp.body && declaredLen > 0 ? resp.body : new Uint8Array(await resp.arrayBuffer());
    const length = body instanceof Uint8Array ? body.byteLength : declaredLen;
    trace.stage = 'put';
    trace.branch = body instanceof Uint8Array ? 'buffered' : 'stream';
    trace.attempt++;
    // Marked BEFORE the put, so a put that throws after writing is still cleaned up.
    staged = true;
    // Checked above; a closure does not keep the property narrowing.
    await files.putStream!(tempKey, body, { length });
    return length;
  };
  try {
    const resp = await adapter.downloadBinary(object, ctx);
    if (!resp.ok) {
      console.warn(`${label} binary download failed (${resp.status}) for ${object.objectID}; leaving content empty`);
      return { text: '', failure: downloadFailure(resp.status) };
    }
    let length: number;
    try {
      length = await stage(resp);
    } catch (err) {
      if (trace.branch !== 'stream' || !isTransientStagingPutError(err)) throw err;
      if (deadlinePassed(ctx.deadline, ctx.now)) {
        trace.redownload = 'skipped-deadline';
        throw err;
      }
      console.warn(
        `${label} staging put failed for ${object.objectID} (${format}) [${describeTrace(trace)}]; the stream is spent, re-downloading once to retry:`,
        err instanceof Error ? err.message : String(err),
      );
      trace.redownload = 'download-failed';
      trace.stage = 'download';
      const again = await adapter.downloadBinary(object, ctx);
      if (!again.ok) {
        trace.redownloadStatus = again.status;
        throw err;
      }
      trace.redownload = 'put-failed';
      length = await stage(again);
      trace.redownload = 'ok';
      console.warn(
        `${label} staging put for ${object.objectID} (${format}) succeeded after re-download [${describeTrace(trace)}]`,
      );
    }
    trace.stage = 'extract';
    const jobToken =
      (DURABLE_EXTRACT_FORMATS.has(format) || length >= MAX_EXTRACT_INLINE_BYTES) && adapter.extractJobToken
        ? await adapter.extractJobToken(object, format, opts.version, ctx).catch((err: unknown) => {
            console.warn(
              `${label} extract job token for ${object.objectID} left to the platform:`,
              err instanceof Error ? err.message : String(err),
            );
            return undefined;
          })
        : undefined;
    const result = await files.extract({
      file_key: tempKey,
      format,
      max_chars: MAX_CONTENT_CHARS,
      ...(jobToken ? { job_token: jobToken } : {}),
    });
    if (result.needs_job) {
      const token = typeof result.job_token === 'string' ? result.job_token : '';
      console.warn(
        `${label} extract deferred (needs_job) for ${object.objectID} (${format}); ${
          token ? 'queued for async backfill' : 'no job_token returned, leaving content empty'
        }`,
      );
      return token ? { text: '', deferred: { jobToken: token } } : { text: '', failure: 'failed' };
    }
    if (!result.ok || typeof result.text !== 'string') {
      console.warn(
        `${label} extract returned no text for ${object.objectID} (${format})${result.error ? `: ${result.error}` : ''}; leaving content empty`,
      );
      return { text: '', failure: 'unreadable' };
    }
    return {
      text: capText(result.text, { label, what: object.objectID, alreadyTruncated: result.truncated === true }),
    };
  } catch (err) {
    console.warn(
      `${label} extract failed for ${object.objectID} (${format}) [${describeTrace(trace)}]; leaving content empty:`,
      err instanceof Error ? err.message : String(err),
    );
    return { text: '', failure: thrownFailure(err, trace.stage === 'download' && isThrottleError(adapter, err)) };
  } finally {
    if (staged) {
      if (adapter.deleteStaged) {
        await adapter.deleteStaged(tempKey, ctx).catch((err: unknown) =>
          console.warn(`${label} staged delete of ${tempKey} failed:`, err instanceof Error ? err.message : String(err)),
        );
      } else {
        await defaultDeleteStaged(ctx, tempKey, label);
      }
    }
  }
}

/** The per-pass extraction counter, shared by every enrich call in one pass
 *  (main walk plus each extra scope, and the content-fill drain that follows)
 *  so the cap is truly per pass. */
export interface ExtractionBudget {
  extracted: number;
  deferred: number;
  /** Main-walk binaries that failed this pass: its drain leaves them for a
   *  later one (0.2.16). */
  failed?: Set<string>;
}

export interface EnrichSummary {
  /** Content fetches started (text, native export or extract), 0.1.3. A
   *  pass whose walk started none is idle for the content-fill drain. */
  attempted: number;
  extracted: number;
  deferredBudget: number;
  /** Eligible files not started because the tick deadline passed (0.1.1
   *  counted every remaining object, folders and metadata-only files too). */
  deferredDeadline: number;
  /** Eligible files not asked because their throttle key answered 429. */
  skippedThrottled: number;
  /** Fetches that failed and are queued (0.1.2; an extra scope's binaries too
   *  since 0.2.15). */
  failed: number;
  /** Files recorded for a later content fill (0.1.2, sprigr-apps#2702): the
   *  deadline, budget and throttle deferrals above plus the failed fetches. */
  recorded: number;
  /** Files not recorded because an extraction job already waits for them
   *  (0.2.15). It may be reading an older version. */
  leftToJob?: string[];
  /** Set when the content-fill rows could not be written. The rows it names
   *  would import with no text and nothing would come back for them, so the
   *  indexing pass treats it as a failure and keeps its cursor. */
  recordFailed?: string;
}

/** What text a file can get. */
export type ContentKind = { kind: 'native' } | { kind: 'text' } | { kind: 'binary'; format: ExtractFormat };

/**
 * The content route for one object, or null when it stays metadata-only:
 * folders, oversize text, formats the bridge cannot read, binaries at or over
 * the inline ceiling, and routes this adapter or env cannot serve (no
 * downloadText; no downloadBinary or files.extract/putStream).
 */
export function contentKindFor<TEntry>(
  adapter: FileSourceAdapter<TEntry, any>,
  ctx: FileIndexingContext,
  obj: IndexedFileObject,
  mime: string,
): ContentKind | null {
  if (obj.isFolder === 'true') return null;
  if (adapter.isNativeExportable?.(mime) && adapter.exportNative) return { kind: 'native' };
  if (isTextLikeMimeType(mime)) {
    if (typeof obj.size === 'number' && obj.size > MAX_CONTENT_BYTES) return null;
    return adapter.downloadText ? { kind: 'text' } : null;
  }
  const format = extractFormatForMime(mime);
  if (!format) return null;
  if (typeof obj.size === 'number' && obj.size >= MAX_EXTRACT_INLINE_BYTES) return null;
  const files = ctx.env.SPRIGR?.files;
  if (!adapter.downloadBinary || !files?.extract || !files.putStream) return null;
  return { kind: 'binary', format };
}

/** One content fetch: text to store, a durable extraction job, or why not. */
export type ContentFetch =
  | { status: 'filled'; text: string }
  | { status: 'job'; jobToken: string }
  | { status: 'throttled' }
  | { status: 'missing' }
  | { status: 'failed' }
  | { status: 'unreadable' };

/**
 * Fetch the content for one object along its route. Never throws: a failure
 * is logged and comes back as `failed`. Shared by the walk's enrichment and
 * the content-fill drain so both apply the same caps and logs.
 */
export async function fetchObjectContent<TEntry>(
  adapter: FileSourceAdapter<TEntry, any>,
  ctx: FileIndexingContext,
  obj: IndexedFileObject,
  mime: string,
  kind: ContentKind,
): Promise<ContentFetch> {
  const label = adapter.logLabel ?? '[file-indexing]';
  if (kind.kind === 'native') {
    try {
      return { status: 'filled', text: capText(await adapter.exportNative!(obj, mime, ctx), { label, what: obj.objectID }) };
    } catch (err) {
      console.warn(
        `${label} native export failed for ${obj.objectID} (${mime}); leaving content empty:`,
        err instanceof Error ? err.message : String(err),
      );
      return { status: 'failed' };
    }
  }
  if (kind.kind === 'text') {
    try {
      const got = await adapter.downloadText!(obj, ctx);
      if (typeof got !== 'string' && got.missing) return { status: 'missing' };
      if (typeof got !== 'string' && got.throttled) return { status: 'throttled' };
      const text = typeof got === 'string' ? got : got.text;
      return { status: 'filled', text: capText(text, { label, what: obj.objectID }) };
    } catch (err) {
      console.warn(
        `${label} content fetch failed for ${obj.objectID}; leaving content empty:`,
        err instanceof Error ? err.message : String(err),
      );
      return { status: 'failed' };
    }
  }
  const extract = await extractBinaryFileContent(adapter, ctx, obj, kind.format, {
    version: typeof obj.modifiedAt === 'string' ? obj.modifiedAt : undefined,
  });
  if (extract.deferred) return { status: 'job', jobToken: extract.deferred.jobToken };
  if (extract.failure) return { status: extract.failure };
  return { status: 'filled', text: extract.text };
}

/**
 * Populate `content` on already-stamped objects in place. Best-effort per
 * file, bounded by the size and char caps, the shared extraction budget, and
 * the tick deadline (checked between objects). A 429 from a download marks
 * that throttle key (default: driveId) so its remaining files are not asked
 * again this pass (sprigr-apps#1527).
 *
 * 0.1.2 (sprigr-apps#2702): a file that could have had text but did not get
 * it this pass (the deadline passed, the extraction cap was spent, its drive
 * answered 429, or the fetch threw) is RECORDED for a later content fill
 * (`recordContentFills`), instead of importing metadata-only and being
 * forgotten until it next changes. The drain (`drainContentFills`) fills it
 * on a later pass. `opts.recordDeferred: false` keeps the 0.1.1 behaviour.
 */
export async function enrichObjectsWithContent<TEntry>(
  adapter: FileSourceAdapter<TEntry, any>,
  store: FileIndexingStore,
  ctx: FileIndexingContext,
  objects: IndexedFileObject[],
  opts: {
    mimeByObjectId?: Map<string, string>;
    budget?: ExtractionBudget;
    throttled?: Set<string>;
    /** Record deferred files for a later content fill (default true). */
    recordDeferred?: boolean;
    /** Stop STARTING fetches at this deadline instead of `ctx.deadline`
     *  (0.1.3, sprigr-apps#2725): a pass with a content-fill backlog ends its
     *  walk's fetches early so the drain keeps its slice. Fetches still run
     *  under `ctx`, so their own caps are unchanged. */
    deadline?: Deadline;
    /** 0.1.4 (sprigr-team#10300): do not START a binary extraction with less
     *  than this left before `deadline`; record it for a content fill. */
    binaryStartReserveMs?: number;
    /** 0.2.15: the extra scope that lists these files. Its files are not read
     *  again until they change, so every binary that gave no text is queued,
     *  whatever the reason. The main walk queues only one whose failure may
     *  pass, and none that `adapter.readsFailedBinary` claims (0.2.16). */
    relistedScope?: string;
  } = {},
): Promise<EnrichSummary> {
  const label = adapter.logLabel ?? '[file-indexing]';
  const budget = opts.budget ?? { extracted: 0, deferred: 0 };
  const throttled = opts.throttled ?? new Set<string>();
  const startExtracted = budget.extracted;
  const startDeferred = budget.deferred;
  const stopAt = opts.deadline ?? ctx.deadline;
  let attempted = 0;
  let deferredDeadline = 0;
  let skippedThrottled = 0;
  let failed = 0;
  let cut = false;
  const waiting: Array<{ object: IndexedFileObject; mime: string }> = [];
  for (const obj of objects) {
    if (obj.isFolder === 'true') continue;
    const mime = opts.mimeByObjectId?.get(obj.objectID) ?? (typeof obj.mimeType === 'string' ? obj.mimeType : '');
    const kind = contentKindFor(adapter, ctx, obj, mime);
    if (!kind) {
      const format = extractFormatForMime(mime);
      if (format && typeof obj.size === 'number' && obj.size >= MAX_EXTRACT_INLINE_BYTES) {
        console.warn(
          `${label} extract skipped for ${obj.objectID} (${format}, ${obj.size} bytes >= inline ceiling); it stays metadata-only`,
        );
      }
      continue;
    }
    if (!cut && deadlinePassed(stopAt, ctx.now)) cut = true;
    if (cut) {
      deferredDeadline++;
      waiting.push({ object: obj, mime });
      continue;
    }
    const throttleKey = adapter.throttleKeyOf ? adapter.throttleKeyOf(obj) : String(obj.driveId ?? '');
    if (throttled.has(throttleKey)) {
      skippedThrottled++;
      waiting.push({ object: obj, mime });
      continue;
    }
    if (kind.kind === 'binary') {
      // A started binary pipeline runs to the end (download body, stage,
      // extract, its own bounds), so on a tight budget one started late
      // overruns the caller's ceiling. Leave it to a content fill instead.
      if (opts.binaryStartReserveMs !== undefined && remainingBudgetMs(stopAt, ctx.now) < opts.binaryStartReserveMs) {
        deferredDeadline++;
        waiting.push({ object: obj, mime });
        continue;
      }
      if (budget.extracted >= MAX_EXTRACTIONS_PER_RUN) {
        budget.deferred++;
        waiting.push({ object: obj, mime });
        continue;
      }
      budget.extracted++;
    }
    attempted++;
    const got = await fetchObjectContent(adapter, ctx, obj, mime, kind);
    if (got.status === 'filled') {
      obj.content = got.text;
      continue;
    }
    obj.content = '';
    const scopeId = opts.relistedScope;
    if (kind.kind === 'binary' && scopeId === undefined && got.status !== 'job') {
      const mayPass = got.status === 'failed' || got.status === 'throttled';
      if (!mayPass || adapter.readsFailedBinary?.(obj)) continue;
      if (got.status === 'failed') (budget.failed ??= new Set()).add(obj.objectID);
    }
    if (got.status === 'throttled') {
      throttled.add(throttleKey);
      console.warn(`${label} ${throttleKey} is rate-limited (429); skipping content fetches for its remaining items this run`);
      waiting.push({ object: obj, mime });
      continue;
    }
    // 'missing' on the main walk: the walk's own deletion handles it.
    if (got.status === 'failed' || got.status === 'unreadable' || (got.status === 'missing' && scopeId !== undefined)) {
      failed++;
      waiting.push({ object: obj, mime });
      continue;
    }
    if (got.status === 'job') {
      try {
        await store.upsertPendingExtraction({
          objectId: obj.objectID,
          jobToken: got.jobToken,
          recordJson: JSON.stringify(obj),
          format:
            scopeId !== undefined && ctx.walkKey && storeSupportsContentFills(store)
              ? relistedFormat({ walkKey: ctx.walkKey, scopeId, mime, jobFailures: 0 })
              : kind.kind === 'binary'
                ? kind.format
                : mime,
        });
      } catch (err) {
        console.warn(
          `${label} failed to record pending extraction for ${obj.objectID}; it is queued for a content fill:`,
          err instanceof Error ? err.message : String(err),
        );
        failed++;
        waiting.push({ object: obj, mime });
      }
    }
  }
  if (deferredDeadline > 0) {
    console.warn(
      `${label} content enrichment stopped at the tick deadline: ${deferredDeadline} file(s) import without their text this run and wait for a content fill`,
    );
  }
  const extracted = budget.extracted - startExtracted;
  const deferredBudget = budget.deferred - startDeferred;
  if (extracted > 0 || deferredBudget > 0 || skippedThrottled > 0) {
    console.log(
      `${label} binary extract: attempted ${extracted}, deferred-for-budget ${deferredBudget} (cap ${MAX_EXTRACTIONS_PER_RUN})` +
        (skippedThrottled > 0 ? `; ${skippedThrottled} rows skipped on rate-limited drives` : ''),
    );
  }
  let recorded = 0;
  let recordFailed: string | undefined;
  let leftToJob: string[] = [];
  if (waiting.length > 0 && opts.recordDeferred !== false) {
    const r = await recordContentFills(store, ctx, waiting, {
      label,
      ...(opts.relistedScope !== undefined ? { relistedScope: opts.relistedScope } : {}),
    });
    recorded = r.recorded;
    leftToJob = r.left ?? [];
    recordFailed = r.error;
  }
  return {
    attempted,
    extracted,
    deferredBudget,
    deferredDeadline,
    skippedThrottled,
    failed,
    recorded,
    ...(leftToJob.length > 0 ? { leftToJob } : {}),
    ...(recordFailed !== undefined ? { recordFailed } : {}),
  };
}
