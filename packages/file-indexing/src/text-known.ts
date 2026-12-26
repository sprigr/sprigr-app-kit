/**
 * Which files of an extra scope the index already holds, and in which version.
 *
 * An extra scope has no change feed: every pass lists it whole. Importing a
 * file again without its text wipes the text the index holds, and queues the
 * file for a fill it already had, so a large library could never finish. The
 * pass now remembers the version it last imported per file. A file listed
 * again in that version gets its permissions patched and keeps its text; any
 * other file is imported as before.
 *
 * One row per scope, in the pending-extraction table (no migration), under a
 * token inside the content-fill prefix, so nothing lists it as a job or counts
 * it as a waiting file. Per file it holds two hashes, 12 bytes. It is written
 * only when a file changed, and only after the import.
 */

import { partialUpdateData } from '@sprigr/apps-app-sdk';
import { contentFillToken, storeSupportsContentFills } from './content-fill';
import type { ContentKind } from './content';
import { MAX_OBJECTS_PER_IMPORT, partitionValidObjects } from './import';
import { refreshPendingExtractions } from './pending';
import type { FileIndexingContext, FileIndexingEnv, FileIndexingStore, IndexedFileObject } from './types';
import { writePastFailures, type WritePastFailuresResult } from './write-past-failures';

/** Files remembered per scope: 1.6 MB as base64, under D1's 2 MB value limit.
 *  Files past it are imported whole on every pass, as before. */
export const MAX_KNOWN_FILES_PER_SCOPE = 100_000;

/** Permission patches one scope may send per pass while it looks for rows the
 *  index no longer holds. What it does not reach is looked for next time. */
export const MAX_MISSING_ROW_LOOKUPS = 60;

const BYTES_PER_FILE = 12;

/** The token of a walk's remembered versions. Dropped with its content fills. */
export function textKnownToken(walkKey: string): string {
  return contentFillToken(`known:${walkKey}`);
}

/** Drop everything a walk has queued or remembered about its files' text. The
 *  two go together: a file remembered but no longer queued gets no text. */
export async function forgetContentState(store: FileIndexingStore, walkKey: string): Promise<void> {
  if (!store.deletePendingContentFills) return;
  await store.deletePendingContentFills(textKnownToken(walkKey));
  await store.deletePendingContentFills(contentFillToken(walkKey));
}

/** Whether this pass can remember versions: it needs somewhere to keep them
 *  and a way to patch permissions without touching the text. */
export function canKeepText(store: FileIndexingStore, ctx: FileIndexingContext<any>): boolean {
  return (
    storeSupportsContentFills(store) &&
    typeof store.deletePendingContentFills === 'function' &&
    !!ctx.walkKey &&
    typeof ctx.env.SPRIGR?.data?.partialUpdate === 'function'
  );
}

/** Two 32-bit hashes of a string (cyrb53's halves). */
function hash(s: string): [number, number] {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return [h1 >>> 0, h2 >>> 0];
}

/** Everything the index stores about a file but its text and permissions,
 *  plus the route its text takes. */
function versionOf(object: IndexedFileObject, kind: ContentKind | null): number {
  const { acl_principals: _principals, content: _content, ...stored } = object;
  return hash(JSON.stringify([stored, kind]))[0];
}

function idKey(objectID: string): string {
  const [a, b] = hash(objectID);
  return `${a}:${b}`;
}

function encode(files: Map<string, number>): string {
  const view = new DataView(new ArrayBuffer(files.size * BYTES_PER_FILE));
  let at = 0;
  for (const [key, version] of files) {
    const [a, b] = key.split(':');
    view.setUint32(at, Number(a));
    view.setUint32(at + 4, Number(b));
    view.setUint32(at + 8, version);
    at += BYTES_PER_FILE;
  }
  const bytes = new Uint8Array(view.buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Throws on a value it did not write. */
function decode(value: string): Map<string, number> {
  const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  const files = new Map<string, number>();
  for (let at = 0; at < bytes.length; at += BYTES_PER_FILE) {
    files.set(`${view.getUint32(at)}:${view.getUint32(at + 4)}`, view.getUint32(at + 8));
  }
  return files;
}

/** One scope's remembered versions, for one pass. */
export class KnownFiles {
  private changed = false;
  private refused = 0;

  private constructor(
    private readonly store: FileIndexingStore,
    private readonly walkKey: string,
    private readonly scopeId: string,
    private readonly label: string,
    private readonly files: Map<string, number>,
  ) {}

  private get rowId(): string {
    return `text-known:${this.walkKey}:${this.scopeId}`;
  }

  /** Throws when the store cannot be read: treating every file as changed
   *  would wipe the text this exists to keep. */
  static async load(store: FileIndexingStore, walkKey: string, scopeId: string, label: string): Promise<KnownFiles> {
    const known = new KnownFiles(store, walkKey, scopeId, label, new Map());
    const [row] = await store.listPendingExtractionsFor([known.rowId]);
    if (!row) return known;
    try {
      return new KnownFiles(store, walkKey, scopeId, label, decode(row.record_json));
    } catch (err) {
      console.warn(`${label} remembered file versions of ${scopeId} are unreadable; its files count as changed:`, err instanceof Error ? err.message : String(err));
      return known;
    }
  }

  has(object: IndexedFileObject, kind: ContentKind | null): boolean {
    return this.files.get(idKey(object.objectID)) === versionOf(object, kind);
  }

  /** The order to read a listing's permissions in, when time may run out
   *  part way: files not in the index first, then the rest from a random
   *  start, so the same files are not left out every time. */
  newFirst<T>(entries: T[], idOf: (entry: T) => string): T[] {
    const added: T[] = [];
    const rest: T[] = [];
    for (const e of entries) (this.files.has(idKey(idOf(e))) ? rest : added).push(e);
    const start = Math.floor(Math.random() * rest.length);
    return [...added, ...rest.slice(start), ...rest.slice(0, start)];
  }

  /** Remember a file as imported in this version. Kept only by `save`. */
  set(object: IndexedFileObject, kind: ContentKind | null): void {
    const key = idKey(object.objectID);
    const version = versionOf(object, kind);
    const before = this.files.get(key);
    if (before === version) return;
    if (before === undefined && this.files.size >= MAX_KNOWN_FILES_PER_SCOPE) {
      this.refused++;
      return;
    }
    this.files.set(key, version);
    this.changed = true;
  }

  /** Call after the import. A failed write is only logged: these files count
   *  as changed on the next pass and are imported again. */
  async save(): Promise<void> {
    if (this.refused > 0) {
      console.warn(
        `${this.label} ${this.refused} file(s) of ${this.scopeId} are past the ${MAX_KNOWN_FILES_PER_SCOPE} a scope can remember; they are imported again on every pass`,
      );
    }
    try {
      await this.write();
    } catch (err) {
      console.warn(`${this.label} remembering the file versions of ${this.scopeId} failed:`, err instanceof Error ? err.message : String(err));
    }
  }

  /** Forget files whose text will not come, so the next listing that shows
   *  them imports them again. Only inside the pass's lease and after `save`.
   *  Throws when the store fails. */
  static async forget(store: FileIndexingStore, walkKey: string, scopeId: string, objectIds: string[], label: string): Promise<void> {
    const known = await KnownFiles.load(store, walkKey, scopeId, label);
    for (const id of objectIds) if (known.files.delete(idKey(id))) known.changed = true;
    await known.write();
  }

  private async write(): Promise<void> {
    if (!this.changed) return;
    await this.store.upsertPendingExtraction({
      objectId: this.rowId,
      jobToken: textKnownToken(this.walkKey),
      recordJson: encode(this.files),
      format: 'text-known',
    });
    this.changed = false;
  }
}

/**
 * Give files that did not change their current permissions, in the index and
 * on any row still waiting for text, and leave the rest of the row alone.
 * Returns the files the index holds no row for, to be imported whole. The
 * platform only counts those, so a mixed batch is halved until they are found.
 * With `past`, a file whose patch keeps failing is handed to `owe` and the
 * others go on (write-past-failures.ts). Throws when a patch fails otherwise.
 */
export async function patchKeptFiles(
  store: FileIndexingStore,
  env: FileIndexingEnv,
  kept: IndexedFileObject[],
  past?: { owe(object: IndexedFileObject): Promise<void>; remainingMs(): number; label: string },
): Promise<IndexedFileObject[]> {
  // Before the patch, as before an import (sprigr-apps#2291).
  await refreshPendingExtractions(store, kept);
  const missing: IndexedFileObject[] = [];
  let calls = 0;
  const patch = async (batch: IndexedFileObject[]): Promise<{ updated: number; skippedMissing: number }> => {
    calls++;
    const patches = partitionValidObjects(batch).valid.map((o) => ({ objectID: o.objectID, acl_principals: o.acl_principals }));
    const reply = await partialUpdateData(env as Parameters<typeof partialUpdateData>[0], patches, { withAcl: true });
    const { skippedMissing } = reply;
    const wrote = { updated: batch.length - skippedMissing, skippedMissing };
    if (skippedMissing === 0) return wrote;
    if (skippedMissing >= batch.length) {
      missing.push(...batch);
      return wrote;
    }
    const half = Math.ceil(batch.length / 2);
    for (const part of [batch.slice(0, half), batch.slice(half)]) {
      if (calls >= MAX_MISSING_ROW_LOOKUPS) break;
      await patch(part);
    }
    return wrote;
  };
  let landed = false;
  for (let i = 0; i < kept.length; i += MAX_OBJECTS_PER_IMPORT) {
    const batch = kept.slice(i, i + MAX_OBJECTS_PER_IMPORT);
    if (!past) {
      await patch(batch);
      continue;
    }
    const byId = new Map(batch.map((o) => [o.objectID, o]));
    const r: WritePastFailuresResult = await writePastFailures([...byId.values()], {
      write: patch,
      owed: new Set(),
      owe: (id) => past.owe(byId.get(id)!),
      landed,
      remainingMs: past.remainingMs,
      label: past.label,
    });
    landed = r.landed;
  }
  return missing;
}
