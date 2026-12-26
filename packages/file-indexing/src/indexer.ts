/**
 * The per-scope indexing pass and its companions: the full-walk reconcile, the
 * disconnect purge and the permission re-stamp.
 *
 * Invariants every path here keeps (they are why this is one package):
 *   - FAIL CLOSED. A file whose permissions cannot be read is skipped, never
 *     stamped `public`; a row whose principals do not validate is never sent.
 *   - IMPORT BEFORE CURSOR. The cursor (or a full walk's continuation) only
 *     moves after the rows it covers are imported, their seen IDs recorded,
 *     their deletions applied and, on an incremental pass, their events
 *     emitted. Any failure on the way keeps the old cursor; the next pass
 *     re-walks, and every write is an idempotent upsert or delete.
 *   - START-GATED BUDGETS. A deadline stops new pages, files and scopes from
 *     starting; nothing in flight is cut, so every cut lands on a resume point.
 */

import { actorKey, partialUpdateData, type Actor } from '@sprigr/apps-app-sdk';
import { recordAclIdentityLink, removeAclIdentityLink } from '@sprigr/apps-acl-identity-link';
import { isFetchBudgetTimeout, type Deadline } from '@sprigr/apps-fetch-budget';
import { contentKindFor, enrichObjectsWithContent, type ExtractionBudget } from './content';
import {
  CONTENT_FILL_BUDGET_MS,
  DEFAULT_FILL_BINARY_START_RESERVE_MS,
  IDLE_CONTENT_FILL_BUDGET_MS,
  IDLE_CONTENT_FILL_CONCURRENCY,
  IDLE_CONTENT_FILL_MAX_BINARIES,
  contentFillToken,
  drainContentFills,
  storeSupportsContentFills,
  type ContentFillOutcome,
} from './content-fill';
import { stampedPrincipalsValid } from './doc-acl';
import { ownerPrincipalOf, stampEntries } from './stamp';
import { KnownFiles, canKeepText, forgetContentState, patchKeptFiles } from './text-known';
import { emitFileEvents, fileEventNames, type FileEvent } from './events';
import { importFileObjects, MAX_OBJECTS_PER_IMPORT } from './import';
import {
  canOweImports,
  countWaiting,
  forgetOwedImports,
  importOwed,
  importOwedToken,
  loadOwedImports,
  oweImport,
  syncOwedPrincipals,
  type OwedImports,
} from './import-owed';
import { forgetPendingExtractions, refreshPendingExtractions, syncPendingRecordPrincipals } from './pending';
import {
  MAX_PURGES_PER_DRAIN,
  PURGE_PENDING_TOKEN,
  enqueuePurges,
  parseQueuedPurge,
  storeSupportsPurgeQueue,
} from './purge-pending';
import { EMIT_BUDGET_MS, budgetBelow, deadlinePassed, remainingBudgetMs } from './tick-budget';
import { MIN_SPLIT_MS, isServerFailure, writePastFailures, type WritePastFailuresResult } from './write-past-failures';
import type {
  ChangePage,
  ExtraScopesResult,
  FileIndexingContext,
  FileIndexingDataApi,
  FileIndexingEnv,
  FileIndexingRow,
  FileIndexingScope,
  FileIndexingStore,
  FileSourceAdapter,
  IndexedFileObject,
  RemovedFile,
} from './types';

/** Pages per pass of the main walk (both apps' MAX_DELTA_PAGES). */
export const MAX_WALK_PAGES = 8;

/** Back-off before re-asking the platform to link an owner identity after a
 *  durable owner_not_found refusal (sprigr-team#9075), and how long a recorded
 *  success skips the link call (sprigr-app-kit#227). */
export const IDENTITY_LINK_BACKOFF_MS = 24 * 60 * 60 * 1000;

/** How long a cursor may be held for files whose permissions could not be
 *  read (sprigr-apps#2419) before the pass gives up on them and moves on, so a
 *  file that never resolves cannot freeze an account's indexing. 6 h is 24
 *  retries at a 15-minute cadence. Needs the store's held-since column; without
 *  it the hold has no time limit and is reported on every pass. */
export const MAX_UNRESOLVED_HOLD_MS = 6 * 60 * 60 * 1000;

/** How long a caught-up pass (cursor unchanged, nothing indexed, last status
 *  ok) skips rewriting its state row (sprigr-app-kit#292). Past it the row is
 *  written again, so `listEnabled`'s `last_indexed_at` order stays fair. */
export const CURSOR_HEARTBEAT_MS = 30 * 60 * 1000;

/** Ids per delete call in a purge: small, so the deadline is re-checked often. */
export const PURGE_DELETE_CHUNK = 250;

/** Do not start a purge listing or delete with less than this left. */
export const MIN_PURGE_LEG_MS = 3_000;

const DEFAULT_LABEL = '[file-indexing]';

export interface IndexActorFilesBudget {
  /** Tick deadline. Pages, files and extra scopes are not STARTED past it. */
  deadline?: Deadline;
  now?: () => number;
  /** Main-walk page cap for this pass (default MAX_WALK_PAGES). */
  maxPages?: number;
  /** Walk the adapter's extra scopes (default true). */
  includeExtraScopes?: boolean;
  /** Event-emission slice (default EMIT_BUDGET_MS). */
  emitBudgetMs?: number;
  /** Override MAX_UNRESOLVED_HOLD_MS. */
  maxUnresolvedHoldMs?: number;
  /** 0.2.12: override CURSOR_HEARTBEAT_MS (0 writes the row on every pass). */
  cursorHeartbeatMs?: number;
  /** The content-fill drain's slice at the end of the pass (default
   *  CONTENT_FILL_BUDGET_MS; 0 turns the drain off for this pass). The pass
   *  deadline bounds it as well, so it never runs a pass past its deadline. */
  contentFillBudgetMs?: number;
  /** Rows the content-fill drain reads this pass (default MAX_CONTENT_FILLS_PER_PASS). */
  maxContentFills?: number;
  /** 0.1.3: rows the content-fill drain works on at once (default
   *  CONTENT_FILL_CONCURRENCY; IDLE_CONTENT_FILL_CONCURRENCY on an idle pass). */
  contentFillConcurrency?: number;
  /** 0.1.3: the drain's slice on a pass with a deadline whose walk started no
   *  content fetch (default: the larger of IDLE_CONTENT_FILL_BUDGET_MS and
   *  `contentFillBudgetMs`). Still bounded by the deadline. Ignored when
   *  `contentFillBudgetMs` is 0. */
  idleContentFillBudgetMs?: number;
  /** sprigr-team#13478: binaries the idle drain may extract this pass
   *  (default IDLE_CONTENT_FILL_MAX_BINARIES). A busy pass keeps
   *  MAX_EXTRACTIONS_PER_RUN, shared with its walk. */
  idleContentFillMaxBinaries?: number;
  /** 0.1.4 (sprigr-team#10300): do not START a binary extraction (download,
   *  stage, extract) when less than this much of the walk's content deadline
   *  remains; the file is recorded for a content fill instead, exactly like a
   *  deadline cut. A binary pipeline runs to completion once started, so on a
   *  tight per-delivery budget (a webhook under the platform's 28 s dispatch
   *  kill) one started near the deadline overruns it. Default: no reserve
   *  (scheduled ticks keep their behaviour). */
  binaryStartReserveMs?: number;
  /** sprigr-team#13478: scopes still to run in this tick, this one included.
   *  With a deadline, the drain's slice is at most the time left divided by
   *  this, so a scope that runs first cannot spend the scopes after it. */
  contentFillScopesLeft?: number;
}

export interface FileIndexingOutcome {
  indexed: number;
  /** Files skipped fail-closed: permissions hidden from this actor, or no valid principal. */
  skipped: number;
  /** Files whose permission read failed this pass (retried; see `held`). */
  unresolved: number;
  pagesWalked: number;
  extraScopesWalked: number;
  extraScopesDeferred?: number;
  /** Stale rows removed by a completed full walk's reconcile. */
  reconciled?: number;
  /** 0.2.5 (sprigr-apps#2690): this walk saw zero entries, the adapter
   *  confirmed the account empty, and another full walk was requested for the
   *  next pass: to make the second confirmation before rows go, or to finish
   *  a purge the deadline or a truncated listing cut short. */
  emptyWalkFollowUp?: boolean;
  eventsEmitted?: number;
  /** The deadline stopped the walk early; the cursor resumes from the cut. */
  cut?: boolean;
  /** The cursor was held at a page with unresolved permissions or unemitted events. */
  held?: boolean;
  /** Another invocation held this scope (adapter.runExclusive); nothing ran. */
  busy?: boolean;
  purgePending?: boolean;
  /** Adapter-specific fields from the extra-scope plan's finish(). */
  extra?: Record<string, unknown>;
  /** 0.1.2 (sprigr-apps#2702): files this pass imported without their text
   *  and queued for a content fill (deadline, extraction cap, 429, failure). */
  contentDeferred?: number;
  /** Queued files whose text this pass's content-fill drain imported. */
  contentFilled?: number;
  /** Files of this scope still searchable by name only, waiting for their
   *  text, after this pass. Absent when the store cannot count them. Show it
   *  (describeContentPending) instead of a bare "ok" while it is above 0. */
  contentPending?: number;
  /** 0.2.13: records of this scope set aside because the index keeps failing
   *  on them. The index keeps the version it had, if any, until a later pass
   *  writes them. Absent when there are none. */
  importOwed?: number;
  error?: string;
}

function emptyOutcome(): FileIndexingOutcome {
  return { indexed: 0, skipped: 0, unresolved: 0, pagesWalked: 0, extraScopesWalked: 0 };
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isDeadlineError(adapter: FileSourceAdapter<any, any>, err: unknown): boolean {
  if (adapter.isDeadlineError) return adapter.isDeadlineError(err);
  return isFetchBudgetTimeout(err) && err.phase === 'budget';
}

/** A placeholder row for scopes the store has nothing for (purge of a never-enabled scope). */
function blankRow(): FileIndexingRow {
  return {
    enabled: 0,
    cursor: null,
    connected_email: null,
    full_walk_active: 0,
    walk_list_token: null,
    walk_start_token: null,
    identity_link_refused_at: null,
    identity_linked_at: null,
    unresolved_held_since: null,
    acl_refresh_link: null,
    acl_refresh_completed_at: null,
    last_indexed_at: null,
    last_status: null,
    last_error: null,
    files_indexed: 0,
    files_skipped: 0,
    raw: {},
  };
}

/** Build the context every adapter call receives. */
export function buildContext<TEnv extends FileIndexingEnv>(
  env: TEnv,
  store: FileIndexingStore,
  scope: FileIndexingScope,
  row: FileIndexingRow,
  opts: { deadline?: Deadline; now?: () => number } = {},
): FileIndexingContext<TEnv> {
  return {
    env,
    scope,
    actor: scope.actor,
    key: actorKey(scope.actor) ?? '',
    walkKey: store.walkKey(scope),
    ownerEmail: row.connected_email ?? undefined,
    row,
    ...(opts.deadline ? { deadline: opts.deadline } : {}),
    now: opts.now ?? Date.now,
  };
}

interface PageRecord {
  /** The token this page was fetched with: the resume point if it is held. */
  cursorBefore: string | null;
  from: number;
  to: number;
  removed: RemovedFile[];
}

/**
 * One indexing pass for one scope: walk (full or incremental), stamp, enrich,
 * import, reconcile, emit, and only then move the cursor. Returns an outcome;
 * provider and write failures are recorded on the row and returned in
 * `error`, never thrown (a store read failure at the very start is thrown).
 */
export async function indexActorFiles<TEntry, TEnv extends FileIndexingEnv>(
  adapter: FileSourceAdapter<TEntry, TEnv>,
  store: FileIndexingStore,
  env: TEnv,
  scope: FileIndexingScope,
  budget: IndexActorFilesBudget = {},
): Promise<FileIndexingOutcome> {
  const walkKey = store.walkKey(scope);
  const run = () => indexScope(adapter, store, env, scope, budget);
  if (!adapter.runExclusive) return run();
  const guarded = await adapter.runExclusive(scope, walkKey, run, {
    env,
    ...(budget.deadline ? { deadline: budget.deadline } : {}),
    now: budget.now ?? Date.now,
    purpose: 'index',
  });
  if (guarded.busy) {
    return { ...emptyOutcome(), busy: true, ...(guarded.purgePending ? { purgePending: true } : {}) };
  }
  return guarded.value;
}

async function indexScope<TEntry, TEnv extends FileIndexingEnv>(
  adapter: FileSourceAdapter<TEntry, TEnv>,
  store: FileIndexingStore,
  env: TEnv,
  scope: FileIndexingScope,
  budget: IndexActorFilesBudget,
): Promise<FileIndexingOutcome> {
  const label = adapter.logLabel ?? DEFAULT_LABEL;
  const now = budget.now ?? Date.now;
  const deadline = budget.deadline;
  if (!actorKey(scope.actor)) return { ...emptyOutcome(), error: 'no_actor_key' };

  // Re-read the row: a caller's copy can be a whole tick old (sprigr-apps#2304).
  let row = await store.load(scope);
  if (!row) return { ...emptyOutcome(), error: 'no_file_indexing_row' };
  if (row.enabled !== 1) return emptyOutcome();
  const ctx = buildContext(env, store, scope, row, { deadline, now });
  const walkKey = ctx.walkKey;

  // ── owner email backfill (a row enabled without one) ──
  if (!row.connected_email && adapter.resolveOwnerEmail) {
    let email: string | null = null;
    try {
      email = await adapter.resolveOwnerEmail(ctx);
    } catch (err) {
      console.warn(`${label} owner email lookup failed for ${walkKey}; indexing goes on without it:`, errMsg(err));
    }
    if (email) {
      await store.setConnectedEmail(scope, email);
      // Restart the walk so every row already indexed is re-stamped with the owner.
      await store.resetCursor(scope);
      row = { ...row, connected_email: email, cursor: null, walk_list_token: null, walk_start_token: null, identity_linked_at: null };
      ctx.row = row;
      ctx.ownerEmail = email;
    }
  }

  // ── owner identity link (decision 0118), with the owner_not_found back-off ──
  // The package's per-isolate memo does not outlive an isolate, and scheduled
  // ticks usually land on a fresh one, so a store with the link marker skips
  // the platform call for a day after a success (sprigr-app-kit#227).
  const refusedAt = row.identity_link_refused_at ?? null;
  const linkedAt = row.identity_linked_at ?? null;
  const linkAge = linkedAt === null ? null : now() - linkedAt;
  const linkFresh = linkAge !== null && linkAge >= 0 && linkAge < IDENTITY_LINK_BACKOFF_MS;
  if (!linkFresh && (!refusedAt || now() - refusedAt >= IDENTITY_LINK_BACKOFF_MS)) {
    const link = await recordAclIdentityLink(env, scope.actor, ctx.ownerEmail);
    if (link.ok) {
      await store.setIdentityLinked?.(scope, now());
    } else if (linkedAt !== null) {
      await store.setIdentityLinked?.(scope, null);
    }
    if (!link.ok && link.reason === 'owner_not_found') {
      await store.setIdentityLinkRefused(scope, now());
    } else if (refusedAt) {
      await store.setIdentityLinkRefused(scope, null);
    }
  }

  // ── which walk this pass runs ──
  // Two encodings of an in-progress full walk, decided by the store's schema:
  //   - walk-resume columns (google-workspace): the listing continuation and
  //     the baseline captured before the walk live in their own columns, and
  //     the cursor stays NULL until the walk completes (sprigr-apps#2290). A
  //     row with a cursor AND full_walk_active=1 but no continuation is a
  //     pre-0012 abandoned walk and restarts from the top.
  //   - cursor-column (microsoft-365, dropbox): the walk's continuation IS the
  //     cursor (a delta nextLink / list_folder cursor), and the final page's
  //     cursor is the baseline. full_walk_active marks the walk.
  const resumeMode = store.hasWalkResumeColumns;
  let startedFullWalk: boolean;
  let resuming = false;
  let legacyAbandoned = false;
  if (resumeMode) {
    const hasCont = typeof row.walk_list_token === 'string' && row.walk_list_token.length > 0;
    resuming = row.full_walk_active === 1 && hasCont;
    legacyAbandoned = row.cursor !== null && row.full_walk_active === 1 && !hasCont;
    startedFullWalk = legacyAbandoned || (row.cursor === null && !resuming);
  } else {
    startedFullWalk = row.cursor === null;
  }
  const walkActive = startedFullWalk || resuming || row.full_walk_active === 1;
  const inFullWalk = resumeMode ? startedFullWalk || resuming : walkActive;
  if (startedFullWalk) {
    if (legacyAbandoned) await store.resetCursor(scope);
    await store.clearWalkSeen(walkKey);
    await store.setFullWalkActive(scope, true);
  }

  // ── owed imports first, so a pass that fails later still tries them ──
  const mayOwe = canOweImports(store, ctx);
  let owed: OwedImports = new Map();
  let fillsWaiting: number | undefined;
  if (mayOwe) {
    try {
      const waiting = await countWaiting(store, walkKey);
      fillsWaiting = waiting.fills;
      if (waiting.owed > 0) {
        owed = await loadOwedImports(store, walkKey);
        // A re-import may queue a content fill: count again.
        if ((await importOwed(adapter, store, ctx, owed, label)) > 0) fillsWaiting = undefined;
      }
    } catch (err) {
      const detail = `import_owed_read_failed: ${errMsg(err)}`;
      await store.recordError(scope, detail);
      return { ...emptyOutcome(), error: detail };
    }
  }
  // After a failed import, half of what is left is kept for splitting the
  // batch: a walk that spends its whole deadline would never get to it.
  const importFailedLast = mayOwe && row.last_status === 'error' && row.last_error?.startsWith('import_failed') === true;
  const startBy: Deadline | undefined =
    deadline && importFailedLast ? { at: deadline.at - Math.max(0, Math.floor((deadline.at - now()) / 2)) } : deadline;

  const maxPages = budget.maxPages ?? MAX_WALK_PAGES;
  const maxHold = budget.maxUnresolvedHoldMs ?? MAX_UNRESOLVED_HOLD_MS;
  const heldSince = row.unresolved_held_since ?? null;
  const releaseHold = store.hasHeldSinceColumn && heldSince !== null && now() - heldSince >= maxHold;

  const pages: PageRecord[] = [];
  const objects: IndexedFileObject[] = [];
  const mimeByObjectId = new Map<string, string>();
  const seenIds: string[] = [];
  let skipped = 0;
  let unresolved = 0;
  let releasedUnresolved = 0;
  let pagesWalked = 0;
  let cut = false;
  let walkComplete = false;
  let heldPage: number | null = null;
  let nextCursor: string | null = null;
  let walkStartToken: string | null = resumeMode && resuming ? row.walk_start_token : null;
  let pageToken: string | null = inFullWalk ? (resumeMode ? (resuming ? row.walk_list_token : null) : row.cursor) : row.cursor;
  let walkListToken: string | null = null;

  try {
    if (inFullWalk && resumeMode && !walkStartToken && adapter.seedCursor) {
      walkStartToken = await adapter.seedCursor(ctx);
    }
    let listedThisTick = 0;
    for (let p = 0; p < maxPages; p++) {
      if (deadlinePassed(startBy, now)) {
        cut = true;
        break;
      }
      let tokenUsed = pageToken;
      let page: ChangePage<TEntry>;
      try {
        page = inFullWalk ? await adapter.fullWalk(pageToken, ctx) : await adapter.listChanges(pageToken as string, ctx);
        if (page.restartWalk) {
          if (!(resumeMode && resuming && listedThisTick === 0)) {
            throw new Error('walk_continuation_rejected: the source rejected the stored listing continuation');
          }
          console.warn(`${label} stored listing continuation rejected for ${walkKey}; restarting the full walk from the top`);
          await store.clearWalkSeen(walkKey);
          walkStartToken = adapter.seedCursor ? await adapter.seedCursor(ctx) : null;
          pageToken = null;
          tokenUsed = null;
          page = await adapter.fullWalk(null, ctx);
          if (page.restartWalk) throw new Error('walk_continuation_rejected: the source rejected a fresh listing');
        }
      } catch (err) {
        if (isDeadlineError(adapter, err)) {
          // A page in flight hit the tick deadline: same as the between-pages
          // check catching it one page earlier. Not a row error.
          cut = true;
          break;
        }
        throw err;
      }
      if (page.reset) {
        await store.resetCursor(scope);
        const detail = adapter.cursorResetDetail ?? 'cursor_expired_reset';
        await store.recordError(scope, detail);
        return { ...emptyOutcome(), pagesWalked, error: detail };
      }
      pagesWalked++;
      listedThisTick++;

      const rec: PageRecord = { cursorBefore: tokenUsed, from: objects.length, to: objects.length, removed: page.removed ?? [] };
      if (walkActive) for (const e of page.entries) seenIds.push(adapter.objectIdOf(e, ctx));
      const stamped = await stampEntries(adapter, ctx, page.entries);
      objects.push(...stamped.objects);
      for (const [id, mime] of stamped.mimes) mimeByObjectId.set(id, mime);
      skipped += stamped.skipped;
      rec.to = objects.length;
      pages.push(rec);

      if (stamped.unresolved > 0) {
        unresolved += stamped.unresolved;
        if (!releaseHold) {
          // sprigr-apps#2419: these files exist but their permissions could not
          // be read. Moving the cursor past them would leave them unindexed
          // until they next change, so stop here and resume from this page.
          heldPage = pages.length - 1;
          break;
        }
        releasedUnresolved += stamped.unresolved;
        skipped += stamped.unresolved;
      }

      if (inFullWalk && resumeMode) {
        if (!page.hasMore) {
          walkComplete = true;
          nextCursor = walkStartToken ?? page.cursor;
          break;
        }
        pageToken = page.cursor;
        if (!pageToken) break;
        continue;
      }
      if (!page.hasMore && page.cursor) {
        nextCursor = page.cursor;
        walkComplete = true;
        break;
      }
      if (page.hasMore && page.cursor) {
        pageToken = page.cursor;
        nextCursor = page.cursor;
        continue;
      }
      break;
    }
  } catch (err) {
    const detail = errMsg(err);
    await store.recordError(scope, detail);
    return { ...emptyOutcome(), pagesWalked, error: detail };
  }

  if (heldPage !== null) {
    const resumeAt = pages[heldPage]!.cursorBefore;
    if (inFullWalk && resumeMode) walkListToken = resumeAt;
    else nextCursor = resumeAt;
  } else if (inFullWalk && resumeMode && !walkComplete) {
    walkListToken = pageToken;
  }

  // ── content (best-effort, bounded) ──
  const extractBudget: ExtractionBudget = { extracted: 0, deferred: 0 };
  const throttled = new Set<string>();
  // A backlog keeps its share of the pass (sprigr-apps#2725): the walk stops
  // STARTING fetches early, and what it leaves joins the queue the drain
  // works on concurrently.
  const walkFills = await walkContentDeadline(store, ctx, startBy, budget, now, label, fillsWaiting);
  const enrichDeadline = walkFills.deadline;
  const enriched = await enrichObjectsWithContent(adapter, store, ctx, objects, {
    mimeByObjectId,
    budget: extractBudget,
    throttled,
    ...(enrichDeadline ? { deadline: enrichDeadline } : {}),
    ...(budget.binaryStartReserveMs !== undefined ? { binaryStartReserveMs: budget.binaryStartReserveMs } : {}),
  });
  let contentDeferred = enriched.recorded;
  let contentAttempted = enriched.attempted;
  let fillRecordFailed = enriched.recordFailed;

  // ── extra scopes (re-listed whole each pass; no cursor, no events) ──
  let extraScopesWalked = 0;
  let extraScopesDeferred = 0;
  let extraError: string | undefined;
  /** Files listed again unchanged: in the index already, with their text. */
  let keptUnchanged = 0;
  const knownFiles: KnownFiles[] = [];
  const scopeByObjectId = new Map<string, string>();
  const extra: Record<string, unknown> = {};
  if (budget.includeExtraScopes !== false && adapter.extraScopes) {
    let plan: Awaited<ReturnType<NonNullable<typeof adapter.extraScopes>>> = null;
    try {
      plan = await adapter.extraScopes(ctx);
    } catch (err) {
      console.warn(`${label} extra-scope planning failed for ${walkKey}; skipping them this pass:`, errMsg(err));
    }
    if (plan) {
      const result: ExtraScopesResult = { walked: [], deferredFrom: null, deferred: 0, errors: [] };
      // Files waiting for text keep a share of the pass, and so does splitting
      // a batch that failed last time: listing stops early.
      const listDeadline = extraScopeDeadline(startBy, budget, now, (walkFills.waiting ?? 0) + contentDeferred);
      const listCtx = listDeadline ? { ...ctx, deadline: listDeadline } : ctx;
      const scopeEnrichDeadline =
        listDeadline && enrichDeadline ? { at: Math.min(listDeadline.at, enrichDeadline.at) } : enrichDeadline;
      const keepText = canKeepText(store, ctx);
      for (const [i, sc] of plan.scopes.entries()) {
        if (deadlinePassed(listDeadline, now)) {
          result.deferred = plan.scopes.length - i;
          result.deferredFrom = sc.id;
          break;
        }
        try {
          const entries = await sc.list(listCtx);
          const files = keepText && entries.length > 0 ? await KnownFiles.load(store, walkKey, sc.id, label) : undefined;
          // Reading permissions is the slow part of a listing, so it stops at
          // the listing's deadline too. What it does not reach is read the
          // next time the scope lists it, hence the order.
          const ordered = files ? files.newFirst(entries, (e) => adapter.objectIdOf(e, ctx)) : entries;
          const stamped = await stampEntries(adapter, listCtx, ordered);
          // A re-listed scope has no cursor to hold: an unresolved file is
          // skipped this pass and read again on the next one.
          skipped += stamped.skipped + stamped.unresolved;
          for (const [id, mime] of stamped.mimes) {
            mimeByObjectId.set(id, mime);
            if (files) scopeByObjectId.set(id, sc.id);
          }
          // A file the index holds in this version keeps its text: only its
          // permissions are written.
          let toImport = stamped.objects;
          const kindOf = (o: IndexedFileObject) => contentKindFor(adapter, ctx, o, mimeByObjectId.get(o.objectID) ?? '');
          if (files && toImport.length > 0) {
            const oweUpdate = (o: IndexedFileObject) => oweImport(store, walkKey, owed, o, mimeByObjectId.get(o.objectID) ?? '', true, sc.id);
            // An owed file is written from its own record: bring that up to
            // date, and do not read a text the import below would not write.
            const waiting = toImport.filter((o) => owed.has(o.objectID));
            toImport = toImport.filter((o) => !owed.has(o.objectID));
            for (const o of waiting) {
              if (owed.get(o.objectID)!.aclOnly && files.has(o, kindOf(o))) await oweUpdate(o);
              else {
                objects.push(o);
                files.set(o, kindOf(o));
              }
            }
            const kept = toImport.filter((o) => files.has(o, kindOf(o)));
            const past = mayOwe ? { owe: oweUpdate, remainingMs: () => remainingBudgetMs(deadline, now), label } : undefined;
            const missing = new Set(await patchKeptFiles(store, env, kept, past));
            const keep = new Set(kept.filter((o) => !missing.has(o)));
            toImport = toImport.filter((o) => !keep.has(o));
            keptUnchanged += keep.size;
          }
          const scopeEnriched = await enrichObjectsWithContent(adapter, store, ctx, toImport, {
            mimeByObjectId,
            budget: extractBudget,
            throttled,
            relistedScope: sc.id,
            ...(scopeEnrichDeadline ? { deadline: scopeEnrichDeadline } : {}),
            ...(budget.binaryStartReserveMs !== undefined ? { binaryStartReserveMs: budget.binaryStartReserveMs } : {}),
          });
          contentDeferred += scopeEnriched.recorded;
          contentAttempted += scopeEnriched.attempted;
          fillRecordFailed ??= scopeEnriched.recordFailed;
          objects.push(...toImport);
          if (files) {
            // One left to a job that may be reading an older version is not
            // remembered: the next listing asks for its text again.
            const left = new Set(scopeEnriched.leftToJob);
            for (const o of toImport) if (!left.has(o.objectID)) files.set(o, kindOf(o));
            knownFiles.push(files);
          }
          result.walked.push(sc.id);
        } catch (err) {
          if (isDeadlineError(adapter, err)) {
            result.deferred = plan.scopes.length - i;
            result.deferredFrom = sc.id;
            break;
          }
          console.warn(`${label} extra scope ${sc.id} failed for ${walkKey}; skipping it:`, errMsg(err));
          result.errors.push(errMsg(err));
        }
      }
      extraScopesWalked = result.walked.length;
      extraScopesDeferred = result.deferred;
      if (result.errors.length > 0) extraError = `${plan.errorCode ?? 'extra_scope_failed'}: ${result.errors[0]}`;
      if (plan.finish) {
        try {
          const fields = await plan.finish(result);
          if (fields) Object.assign(extra, fields);
        } catch (err) {
          console.warn(`${label} extra-scope finish failed for ${walkKey}:`, errMsg(err));
        }
      }
    }
  }
  const base = (): FileIndexingOutcome => ({
    ...emptyOutcome(),
    skipped,
    unresolved,
    pagesWalked,
    extraScopesWalked,
    ...(extraScopesDeferred > 0 ? { extraScopesDeferred } : {}),
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
    ...(owed.size > 0 ? { importOwed: owed.size } : {}),
  });

  // ── a content gap nothing would come back for keeps the cursor (sprigr-apps#2702) ──
  if (fillRecordFailed !== undefined) {
    const detail = `content_fill_record_failed: ${fillRecordFailed}`;
    await store.recordError(scope, detail);
    return { ...base(), error: detail };
  }

  // ── import BEFORE the cursor ──
  let indexed = 0;
  const owe = (o: IndexedFileObject) =>
    oweImport(store, walkKey, owed, o, mimeByObjectId.get(o.objectID) ?? '', false, scopeByObjectId.get(o.objectID));
  if (objects.length > 0) {
    try {
      // The drain must attach its text to THIS metadata (sprigr-apps#2291).
      await refreshPendingExtractions(store, objects);
      // An owed record is imported from its own row: give it this version.
      for (const o of objects) {
        if (owed.has(o.objectID)) await owe(o);
      }
    } catch (err) {
      const detail = `pending_extraction_refresh_failed: ${errMsg(err)}`;
      await store.recordError(scope, detail);
      return { ...base(), error: detail };
    }
    try {
      if (mayOwe) {
        // Later occurrences win: an owed record must be the newest version.
        const latest = [...new Map(objects.map((o) => [o.objectID, o])).values()];
        const byId = new Map(latest.map((o) => [o.objectID, o]));
        const alreadyOwed = new Set(owed.keys());
        let landed = false;
        for (let i = 0; i < latest.length; i += MAX_OBJECTS_PER_IMPORT) {
          const r: WritePastFailuresResult = await writePastFailures(latest.slice(i, i + MAX_OBJECTS_PER_IMPORT), {
            write: async (batch) => ({ updated: await importFileObjects(env, batch, { label }), skippedMissing: 0 }),
            owed: alreadyOwed,
            owe: (id) => owe(byId.get(id)!),
            landed,
            remainingMs: () => remainingBudgetMs(deadline, now),
            label,
          });
          indexed += r.updated;
          landed = r.landed;
        }
      } else {
        indexed = await importFileObjects(env, objects, { label });
      }
    } catch (err) {
      const detail = `import_failed: ${errMsg(err)}`;
      await store.recordError(scope, detail);
      return { ...base(), error: detail };
    }
  }
  indexed += keptUnchanged;
  for (const files of knownFiles) await files.save();

  // ── seen set, after the import (a seen ID never outruns its row) ──
  if (walkActive && seenIds.length > 0) {
    try {
      await store.recordWalkSeen(walkKey, seenIds);
    } catch (err) {
      const detail = `walk_seen_record_failed: ${errMsg(err)}`;
      await store.recordError(scope, detail);
      return { ...base(), indexed, error: detail };
    }
  }

  // ── deletions: a removal is reported once, so a failed delete keeps the cursor ──
  const removed = pages.flatMap((p) => p.removed);
  const data = env.SPRIGR?.data;
  if (removed.length > 0 && data?.delete) {
    const ids = removed.map((r) => r.objectID);
    try {
      for (let i = 0; i < ids.length; i += MAX_OBJECTS_PER_IMPORT) {
        await data.delete(ids.slice(i, i + MAX_OBJECTS_PER_IMPORT), { withAcl: true });
      }
      await forgetPendingExtractions(store, ids);
      await forgetOwedImports(store, owed, ids);
    } catch (err) {
      const detail = `delete_failed: ${errMsg(err)}`;
      await store.recordError(scope, detail);
      return { ...base(), indexed, error: detail };
    }
  }

  // ── full-walk reconcile, still before the cursor ──
  let reconciled: number | undefined;
  let emptyWalkFollowUp = false;
  if (walkComplete && inFullWalk) {
    // Only for the walk this pass belongs to (sprigr-apps#2304): if another
    // invocation completed or restarted it meanwhile, its reconcile already
    // ran against the whole seen set and ours would run against an empty one.
    const current = await store.load(scope).catch(() => null);
    const startPos = resumeMode ? row.walk_list_token : row.cursor;
    const curPos = current ? (resumeMode ? current.walk_list_token : current.cursor) : undefined;
    const stillOurs = current !== null && current.full_walk_active === 1 && curPos === startPos;
    if (!stillOurs) {
      console.warn(`${label} reconcile skipped for ${walkKey}: the walk state moved under this run; nothing deleted`);
    } else {
      try {
        // sprigr-apps#2690: the walk reached its final page with no error,
        // cut or hold (walkComplete) AND established a cursor. That alone is
        // not enough to wipe an account on an empty seen set: the reconcile
        // also needs a second such walk, each confirmed by the adapter's
        // confirmEmpty when it has one.
        const rec = await reconcileWalkDetailed(adapter, store, ctx, { completedWalk: nextCursor !== null, owed });
        reconciled = rec.removed;
        emptyWalkFollowUp = rec.followUpWalk;
      } catch (err) {
        const detail = `reconcile_failed: ${errMsg(err)}`;
        await store.recordError(scope, detail);
        return { ...base(), indexed, error: detail };
      }
    }
  }

  // ── events: incremental passes only (a full walk is history, not news) ──
  let eventsEmitted: number | undefined;
  let eventsHeld = false;
  if (!walkActive) {
    const names = fileEventNames(adapter.eventPrefix);
    const events: FileEvent[] = [];
    for (const [pi, rec] of pages.entries()) {
      if (heldPage !== null && pi >= heldPage) break;
      for (const o of objects.slice(rec.from, rec.to)) {
        if (o.isFolder === 'true') continue;
        if (adapter.emitsEventsFor && !adapter.emitsEventsFor(o)) continue;
        const idField = adapter.eventIdField;
        events.push({
          name: o.createdAt && o.createdAt === o.modifiedAt ? names.created : names.updated,
          page: pi,
          payload: {
            name: o.name ?? '',
            path: o.path ?? '',
            webUrl: o.webUrl ?? '',
            mimeType: o.mimeType ?? '',
            size: o.size ?? 0,
            ...(idField ? { [idField]: o[idField] ?? '' } : {}),
            driveId: o.driveId ?? '',
            source: o.source ?? '',
            modifiedAt: o.modifiedAt ?? '',
            modifiedBy: o.modifiedBy ?? '',
            objectID: o.objectID,
          },
        });
      }
      for (const r of rec.removed) {
        events.push({
          name: names.deleted,
          page: pi,
          payload: { ...r },
          ...(adapter.claimDeletedEvent ? { claimObjectID: r.objectID } : {}),
        });
      }
    }
    const emitted = await emitFileEvents(env, events, {
      deadline: { at: now() + (budget.emitBudgetMs ?? EMIT_BUDGET_MS) },
      now,
      label,
      ...(adapter.claimDeletedEvent ? { claim: (id: string) => adapter.claimDeletedEvent!(id, ctx) } : {}),
      ...(adapter.releaseDeletedEvent ? { release: (id: string) => adapter.releaseDeletedEvent!(id, ctx) } : {}),
    });
    eventsEmitted = emitted.emitted;
    if (emitted.firstUnattemptedPage !== null) {
      // sprigr-apps#2521: resume at the first page we could not announce.
      nextCursor = pages[emitted.firstUnattemptedPage]!.cursorBefore;
      eventsHeld = true;
    }
  }

  // ── move the cursor ──
  const held = heldPage !== null || eventsHeld;
  if (resumeMode && inFullWalk && !walkComplete) {
    await store.recordWalkProgress(scope, {
      listToken: walkListToken,
      startToken: walkListToken ? walkStartToken : null,
      indexed,
      skipped,
    });
  } else if (emptyWalkFollowUp) {
    // A NULL cursor makes the next pass a fresh full walk (both encodings),
    // instead of waiting for someone to toggle indexing (sprigr-apps#2690).
    await store.recordSuccess(scope, null, indexed, skipped);
  } else {
    const cursor = nextCursor ?? row.cursor;
    // sprigr-app-kit#292: a caught-up pass would rewrite the same row every
    // fire. Skip it inside the heartbeat; anything that moved still writes.
    const age = row.last_indexed_at === null ? null : now() - row.last_indexed_at;
    const unchanged =
      cursor === row.cursor &&
      indexed === 0 &&
      skipped === 0 &&
      unresolved === 0 &&
      !walkActive &&
      !held &&
      extraError === undefined &&
      !row.walk_list_token &&
      !row.walk_start_token &&
      row.last_status === 'ok' &&
      !row.last_error &&
      age !== null &&
      age >= 0 &&
      age < (budget.cursorHeartbeatMs ?? CURSOR_HEARTBEAT_MS);
    if (!unchanged) await store.recordSuccess(scope, cursor, indexed, skipped);
  }
  if (store.hasHeldSinceColumn) {
    if (heldPage !== null && heldSince === null) await store.setUnresolvedHeldSince(scope, now());
    else if (heldPage === null && heldSince !== null) await store.setUnresolvedHeldSince(scope, null);
  }

  const problems: string[] = [];
  if (extraError) problems.push(extraError);
  if (heldPage !== null) {
    problems.push(
      `permissions_unresolved: ${unresolved} file(s) could not have their permissions read; the cursor holds so they are retried next run`,
    );
  } else if (releasedUnresolved > 0) {
    problems.push(
      `permissions_unresolved_released: ${releasedUnresolved} file(s) skipped after the cursor was held for ${Math.round(maxHold / 60_000)} min`,
    );
  }
  const error = problems.length > 0 ? problems.join('; ') : undefined;
  if (error) await store.recordError(scope, error);

  // ── content fills: after the cursor, inside what is left of the deadline ──
  // A pass whose walk fetched no text (nothing changed, or only metadata)
  // gives the drain the larger idle slice; it needs a deadline to bound it.
  const idle = deadline !== undefined && !cut && contentAttempted === 0 && contentDeferred === 0;
  // The walk's COUNT still holds when nothing this pass could have queued or
  // forgotten a fill row: no objects, no removals, no reconcile (#292).
  const queueUntouched = objects.length === 0 && removed.length === 0 && reconciled === undefined;
  const knownPending = queueUntouched ? walkFills.waiting : undefined;
  const fill = await runContentFills(adapter, store, ctx, budget, {
    budget: extractBudget,
    throttled,
    label,
    idle,
    ...(knownPending !== undefined ? { knownPending } : {}),
  });

  return {
    ...base(),
    indexed,
    ...(contentDeferred > 0 ? { contentDeferred } : {}),
    ...(fill.filled > 0 ? { contentFilled: fill.filled } : {}),
    ...(fill.pending !== undefined ? { contentPending: fill.pending } : {}),
    ...(reconciled !== undefined ? { reconciled } : {}),
    ...(emptyWalkFollowUp ? { emptyWalkFollowUp: true } : {}),
    ...(eventsEmitted !== undefined ? { eventsEmitted } : {}),
    ...(cut ? { cut: true } : {}),
    ...(held ? { held: true } : {}),
    ...(error ? { error } : {}),
  };
}

/**
 * The deadline the walk's content fetches stop STARTING at. With fills on, a
 * deadline, and a backlog already waiting, it is the pass deadline less the
 * drain's slice (at most half of what is left), so the drain keeps its share
 * of a busy pass (sprigr-apps#2725: on 0.1.2 a 200-file walk used the whole
 * tick and the 91 rows already waiting got nothing). Files the walk does not
 * start are recorded for a fill, the same as at the deadline, and the drain
 * fetches them concurrently. Otherwise the pass deadline, unchanged. One
 * COUNT read, only on a pass that may drain; `waiting` hands it to the drain.
 */
async function walkContentDeadline(
  store: FileIndexingStore,
  ctx: FileIndexingContext<any>,
  deadline: Deadline | undefined,
  budget: IndexActorFilesBudget,
  now: () => number,
  label: string,
  /** The count, when the pass already read it. */
  known?: number,
): Promise<{ deadline: Deadline | undefined; waiting?: number }> {
  const sliceMs = budget.contentFillBudgetMs ?? CONTENT_FILL_BUDGET_MS;
  const seen = known === undefined ? {} : { waiting: known };
  if (!deadline || sliceMs <= 0 || !ctx.walkKey || !store.countPendingContentFills) return { deadline, ...seen };
  const left = deadline.at - now();
  if (left <= 0) return { deadline, ...seen };
  let waiting: number;
  try {
    waiting = known ?? (await store.countPendingContentFills(contentFillToken(ctx.walkKey)));
  } catch (err) {
    console.warn(`${label} content-fill count failed for ${ctx.walkKey}; the walk keeps the whole deadline:`, errMsg(err));
    return { deadline };
  }
  if (waiting === 0) return { deadline, waiting };
  return { deadline: { at: deadline.at - Math.min(sliceMs, Math.floor(left / 2)) }, waiting };
}

/**
 * When the extra scopes stop listing. A listing can take all the time it is
 * given, on every pass, so with files waiting for text it leaves the drain its
 * slice plus the reserve a binary needs to start, at most half of what is
 * left. Otherwise the pass deadline.
 */
function extraScopeDeadline(
  deadline: Deadline | undefined,
  budget: IndexActorFilesBudget,
  now: () => number,
  waiting: number,
): Deadline | undefined {
  const sliceMs = budget.contentFillBudgetMs ?? CONTENT_FILL_BUDGET_MS;
  if (!deadline || sliceMs <= 0 || waiting === 0) return deadline;
  const left = Math.max(0, deadline.at - now());
  return { at: deadline.at - Math.min(sliceMs + DEFAULT_FILL_BINARY_START_RESERVE_MS, Math.floor(left / 2)) };
}

/**
 * The end-of-pass content-fill step: count this scope's waiting rows, drain a
 * bounded batch if there are any, report what is left, and log the outcome
 * through `env.SPRIGR.log` when the app has it. Never throws: a store failure
 * here only leaves the count unknown.
 */
async function runContentFills<TEntry, TEnv extends FileIndexingEnv>(
  adapter: FileSourceAdapter<TEntry, TEnv>,
  store: FileIndexingStore,
  ctx: FileIndexingContext<TEnv>,
  budget: IndexActorFilesBudget,
  shared: { budget: ExtractionBudget; throttled: Set<string>; label: string; idle: boolean; knownPending?: number },
): Promise<{ filled: number; pending?: number }> {
  if (!storeSupportsContentFills(store) || !ctx.walkKey || !store.countPendingContentFills) return { filled: 0 };
  const token = contentFillToken(ctx.walkKey);
  let pending: number;
  if (shared.knownPending !== undefined) {
    pending = shared.knownPending;
  } else {
    try {
      pending = await store.countPendingContentFills(token);
    } catch (err) {
      console.warn(`${shared.label} content-fill count failed for ${ctx.walkKey}:`, errMsg(err));
      return { filled: 0 };
    }
  }
  const busySliceMs = budget.contentFillBudgetMs ?? CONTENT_FILL_BUDGET_MS;
  if (pending === 0 || busySliceMs <= 0) return { filled: 0, pending };
  let sliceMs = shared.idle
    ? (budget.idleContentFillBudgetMs ?? Math.max(busySliceMs, IDLE_CONTENT_FILL_BUDGET_MS))
    : busySliceMs;
  const share = budget.contentFillScopesLeft;
  if (ctx.deadline && share !== undefined && share > 1) {
    sliceMs = Math.min(sliceMs, Math.max(0, Math.floor(remainingBudgetMs(ctx.deadline, ctx.now) / share)));
  }
  const startedAt = ctx.now();
  const out: ContentFillOutcome = await drainContentFills(adapter, store, ctx, {
    ...(ctx.deadline ? { deadline: ctx.deadline } : {}),
    budgetMs: sliceMs,
    ...(budget.maxContentFills !== undefined ? { maxFills: budget.maxContentFills } : {}),
    ...(budget.contentFillConcurrency !== undefined
      ? { concurrency: budget.contentFillConcurrency }
      : shared.idle
        ? { concurrency: IDLE_CONTENT_FILL_CONCURRENCY }
        : {}),
    budget: shared.budget,
    ...(shared.idle ? { maxBinaries: budget.idleContentFillMaxBinaries ?? IDLE_CONTENT_FILL_MAX_BINARIES } : {}),
    throttled: shared.throttled,
    label: shared.label,
    ...(budget.binaryStartReserveMs !== undefined ? { binaryStartReserveMs: budget.binaryStartReserveMs } : {}),
  });
  const left = Math.max(0, pending - out.filled - out.converted - out.dropped);
  await logContentFillOutcome(ctx, shared.label, {
    filled: out.filled,
    converted: out.converted,
    dropped: out.dropped,
    waiting: out.waiting,
    not_started: out.deferred,
    pending_before: pending,
    pending: left,
    slice_ms: sliceMs,
    idle: shared.idle,
    peak_in_flight: out.peakInFlight,
    elapsed_ms: ctx.now() - startedAt,
    ...(out.error ? { error: out.error.slice(0, 300) } : {}),
  });
  return { filled: out.filled, pending: left };
}

/** One `file_indexing.content_fill` row per drain, when the env can log
 *  (sprigr-apps#2725: 0.1.2's pass outcome reached no system log, so the
 *  drain rate could only be read from D1). Analytics Engine, not D1: no
 *  write bill. Never throws. */
async function logContentFillOutcome(
  ctx: FileIndexingContext<any>,
  label: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  const log = ctx.env.SPRIGR?.log;
  if (typeof log !== 'function') return;
  try {
    await log.call(ctx.env.SPRIGR, {
      level: 'info',
      category: 'file_indexing.content_fill',
      summary: `content fill: ${String(metadata.filled)} filled, ${String(metadata.pending)} still waiting`,
      metadata: { walk_key: ctx.walkKey, ...metadata },
    });
  } catch (err) {
    console.warn(`${label} content-fill log failed:`, errMsg(err));
  }
}

/** Consecutive completed empty walks (each confirmed, when the adapter has
 *  confirmEmpty) before an empty walk deletes rows (sprigr-apps#2690).
 *  The first only records the marker and asks for another full walk; the
 *  second purges. */
export const EMPTY_WALKS_BEFORE_PURGE = 2;

/**
 * The walk-seen key holding a scope's empty-walk marker: one row per
 * consecutive completed, confirmed empty walk, object ids `walk:1`, `walk:2`,
 * and so on. It lives in the walk-seen table every app already has, under a
 * key no real walk key takes (they are actor keys, `u:` / `a:`, optionally
 * behind a connection), so it needs no migration, and `clearWalkSeen(walkKey)`
 * at the start and end of a walk leaves it alone.
 */
export function emptyWalkMarkerKey(walkKey: string): string {
  return `${walkKey}#empty-walk`;
}

/**
 * Remove index rows whose source files no longer exist, at the completion of
 * a FULL walk: list the index under each reconcile prefix and delete what the
 * walk's seen set lacks. Diff-of-listing only, so a truncated listing heals
 * less, never deletes wrongly. With install-scoped objectIDs it deletes only
 * when no other actor indexes the install (another actor's rows would look
 * unseen). Feature-detected: without listIds + delete it skips with a warning.
 * Always clears the seen set and the walk marker. THROWS on a listing or
 * delete failure so the caller keeps the cursor. Emits no events.
 *
 * An EMPTY seen set (sprigr-apps#2690: the user emptied the drive) is where a
 * broken listing would do the most harm, since every row would look stale.
 * Rows go only when ALL of these hold:
 *   1. `opts.completedWalk`: the caller saw the walk reach its final page with
 *      no error, cut or hold, and establish a cursor;
 *   2. when the adapter implements `confirmEmpty`, it resolves true now (false
 *      or a throw deletes nothing and leaves the marker where it was; a throw
 *      propagates, so the caller keeps its cursor and walks again). Without
 *      the hook the walks alone decide;
 *   3. this is the EMPTY_WALKS_BEFORE_PURGE-th consecutive such walk, counted
 *      by the marker under `emptyWalkMarkerKey`. The first only records the
 *      marker and returns `followUpWalk: true`; any completed walk that sees
 *      entries clears it.
 * The purge itself lists each prefix (`reconcilePrefixes([], ctx)` when the
 * adapter has it, else `objectIdPrefix(ctx)`), warns with the prefix and row
 * count, and deletes PURGE_DELETE_CHUNK ids at a time while at least
 * MIN_PURGE_LEG_MS of `ctx.deadline` is left. A cut or truncated listing keeps
 * the marker and asks for another walk, whose own confirmation resumes it.
 * With nothing listed under the prefixes there is nothing to protect, so the
 * marker is cleared and confirmEmpty is not asked.
 */
export async function reconcileWalk<TEntry, TEnv extends FileIndexingEnv>(
  adapter: FileSourceAdapter<TEntry, TEnv>,
  store: FileIndexingStore,
  ctx: FileIndexingContext<TEnv>,
  opts: { completedWalk?: boolean } = {},
): Promise<number> {
  return (await reconcileWalkDetailed(adapter, store, ctx, opts)).removed;
}

interface ReconcileResult {
  removed: number;
  /** Ask the caller to make the next pass a full walk (empty-walk path). */
  followUpWalk: boolean;
}

async function reconcileWalkDetailed<TEntry, TEnv extends FileIndexingEnv>(
  adapter: FileSourceAdapter<TEntry, TEnv>,
  store: FileIndexingStore,
  ctx: FileIndexingContext<TEnv>,
  opts: { completedWalk?: boolean; owed?: OwedImports },
): Promise<ReconcileResult> {
  const label = adapter.logLabel ?? DEFAULT_LABEL;
  const data = ctx.env.SPRIGR?.data;
  const owed: OwedImports = opts.owed ?? new Map();
  /** Owed records are this scope's own, so what the walk did not see is gone. */
  const forgetOwed = (under: string[], seen: ReadonlySet<string>) =>
    forgetOwedImports(
      store,
      owed,
      [...owed.keys()].filter((id) => !seen.has(id) && under.some((p) => id.startsWith(p))),
    );
  let removed = 0;
  let followUpWalk = false;
  if (data?.listIds && data.delete) {
    const seen = await store.listWalkSeen(ctx.walkKey);
    const seenSet = new Set(seen);
    const emptyWalk = seenSet.size === 0;
    let prefixes: string[] = [];
    if (!emptyWalk || opts.completedWalk === true) {
      prefixes = adapter.reconcilePrefixes ? adapter.reconcilePrefixes(seen, ctx) : [adapter.objectIdPrefix(ctx)];
      if (!emptyWalk) await forgetOwed(prefixes, seenSet);
      if (!adapter.objectIdsActorScoped && prefixes.length > 0) {
        const others = await store.countOtherActors(ctx.scope);
        if (others > 0) {
          console.warn(
            `${label} reconcile skipped for ${ctx.walkKey}: ${others} other actor(s) index this install and objectIDs are not actor-scoped, so unseen rows may belong to another actor`,
          );
          prefixes = [];
        }
      }
    }
    if (emptyWalk) {
      if (prefixes.length > 0) {
        const out = await purgeConfirmedEmptyWalk(adapter, store, ctx, data, prefixes, label);
        removed += out.removed;
        followUpWalk = out.followUpWalk;
        if (out.settled) await forgetOwed(prefixes, seenSet);
      }
    } else {
      // A walk that saw entries ends any run of empty walks.
      await store.clearWalkSeen(emptyWalkMarkerKey(ctx.walkKey));
      for (const prefix of prefixes) {
        const listing = await data.listIds(prefix, { withAcl: true });
        if (listing.truncated) {
          console.warn(`${label} reconcile listing truncated for ${prefix}; healing the listed subset only`);
        }
        const stale = listing.objectIDs.filter((id) => id.startsWith(prefix) && !seenSet.has(id));
        for (let i = 0; i < stale.length; i += MAX_OBJECTS_PER_IMPORT) {
          await data.delete(stale.slice(i, i + MAX_OBJECTS_PER_IMPORT), { withAcl: true });
        }
        await forgetPendingExtractions(store, stale);
        removed += stale.length;
      }
    }
    const plainPrefix = adapter.plainIndexSweepPrefix?.(ctx);
    if (plainPrefix) {
      const plain = await data.listIds(plainPrefix, { withAcl: false });
      for (let i = 0; i < plain.objectIDs.length; i += MAX_OBJECTS_PER_IMPORT) {
        await data.delete(plain.objectIDs.slice(i, i + MAX_OBJECTS_PER_IMPORT), { withAcl: false });
      }
      removed += plain.objectIDs.length;
    }
    if (removed > 0) console.log(`${label} reconcile removed ${removed} stale rows for ${ctx.walkKey}`);
  } else {
    console.warn(
      `${label} reconcile skipped for ${ctx.walkKey}: data.listIds/delete unavailable (platform predates the list-ids surface)`,
    );
  }
  await store.clearWalkSeen(ctx.walkKey);
  await store.setFullWalkActive(ctx.scope, false);
  return { removed, followUpWalk };
}

/** The empty-walk half of the reconcile (sprigr-apps#2690); see reconcileWalk. */
async function purgeConfirmedEmptyWalk<TEntry, TEnv extends FileIndexingEnv>(
  adapter: FileSourceAdapter<TEntry, TEnv>,
  store: FileIndexingStore,
  ctx: FileIndexingContext<TEnv>,
  /** The caller checked that listIds and delete exist. */
  data: FileIndexingDataApi,
  prefixes: string[],
  label: string,
): Promise<ReconcileResult & { settled?: boolean }> {
  const markerKey = emptyWalkMarkerKey(ctx.walkKey);
  const listings: Array<{ prefix: string; ids: string[]; truncated: boolean }> = [];
  for (const prefix of prefixes) {
    const listing = await data.listIds!(prefix, { withAcl: true });
    listings.push({
      prefix,
      ids: listing.objectIDs.filter((id) => id.startsWith(prefix)),
      truncated: listing.truncated === true,
    });
  }
  if (listings.every((l) => l.ids.length === 0 && !l.truncated)) {
    // Nothing indexed under the prefixes: nothing to protect or delete.
    await store.clearWalkSeen(markerKey);
    return { removed: 0, followUpWalk: false, settled: true };
  }
  const held = listings.reduce((n, l) => n + l.ids.length, 0);
  // Without the hook the two consecutive completed walks are the whole proof
  // (0.1.3 purged after one). Throws propagate: the caller records
  // reconcile_failed and keeps its cursor.
  const confirmed = adapter.confirmEmpty ? await adapter.confirmEmpty(ctx) : true;
  if (confirmed !== true) {
    console.warn(
      `${label} empty walk for ${ctx.walkKey}: confirmEmpty says the account is not empty; ${held} row(s) kept, marker unchanged`,
    );
    return { removed: 0, followUpWalk: false };
  }
  const marks = (await store.listWalkSeen(markerKey)).length;
  await store.recordWalkSeen(markerKey, [`walk:${marks + 1}`]);
  if (marks + 1 < EMPTY_WALKS_BEFORE_PURGE) {
    console.warn(
      `${label} empty walk ${marks + 1} of ${EMPTY_WALKS_BEFORE_PURGE} for ${ctx.walkKey}: ${held} row(s) kept until the next full walk confirms it; that walk is requested`,
    );
    return { removed: 0, followUpWalk: true };
  }
  let removed = 0;
  let incomplete = false;
  for (const l of listings) {
    if (l.truncated) incomplete = true;
    if (l.ids.length === 0) continue;
    console.warn(
      `${label} purging ${l.ids.length}${l.truncated ? '+' : ''} row(s) under ${l.prefix} for ${ctx.walkKey}: ${marks + 1} consecutive completed full walks saw nothing${adapter.confirmEmpty ? ' and confirmEmpty agreed' : ''}`,
    );
    for (let i = 0; i < l.ids.length; i += PURGE_DELETE_CHUNK) {
      if (budgetBelow(MIN_PURGE_LEG_MS, ctx.deadline, ctx.now)) {
        incomplete = true;
        break;
      }
      const chunk = l.ids.slice(i, i + PURGE_DELETE_CHUNK);
      await data.delete!(chunk, { withAcl: true });
      removed += chunk.length;
      await forgetPendingExtractions(store, chunk);
    }
  }
  if (incomplete) {
    // Resume on the next full walk, which confirms the account empty again
    // first. No re-list in this pass: a read right after a delete can still
    // return deleted ids.
    console.warn(`${label} empty-walk purge for ${ctx.walkKey} not finished (deadline or truncated listing); another full walk is requested`);
    return { removed, followUpWalk: true };
  }
  await store.clearWalkSeen(markerKey);
  return { removed, followUpWalk: false, settled: true };
}

/** Rows in the ACL index under `prefix`, read from the index itself (the
 *  files_indexed column is a running total of imports, not a count). Null
 *  when the platform has no listIds; throws when the listing fails. */
export async function countIndexedItems(
  env: FileIndexingEnv,
  prefix: string,
): Promise<{ total: number; truncated: boolean } | null> {
  const listIds = env.SPRIGR?.data?.listIds;
  if (!listIds) return null;
  const listing = await listIds(prefix, { withAcl: true });
  let total = 0;
  for (const id of listing.objectIDs) if (id.startsWith(prefix)) total++;
  return { total, truncated: listing.truncated };
}

/** What one purgeIndexPrefix pass did (0.1.1 shape, sprigr-app-kit#99). */
export interface PurgePrefixResult {
  /** Ids a delete was issued for in THIS pass, including the chunks deleted
   *  before a failure. */
  removed: number;
  /** True only when the listing was whole, every listed id was deleted, and
   *  nothing failed. Equals `!truncated && !cut && !error && !unavailable`.
   *  Kept from 0.1.0. */
  complete: boolean;
  /** The listing stopped at the platform's cap: more ids remain beyond it. */
  truncated: boolean;
  /** The deadline left less than MIN_PURGE_LEG_MS before every listed id was
   *  deleted. */
  cut: boolean;
  /** The platform has no listIds/delete surface; nothing was attempted. */
  unavailable?: boolean;
  /** The listing, a delete, or the pending-extraction cleanup failed; the
   *  pass stopped there. `removed` still counts what went before it. */
  error?: string;
}

/**
 * Delete every ACL-index row under `prefix`: one listing, then deletes of
 * PURGE_DELETE_CHUNK ids, dropping matching pending extractions with each
 * chunk, stopping when less than MIN_PURGE_LEG_MS of the deadline is left.
 * When `complete` is false (`truncated`, `cut` or `error` says why), call
 * again on a later pass: an index read straight after a delete can still
 * return deleted ids, so do not re-list in the same pass.
 *
 * Never throws (0.1.1; 0.1.0 threw on a listing or delete failure and lost
 * the partial `removed` count). A failure comes back in `error`, with
 * `complete: false`, so a caller that records failures must read `error`.
 */
export async function purgeIndexPrefix(
  env: FileIndexingEnv,
  store: FileIndexingStore,
  prefix: string,
  opts: { deadline?: Deadline; now?: () => number } = {},
): Promise<PurgePrefixResult> {
  const now = opts.now ?? Date.now;
  const data = env.SPRIGR?.data;
  if (!data?.listIds || !data.delete) return { removed: 0, complete: false, truncated: false, cut: false, unavailable: true };
  let removed = 0;
  let truncated = false;
  let cut = false;
  try {
    const listing = await data.listIds(prefix, { withAcl: true });
    truncated = listing.truncated === true;
    const ids = listing.objectIDs.filter((id) => id.startsWith(prefix));
    for (let i = 0; i < ids.length; i += PURGE_DELETE_CHUNK) {
      if (budgetBelow(MIN_PURGE_LEG_MS, opts.deadline, now)) {
        cut = true;
        break;
      }
      const chunk = ids.slice(i, i + PURGE_DELETE_CHUNK);
      await data.delete(chunk, { withAcl: true });
      removed += chunk.length;
      await forgetPendingExtractions(store, chunk);
    }
  } catch (err) {
    return { removed, complete: false, truncated, cut, error: errMsg(err) };
  }
  return { removed, complete: !cut && !truncated, truncated, cut };
}

export interface PurgeActorResult {
  /** Indexing was switched off (the row stays as the opt-out tombstone). */
  disabled: boolean;
  unlinked: boolean;
  prefixes: string[];
  removed: number;
  /** Every prefix was listed in full and deleted. False = call again later,
   *  unless `queued` names the prefixes drainPendingPurges will finish. */
  complete: boolean;
  /** Unfinished prefixes recorded for drainPendingPurges (0.2.4). Empty when
   *  the purge finished, was skipped, or the store has no queue. */
  queued: string[];
  /** Why rows were not purged: install-scoped objectIDs shared with other
   *  actors (google-workspace with more than one indexing user); install-
   *  scoped ids and this actor has no indexing row (nothing in the index is
   *  provably theirs); no listIds/delete surface; or no actor key. */
  purgeSkipped?: 'shared_prefix' | 'no_indexing_row' | 'unavailable' | 'no_actor_key';
  errors: string[];
}

/**
 * Disconnect cleanup (sprigr-apps#2355), in the order that survives a timeout:
 *   1. switch indexing off FIRST, so nothing re-indexes while the rest runs;
 *   2. drop the owner identity link;
 *   3. delete the scope's rows from the ACL index, bounded by `deadline`;
 *   4. clear the walk state.
 * Never throws; every failure is in `errors`, and an incomplete purge reports
 * `complete: false`. The store keeps NO durable purge-pending state: the
 * caller must queue the rest itself (and drain it with purgeIndexPrefix) or
 * tell the user to disconnect again. Write the audit row from the result. With install-scoped objectIDs and other actors indexing, rows
 * cannot be told apart by id, so the purge is skipped (`shared_prefix`):
 * which actor a shared file "belongs to" is a design decision the package
 * does not guess at.
 */
export async function purgeActor<TEntry, TEnv extends FileIndexingEnv>(
  adapter: FileSourceAdapter<TEntry, TEnv>,
  store: FileIndexingStore,
  env: TEnv,
  scope: FileIndexingScope,
  opts: { deadline?: Deadline; now?: () => number; email?: string | null } = {},
): Promise<PurgeActorResult> {
  const result: PurgeActorResult = { disabled: false, unlinked: false, prefixes: [], removed: 0, complete: false, queued: [], errors: [] };
  if (!actorKey(scope.actor)) return { ...result, purgeSkipped: 'no_actor_key' };
  let row: FileIndexingRow | null = null;
  try {
    row = await store.load(scope);
  } catch (err) {
    result.errors.push(`load: ${errMsg(err)}`);
  }
  try {
    result.disabled = await store.disable(scope);
  } catch (err) {
    result.errors.push(`disable: ${errMsg(err)}`);
  }
  // Without a connection the whole actor goes, so every link the owner made
  // on this install is dropped. With one, only that connection's address: an
  // unknown address is left linked rather than unlinking the owner's OTHER
  // connections, which would hide their own files from them.
  const email = opts.email !== undefined ? opts.email : scope.connectionId ? (row?.connected_email ?? null) : null;
  if (scope.connectionId !== undefined && !email) {
    result.errors.push('unlink: no address known for this connection; identity link left in place');
  } else {
    await removeAclIdentityLink(env, scope.actor, email ?? undefined);
    result.unlinked = true;
  }

  const ctx = buildContext(env, store, scope, row ?? blankRow(), opts);
  let prefixes: string[] = [];
  try {
    if (!adapter.objectIdsActorScoped && row === null) {
      // Install-scoped ids (`gw:file:<id>`) name no actor, so the prefix is the
      // WHOLE install's index. With no row this actor never indexed (or its
      // row could not be read): deleting the prefix would wipe rows that are
      // not provably theirs, so nothing is purged.
      result.purgeSkipped = 'no_indexing_row';
    } else {
      prefixes = adapter.purgePrefixes ? await adapter.purgePrefixes(ctx) : [adapter.objectIdPrefix(ctx)];
      if (!adapter.objectIdsActorScoped && (await store.countOtherActors(scope)) > 0) {
        result.purgeSkipped = 'shared_prefix';
        prefixes = [];
      }
    }
  } catch (err) {
    result.errors.push(`prefixes: ${errMsg(err)}`);
    prefixes = [];
  }
  result.prefixes = prefixes;
  const unfinished: string[] = [];
  for (const prefix of prefixes) {
    const r = await purgeIndexPrefix(env, store, prefix, opts);
    result.removed += r.removed;
    if (r.unavailable) result.purgeSkipped = 'unavailable';
    if (!r.complete) unfinished.push(prefix);
    if (r.error !== undefined) result.errors.push(`purge ${prefix}: ${r.error}`);
  }
  result.complete = unfinished.length === 0 && result.errors.length === 0 && !result.purgeSkipped;
  if (unfinished.length > 0 && !result.purgeSkipped && storeSupportsPurgeQueue(store)) {
    try {
      await enqueuePurges(store, scope, unfinished, adapter.objectIdsActorScoped === true);
      result.queued = unfinished;
    } catch (err) {
      result.errors.push(`queue: ${errMsg(err)}`);
    }
  }
  try {
    await store.clearWalkSeen(ctx.walkKey);
    if (ctx.walkKey) await store.clearWalkSeen(emptyWalkMarkerKey(ctx.walkKey));
    if (row) await store.setFullWalkActive(scope, false);
  } catch (err) {
    result.errors.push(`walk_state: ${errMsg(err)}`);
  }
  // The scope's content fills go whatever happened to the rows: with indexing
  // off nothing drains them, and a shared prefix keeps the OTHER actors' rows,
  // whose fills carry their own walk keys (sprigr-apps#2702).
  if (ctx.walkKey && store.deletePendingContentFills) {
    try {
      await forgetContentState(store, ctx.walkKey);
      await store.deletePendingContentFills(importOwedToken(ctx.walkKey));
    } catch (err) {
      result.errors.push(`content_fills: ${errMsg(err)}`);
    }
  }
  return result;
}

export interface DrainPendingPurgesResult {
  /** Queued prefixes finished and dequeued. */
  purged: number;
  /** Rows deleted from the index across every prefix this drain touched. */
  removed: number;
  /** Queued purges dropped without purging: the actor reconnected, another
   *  actor now indexes an install-wide prefix, or the row was unreadable. */
  dropped: number;
  /** Queued purges still waiting after this drain. */
  remaining: number;
  errors: string[];
}

/**
 * Finish the purges purgeActor could not (sprigr-app-kit#96). Call it on each
 * indexing tick, before the walk. Each queued prefix re-checks the guards
 * purgeActor applied: a reconnected actor keeps its rows, and an install-wide
 * prefix is dropped once its actor has no row or another actor indexes. Never
 * throws; stops starting prefixes once the deadline leaves under
 * MIN_PURGE_LEG_MS.
 */
export async function drainPendingPurges(
  store: FileIndexingStore,
  env: FileIndexingEnv,
  opts: { deadline?: Deadline; now?: () => number } = {},
): Promise<DrainPendingPurgesResult> {
  const now = opts.now ?? Date.now;
  const result: DrainPendingPurgesResult = { purged: 0, removed: 0, dropped: 0, remaining: 0, errors: [] };
  if (!storeSupportsPurgeQueue(store)) return result;
  let rows: Awaited<ReturnType<NonNullable<FileIndexingStore['listPendingContentFills']>>>;
  try {
    rows = await store.listPendingContentFills!(PURGE_PENDING_TOKEN, MAX_PURGES_PER_DRAIN);
  } catch (err) {
    result.errors.push(`list: ${errMsg(err)}`);
    return result;
  }
  for (const [i, row] of rows.entries()) {
    if (budgetBelow(MIN_PURGE_LEG_MS, opts.deadline, now)) {
      result.remaining += rows.length - i;
      break;
    }
    try {
      const q = parseQueuedPurge(row);
      const scope: FileIndexingScope | null = q ? { actor: q.actor, ...(q.connectionId !== undefined ? { connectionId: q.connectionId } : {}) } : null;
      const owner = scope ? await store.load(scope) : null;
      const stale =
        !q ||
        !scope ||
        owner?.enabled === 1 ||
        (!q.actorScoped && (owner === null || (await store.countOtherActors(scope)) > 0));
      if (stale) {
        await store.deletePendingExtraction(row.object_id);
        result.dropped++;
        continue;
      }
      const r = await purgeIndexPrefix(env, store, q.prefix, opts);
      result.removed += r.removed;
      if (r.error !== undefined) result.errors.push(`purge ${q.prefix}: ${r.error}`);
      if (r.complete) {
        await store.deletePendingExtraction(row.object_id);
        result.purged++;
      } else {
        // Rotate to the back so one huge prefix cannot starve the others.
        await store.bumpPendingExtraction(row.object_id);
        result.remaining++;
      }
    } catch (err) {
      result.errors.push(`${row.object_id}: ${errMsg(err)}`);
      result.remaining++;
    }
  }
  return result;
}

// ── permission re-stamp (sprigr-apps#2211) ─────────────────────────────

/** Gap between completed re-stamp passes. */
export const ACL_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Pages one scope's re-stamp may walk per tick. */
export const ACL_REFRESH_MAX_PAGES_PER_TICK = 4;
/** Start a re-stamp page only with at least this much of the tick left. */
export const ACL_REFRESH_PAGE_HEADROOM_MS = 10_000;
/** Files tried to see whether any update lands. */
const ACL_PROBE_FILES = 3;

export interface AclRefreshOutcome {
  pages: number;
  /** Rows whose acl_principals changed, as the platform counts them. */
  restamped: number;
  /** Items the index holds no row for (the walk owns creating rows). */
  missing: number;
  /** Items left as stamped: permissions unreadable, or no valid principal. */
  skipped: number;
  completed: boolean;
  /** 0.2.13: files whose update keeps failing, set aside and tried again by
   *  later indexing passes. Absent when none. */
  owed?: number;
  busy?: boolean;
  error?: string;
}

/** Whether a re-stamp pass should run now: only after the first walk
 *  completed, never during a full walk (it re-imports every row anyway). */
export function aclRefreshDue(row: FileIndexingRow, nowMs: number, intervalMs: number = ACL_REFRESH_INTERVAL_MS): boolean {
  if (row.cursor === null || row.full_walk_active === 1) return false;
  if (row.acl_refresh_link) return true;
  const last = row.acl_refresh_completed_at ?? null;
  return last === null || nowMs - last >= intervalMs;
}

type RestampFn = (
  env: FileIndexingEnv,
  patches: Array<{ objectID: string; acl_principals: string[] }>,
) => Promise<{ updated: number; skippedMissing: number }>;

/** Default write: app-sdk `partialUpdateData` with `withAcl`, which refuses a
 *  reply that patched anything but the -acl-files index. */
const defaultRestamp: RestampFn = async (env, patches) => {
  const reply = await partialUpdateData(env as Parameters<typeof partialUpdateData>[0], patches, { withAcl: true });
  return { updated: reply.updated, skippedMissing: reply.skippedMissing };
};

/**
 * Opt-in permission re-stamp for sources whose change feed misses sharing-only
 * changes (OneDrive's delta, measured 2026-10-02). Walks the adapter's own
 * enumeration (`aclRefreshPage`, on its own continuation in the store's
 * acl-refresh columns), resolves principals the same way the walk does, and
 * writes `{ objectID, acl_principals }` patches with `data.partialUpdate`
 * `withAcl`: rows that exist get the new list, nothing is created, and the
 * extracted content is left alone (a whole-row re-import would wipe it).
 * Fail closed: an item whose permissions cannot be read keeps its stamp.
 *
 * A file whose update keeps failing with a 5xx is set aside and the pass goes
 * on (write-past-failures.ts), once an update of another file has landed. It
 * keeps its stamp until a later indexing pass updates it.
 *
 * Returns null when the adapter or store does not support it, or the pass is
 * not due. Never throws for a provider or write failure: the outcome carries
 * `error` and the stored link still points at the first page not re-stamped.
 */
export async function refreshAclPrincipals<TEntry, TEnv extends FileIndexingEnv>(
  adapter: FileSourceAdapter<TEntry, TEnv>,
  store: FileIndexingStore,
  env: TEnv,
  scope: FileIndexingScope,
  opts: {
    deadline?: Deadline;
    now?: () => number;
    intervalMs?: number;
    maxPages?: number;
    pageHeadroomMs?: number;
    restamp?: RestampFn;
  } = {},
): Promise<AclRefreshOutcome | null> {
  const now = opts.now ?? Date.now;
  if (!adapter.aclRefreshPage || !store.hasAclRefreshColumns || !actorKey(scope.actor)) return null;
  const pass = async (): Promise<AclRefreshOutcome | null> => {
    const row = await store.load(scope).catch(() => null);
    if (!row || row.enabled !== 1 || !aclRefreshDue(row, now(), opts.intervalMs)) return null;
    return runAclRefresh(adapter, store, env, scope, row, opts);
  };
  if (!adapter.runExclusive) return pass();
  const guarded = await adapter.runExclusive(scope, store.walkKey(scope), pass, {
    env,
    ...(opts.deadline ? { deadline: opts.deadline } : {}),
    now,
    purpose: 'acl_refresh',
  });
  if (guarded.busy) return { pages: 0, restamped: 0, missing: 0, skipped: 0, completed: false, busy: true };
  return guarded.value;
}

async function runAclRefresh<TEntry, TEnv extends FileIndexingEnv>(
  adapter: FileSourceAdapter<TEntry, TEnv>,
  store: FileIndexingStore,
  env: TEnv,
  scope: FileIndexingScope,
  row: FileIndexingRow,
  opts: {
    deadline?: Deadline;
    now?: () => number;
    maxPages?: number;
    pageHeadroomMs?: number;
    restamp?: RestampFn;
  },
): Promise<AclRefreshOutcome> {
  const now = opts.now ?? Date.now;
  const label = adapter.logLabel ?? DEFAULT_LABEL;
  const ctx = buildContext(env, store, scope, row, opts);
  const restamp = opts.restamp ?? defaultRestamp;
  const headroom = opts.pageHeadroomMs ?? ACL_REFRESH_PAGE_HEADROOM_MS;
  const startLink = row.acl_refresh_link ?? null;
  let link = startLink;
  let completedAt = row.acl_refresh_completed_at ?? null;
  let reset = false;
  const out: AclRefreshOutcome = { pages: 0, restamped: 0, missing: 0, skipped: 0, completed: false };
  const owner = ownerPrincipalOf(adapter, ctx);
  const mayOwe = canOweImports(store, ctx);
  let owed: OwedImports = new Map();
  let landed = false;

  type Stamp = { objectID: string; acl_principals: string[]; entry: TEntry };
  const stampsOf = async (entries: TEntry[]): Promise<Stamp[]> => {
    if (entries.length === 0) return [];
    const resolved = await adapter.resolvePrincipals(entries, ctx);
    const stamps: Stamp[] = [];
    for (const entry of entries) {
      const id = adapter.objectIdOf(entry, ctx);
      const r = resolved.get(id);
      if (r === undefined || r === 'unresolved' || r === 'denied') continue;
      const principals = owner && !r.includes(owner) ? [...r, owner] : r;
      if (stampedPrincipalsValid(principals)) stamps.push({ objectID: id, acl_principals: principals, entry });
    }
    return stamps;
  };
  const patchOf = (s: Stamp) => ({ objectID: s.objectID, acl_principals: s.acl_principals });
  // A waiting extraction or content fill imports its stored record whole:
  // give it the principals just written, or its text would land under the
  // old ones (0.1.2). An owed record too.
  const syncWaiting = async (patches: Array<{ objectID: string; acl_principals: string[] }>): Promise<void> => {
    await syncPendingRecordPrincipals(store, patches);
    await syncOwedPrincipals(store, ctx.walkKey, owed, patches);
  };
  /** Whether an update of a file from the top of the listing lands: the
   *  evidence a page needs when all it holds is failing files. */
  const probe = async (failing: ReadonlySet<string>): Promise<boolean> => {
    const top = await adapter.aclRefreshPage!(null, ctx);
    const others = (top.entries ?? []).filter((e) => !failing.has(adapter.objectIdOf(e, ctx)));
    for (const s of await stampsOf(others.slice(0, ACL_PROBE_FILES))) {
      try {
        const written = await restamp(env, [patchOf(s)]);
        await syncWaiting([patchOf(s)]);
        if (written.skippedMissing === 0) return true;
      } catch (err) {
        if (!isServerFailure(err)) throw err;
      }
    }
    return false;
  };
  /** Records indexing owes: their row may still take the update. One that does
   *  not never holds the page, since its owed record carries the principals. */
  const restampOwedByIndexing = async (patches: Array<ReturnType<typeof patchOf>>): Promise<void> => {
    const tryWrite = async (batch: typeof patches): Promise<boolean> => {
      try {
        const written = await restamp(env, batch);
        out.restamped += written.updated;
        out.missing += written.skippedMissing;
        if (written.skippedMissing < batch.length) landed = true;
        return true;
      } catch (err) {
        if (!isServerFailure(err)) throw err;
        return false;
      }
    };
    if (patches.length === 0 || (await tryWrite(patches)) || patches.length === 1) return;
    for (const patch of patches) {
      if (budgetBelow(MIN_SPLIT_MS, opts.deadline, now)) break;
      await tryWrite([patch]);
    }
  };

  try {
    if (mayOwe) owed = await loadOwedImports(store, ctx.walkKey);
    for (let p = 0; p < (opts.maxPages ?? ACL_REFRESH_MAX_PAGES_PER_TICK); p++) {
      if (opts.deadline && opts.deadline.at - now() <= headroom) break;
      const page = await adapter.aclRefreshPage!(link, ctx);
      if (page.reset) {
        // The pass's continuation expired: start it over; completion time unchanged.
        link = null;
        reset = true;
        out.error = 'acl_refresh_token_expired_reset';
        break;
      }
      out.pages++;
      const stamps = await stampsOf(page.entries);
      out.skipped += page.entries.length - stamps.length;
      const from = link;
      for (let i = 0; i < stamps.length; i += MAX_OBJECTS_PER_IMPORT) {
        const chunk = stamps.slice(i, i + MAX_OBJECTS_PER_IMPORT);
        const patches = chunk.map(patchOf);
        // A failure stops the pass here, so this page is re-stamped (and
        // re-synced) next time.
        if (mayOwe) {
          const byId = new Map(chunk.map((s) => [s.objectID, s]));
          const byIndexing = new Set([...owed].filter(([, item]) => !item.aclOnly).map(([id]) => id));
          const written: WritePastFailuresResult = await writePastFailures(patches, {
            write: (batch) => restamp(env, batch),
            owed: new Set(owed.keys()),
            owe: async (id) => {
              const s = byId.get(id)!;
              const object = adapter.toObject(s.entry, s.acl_principals, ctx);
              const mime = adapter.mimeTypeOf ? adapter.mimeTypeOf(s.entry) : String(object.mimeType ?? '');
              await oweImport(store, ctx.walkKey, owed, object, mime, true);
            },
            landed,
            ...(from !== null ? { probe: () => probe(new Set(byId.keys())) } : {}),
            remainingMs: () => remainingBudgetMs(opts.deadline, now),
            label,
          });
          out.restamped += written.updated;
          out.missing += written.skippedMissing;
          landed = written.landed;
          await restampOwedByIndexing(patches.filter((patch) => byIndexing.has(patch.objectID)));
        } else {
          const written = await restamp(env, patches);
          out.restamped += written.updated;
          out.missing += written.skippedMissing;
        }
        await syncWaiting(patches);
      }
      if (!page.hasMore || !page.cursor) {
        link = null;
        completedAt = now();
        out.completed = true;
        break;
      }
      link = page.cursor;
    }
  } catch (err) {
    if (!isDeadlineError(adapter, err)) out.error = errMsg(err);
  }
  if (owed.size > 0) out.owed = owed.size;
  if (link !== startLink || out.completed || reset) {
    try {
      await store.setAclRefresh(scope, link, completedAt);
    } catch (err) {
      const detail = `acl_refresh_state_write_failed: ${errMsg(err)}`;
      console.warn(`${label} ${detail}`);
      out.error = out.error ? `${out.error}; ${detail}` : detail;
    }
  }
  return out;
}

// ── row projection + liveness ─────────────────────────────────────────

/** The Actor a stored row belongs to. */
export function actorOfFileRow(row: { sprigr_user_id?: unknown; sprigr_agent_id?: unknown }): Actor {
  const user = typeof row.sprigr_user_id === 'string' && row.sprigr_user_id ? row.sprigr_user_id : undefined;
  const agent = typeof row.sprigr_agent_id === 'string' && row.sprigr_agent_id ? row.sprigr_agent_id : undefined;
  return { ...(user ? { platformUserId: user } : {}), ...(agent ? { agentId: agent } : {}) };
}

/** True while the scope still holds a live grant (adapter.isConnected; true
 *  when the adapter cannot tell). A schedule skips a disconnected scope. */
export async function fileActorStillConnected<TEntry, TEnv extends FileIndexingEnv>(
  adapter: FileSourceAdapter<TEntry, TEnv>,
  scope: FileIndexingScope,
  env: TEnv,
): Promise<boolean> {
  return adapter.isConnected ? adapter.isConnected(scope, env) : true;
}
