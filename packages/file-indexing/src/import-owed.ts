/**
 * Owed writes: records an indexing pass or a scheduled re-stamp set aside
 * because the index kept failing on them (write-past-failures.ts). They wait
 * in the app's existing pending-extraction table (no migration) and are tried
 * one at a time at the start of later passes, however many that takes. The row
 * the index already holds stays as it is meanwhile.
 */

import { partialUpdateData } from '@sprigr/apps-app-sdk';
import { contentKindFor } from './content';
import { CONTENT_FILL_TOKEN_PREFIX, contentFillToken, recordContentFills, storeSupportsContentFills } from './content-fill';
import { importFileObjects, partitionValidObjects } from './import';
import { syncPendingRecordPrincipals } from './pending';
import { stampEntries } from './stamp';
import { KnownFiles } from './text-known';
import { budgetBelow } from './tick-budget';
import type { FileIndexingContext, FileIndexingEnv, FileIndexingStore, FileSourceAdapter, IndexedFileObject } from './types';
import { MIN_SPLIT_MS, isServerFailure } from './write-past-failures';

/** Most records one scope may have waiting. Past it the pass holds. */
export const MAX_IMPORTS_OWED = 200;
/** Owed records one pass tries, and how long it goes on starting them. */
export const OWED_IMPORTS_PER_PASS = 10;
export const OWED_IMPORT_BUDGET_MS = 5_000;

/** Under the content-fill prefix, which every store already keeps out of its
 *  extraction-job listing. No walk key starts with `owed#`. */
export function importOwedToken(walkKey: string): string {
  return `${CONTENT_FILL_TOKEN_PREFIX}owed#${walkKey}`;
}

/** Not the objectID itself: the same file may have a fill or job row too. */
function owedRowId(walkKey: string, objectID: string): string {
  return `import-owed:${walkKey}#${objectID}`;
}

export interface OwedImport {
  rowId: string;
  record: IndexedFileObject;
  mime: string;
  /** Owed by a re-stamp: tried as an update first, which keeps the text the
   *  row has. */
  aclOnly: boolean;
  /** The extra scope that lists the file: its text follows that scope's rules
   *  once the row is in (RelistedRow). */
  scopeId?: string;
}

/** A scope's owed records, by objectID. */
export type OwedImports = Map<string, OwedImport>;

/** Setting a record aside needs somewhere to keep it. Without it, a failing
 *  batch holds as it did. */
export function canOweImports(store: FileIndexingStore, ctx: FileIndexingContext<any>): boolean {
  return storeSupportsContentFills(store) && !!ctx.walkKey;
}

/** Waiting fills and owed imports of one scope, in one read when the store
 *  can. `fills` is absent when it cannot. */
export async function countWaiting(store: FileIndexingStore, walkKey: string): Promise<{ fills?: number; owed: number }> {
  if (!store.countPendingByToken) return { owed: (await loadOwedImports(store, walkKey)).size };
  const [fillToken, owedToken] = [contentFillToken(walkKey), importOwedToken(walkKey)];
  const counts = await store.countPendingByToken([fillToken, owedToken]);
  return { fills: counts.get(fillToken) ?? 0, owed: counts.get(owedToken) ?? 0 };
}

export async function loadOwedImports(store: FileIndexingStore, walkKey: string): Promise<OwedImports> {
  const out: OwedImports = new Map();
  if (!storeSupportsContentFills(store) || !walkKey) return out;
  for (const row of await store.listPendingContentFills!(importOwedToken(walkKey), MAX_IMPORTS_OWED)) {
    const { _aclOnly, _scopeId, ...record } = JSON.parse(row.record_json) as IndexedFileObject & { _aclOnly?: boolean; _scopeId?: string };
    out.set(record.objectID, {
      rowId: row.object_id,
      record,
      mime: row.format,
      aclOnly: _aclOnly === true,
      ...(_scopeId !== undefined ? { scopeId: _scopeId } : {}),
    });
  }
  return out;
}

/** Record one object as owed. Its text is left out: a content fill fetches it
 *  again once the row is in. Throws when it cannot be recorded. */
export async function oweImport(
  store: FileIndexingStore,
  walkKey: string,
  owed: OwedImports,
  object: IndexedFileObject,
  mime: string,
  aclOnly = false,
  scope?: string,
): Promise<void> {
  const known = owed.get(object.objectID);
  if (!known && owed.size >= MAX_IMPORTS_OWED) throw new Error(`import_owed_full: ${owed.size} records already wait`);
  const scopeId = scope ?? known?.scopeId;
  const inScope = scopeId !== undefined;
  const item: OwedImport = {
    rowId: owedRowId(walkKey, object.objectID),
    record: { ...object, content: '' },
    mime,
    aclOnly,
    ...(inScope ? { scopeId } : {}),
  };
  const recordJson = JSON.stringify({ ...item.record, ...(aclOnly ? { _aclOnly: true } : {}), ...(inScope ? { _scopeId: scopeId } : {}) });
  if (known && known.mime === mime && known.aclOnly === aclOnly && known.scopeId === scopeId && JSON.stringify(known.record) === JSON.stringify(item.record)) return;
  await store.upsertPendingExtraction({ objectId: item.rowId, jobToken: importOwedToken(walkKey), recordJson, format: mime });
  owed.set(object.objectID, item);
}

/** Give owed records what a re-stamp just wrote. */
export async function syncOwedPrincipals(
  store: FileIndexingStore,
  walkKey: string,
  owed: OwedImports,
  patches: Array<{ objectID: string; acl_principals: string[] }>,
): Promise<void> {
  for (const p of patches) {
    const item = owed.get(p.objectID);
    if (item) await oweImport(store, walkKey, owed, { ...item.record, acl_principals: p.acl_principals }, item.mime, item.aclOnly);
  }
}

/** Forget owed records whose file is gone. */
export async function forgetOwedImports(store: FileIndexingStore, owed: OwedImports, objectIds: string[]): Promise<void> {
  const gone = objectIds.filter((id) => owed.has(id));
  if (gone.length === 0) return;
  await store.deletePendingExtractions(gone.map((id) => owed.get(id)!.rowId));
  for (const id of gone) owed.delete(id);
}

/** Write the permissions alone. False when the index failed on it again. */
async function updatePrincipals(store: FileIndexingStore, env: FileIndexingEnv, object: IndexedFileObject): Promise<boolean> {
  const patches = [{ objectID: object.objectID, acl_principals: object.acl_principals }];
  try {
    await partialUpdateData(env as Parameters<typeof partialUpdateData>[0], patches, { withAcl: true });
  } catch (err) {
    if (isServerFailure(err)) return false;
    throw err;
  }
  await syncPendingRecordPrincipals(store, patches);
  return true;
}

/**
 * Try the owed records, least recently tried first. One that fails again goes
 * to the back and stays owed. Returns how many were tried; settled ones leave
 * `owed`. Never throws.
 */
export async function importOwed<TEntry, TEnv extends FileIndexingEnv>(
  adapter: FileSourceAdapter<TEntry, TEnv>,
  store: FileIndexingStore,
  ctx: FileIndexingContext<TEnv>,
  owed: OwedImports,
  label: string,
): Promise<number> {
  const startedAt = ctx.now();
  let tried = 0;
  for (const [id, item] of [...owed].slice(0, OWED_IMPORTS_PER_PASS)) {
    if (budgetBelow(MIN_SPLIT_MS, ctx.deadline, ctx.now) || ctx.now() - startedAt >= OWED_IMPORT_BUDGET_MS) break;
    tried++;
    try {
      const current = await currentRecord(adapter, ctx, item);
      // With no record now, a permission-only row is the walk's to remove.
      const settled = item.aclOnly && (!current || (await updatePrincipals(store, ctx.env, current.object)));
      if (settled) {
        // Nothing more to write.
      } else if (current) {
        await importFileObjects(ctx.env, [current.object], { label });
        if (contentKindFor(adapter, ctx, current.object, current.mime)) {
          const { scopeId } = item;
          const fill = await recordContentFills(store, ctx, [current], { label, ...(scopeId !== undefined ? { relistedScope: scopeId } : {}) });
          if (fill.error) throw new Error(`its text could not be queued: ${fill.error}`);
          // A job may be reading an older version: the listing asks again.
          if (fill.left && scopeId !== undefined) await KnownFiles.forget(store, ctx.walkKey, scopeId, fill.left, label);
        }
      } else if (adapter.objectIdsActorScoped) {
        // Its file is gone, or nobody may see it. An install-wide row may be
        // another actor's; the reconcile owns it.
        await ctx.env.SPRIGR?.data?.delete?.([id], { withAcl: true });
      }
      await forgetOwedImports(store, owed, [id]);
    } catch (err) {
      console.warn(`${label} owed import of ${id} failed, it stays owed: ${err instanceof Error ? err.message : String(err)}`);
      await store.bumpPendingExtraction(item.rowId).catch(() => {});
    }
  }
  return tried;
}

/** The record to import now, or null when there is none any more. A folder is
 *  not re-read: refetchEntry answers for files only. */
async function currentRecord<TEntry, TEnv extends FileIndexingEnv>(
  adapter: FileSourceAdapter<TEntry, TEnv>,
  ctx: FileIndexingContext<TEnv>,
  item: OwedImport,
): Promise<{ object: IndexedFileObject; mime: string } | null> {
  let object: IndexedFileObject | undefined = item.record;
  let mime = item.mime;
  if (adapter.refetchEntry && object.isFolder !== 'true') {
    const entry = await adapter.refetchEntry(object, ctx);
    if (entry === null) return null;
    const stamped = await stampEntries(adapter, ctx, [entry]);
    if (stamped.unresolved > 0) throw new Error('the source could not be read in full');
    object = stamped.objects[0];
    mime = stamped.mimes[0]?.[1] ?? mime;
  }
  if (!object || object.objectID !== item.record.objectID) return null;
  return partitionValidObjects([object]).valid.length > 0 ? { object, mime } : null;
}
