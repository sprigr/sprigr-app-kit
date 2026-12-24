/**
 * Indexing continues past a failing batch: one record the index keeps
 * answering with a 5xx no longer holds the cursor for the rest of the source.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { indexActorFiles, purgeActor, refreshAclPrincipals } from '../src/indexer';
import { drainPendingExtractions } from '../src/pending';
import type { FileIndexingEnv } from '../src/types';
import { BOB, clock, rig, seedFiles, type Rig } from './helpers/setup';

type Data = NonNullable<NonNullable<FileIndexingEnv['SPRIGR']>['data']>;

/** Records the index refuses with a 5xx, as the bridge words it. */
function refuse(r: Rig, opts: { status?: number } = {}) {
  const bad = new Set<string>();
  const batches: number[] = [];
  const data = r.fp.env.SPRIGR!.data as Data;
  const realImport = data.import.bind(data);
  data.import = async (objects, o) => {
    batches.push(objects.length);
    if (objects.some((x) => bad.has(x.objectID.split(':').pop()!))) {
      throw new Error(`env.SPRIGR.data.import failed: ${opts.status ?? 503} upstream`);
    }
    return realImport(objects, o);
  };
  return { bad, batches };
}

const ids = (r: Rig) => [...r.fp.acl.keys()].map((k) => k.split(':').pop()).sort();
const run = (r: Rig, budget = {}) => indexActorFiles(r.adapter, r.store, r.fp.env, r.scope, budget);
const cursor = async (r: Rig) => (await r.store.load(r.scope))!.cursor;

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('indexing continues past a failing batch', () => {
  it.each(['drive', 'delta', 'dropbox'] as const)('%s: sets the failing record aside, finishes, and imports it later', async (kind) => {
    const r = await rig(kind);
    r.src.pageSize = 30;
    seedFiles(r.src, 25);
    const { bad } = refuse(r);
    bad.add('f07');

    const out = await run(r);
    expect(out.error).toBeUndefined();
    expect(out).toMatchObject({ indexed: 24, importOwed: 1 });
    expect(await cursor(r)).not.toBeNull();
    expect(ids(r)).not.toContain('f07');
    // The queue is the package's own: the extraction drain never sees it.
    expect(await r.store.listPendingExtractions(10)).toEqual([]);
    expect(await drainPendingExtractions(r.store, r.fp.env)).toBe(0);

    // Still refused: still owed, and a new file is indexed beside it.
    r.src.put({ id: 'new', name: 'new.txt', mime: 'text/plain', content: 'n', perms: [] });
    expect(await run(r)).toMatchObject({ indexed: 1, importOwed: 1 });

    bad.clear();
    const healed = await run(r);
    expect(healed.importOwed).toBeUndefined();
    expect(ids(r)).toHaveLength(26);
    const row = [...r.fp.acl.values()].find((o) => String(o.objectID).endsWith(':f07'))!;
    expect(row).toMatchObject({ name: 'file 7.txt', content: 'body 7' });
  });

  it('keeps the old row until the new one lands, however many passes it takes', async () => {
    const r = await rig('delta');
    seedFiles(r.src, 2);
    await run(r);
    const { bad } = refuse(r);
    bad.add('f01');
    r.src.touch('f01', { name: 'renamed.txt' });
    r.src.touch('f02', { name: 'other.txt' });
    await run(r);
    for (let i = 0; i < 8; i++) expect((await run(r)).importOwed).toBe(1);
    expect([...r.fp.acl.values()].map((o) => o.name).sort()).toEqual(['file 1.txt', 'other.txt']);
    expect(r.fp.deletes).toEqual([]);
    bad.clear();
    await run(r);
    expect([...r.fp.acl.values()].map((o) => o.name).sort()).toEqual(['other.txt', 'renamed.txt']);
  });

  it('imports the newest version seen while the record was owed', async () => {
    const r = await rig('delta');
    seedFiles(r.src, 2);
    const { bad } = refuse(r);
    bad.add('f01');
    await run(r);
    r.src.touch('f01', { name: 'v2.txt', perms: ['carol@corp.com'] });
    await run(r);
    bad.clear();
    await run(r);
    const row = [...r.fp.acl.values()].find((o) => String(o.objectID).endsWith(':f01'))!;
    expect(row.name).toBe('v2.txt');
    expect(row.acl_principals).toEqual(['user:alice@corp.com', 'user:carol@corp.com']);
  });

  it('a re-stamp reaches the owed record', async () => {
    const r = await rig('delta');
    seedFiles(r.src, 2);
    const { bad } = refuse(r);
    bad.add('f01');
    await run(r);
    // Changed at the source with nothing on the change feed.
    r.src.files.set('f01', { ...r.src.files.get('f01')!, perms: ['carol@corp.com'] });
    await refreshAclPrincipals(r.adapter, r.store, r.fp.env, r.scope);
    bad.clear();
    await run(r);
    const row = [...r.fp.acl.values()].find((o) => String(o.objectID).endsWith(':f01'))!;
    expect(row.acl_principals).toEqual(['user:alice@corp.com', 'user:carol@corp.com']);
  });

  it('re-reads the file when the adapter can, and drops one that is gone', async () => {
    const r = await rig('delta');
    seedFiles(r.src, 2);
    r.adapter.refetchEntry = async (o) => r.src.files.get(String(o.itemId)) ?? null;
    const { bad } = refuse(r);
    bad.add('f01');
    await run(r);
    r.src.files.delete('f01');
    bad.clear();
    expect((await run(r)).importOwed).toBeUndefined();
    expect(ids(r)).toEqual(['f02']);
  });

  it.each([
    { name: 'the re-read fails', throws: true, importOwed: 1 },
    { name: 'the re-read finds nothing', throws: false, importOwed: undefined },
  ])('two people share one row: $name, and the row stays', async ({ throws, importOwed }) => {
    const r = await rig('drive');
    const bob = { actor: BOB };
    await r.store.enable(bob, { connectedEmail: 'bob@corp.com' });
    seedFiles(r.src, 2);
    await run(r);
    await indexActorFiles(r.adapter, r.store, r.fp.env, bob);
    const before = r.fp.acl.get('gw:file:f01');
    const { bad } = refuse(r);
    bad.add('f01');
    r.src.touch('f01', { name: 'v2.txt' });
    r.src.touch('f02', { name: 'other.txt' });
    expect((await run(r)).importOwed).toBe(1);

    r.adapter.refetchEntry = async () => {
      if (throws) throw new Error('403 no access');
      return null;
    };
    bad.clear();
    expect((await run(r)).importOwed).toBe(importOwed);
    expect(r.fp.acl.get('gw:file:f01')).toEqual(before);
    expect(r.fp.deletes).toEqual([]);
  });

  it('a deletion settles an owed record', async () => {
    const r = await rig('dropbox');
    seedFiles(r.src, 2);
    const { bad } = refuse(r);
    bad.add('f01');
    await run(r);
    r.src.remove('f01');
    expect((await run(r)).importOwed).toBeUndefined();
    bad.clear();
    await run(r);
    expect(ids(r)).toEqual(['f02']);
  });

  it.each([3, 40])('holds, owes nothing and removes nothing while every write fails and deletes work (%i files)', async (n) => {
    const r = await rig('delta');
    r.src.pageSize = 50;
    seedFiles(r.src, n);
    await run(r);
    const before = await cursor(r);
    const { bad } = refuse(r);
    for (const id of ids(r)) {
      bad.add(id!);
      r.src.touch(id!, { name: `${id} v2.txt` });
    }
    for (let i = 0; i < 4; i++) {
      const out = await run(r);
      expect(out.error).toMatch(/^import_failed: .*503/);
      expect(out.importOwed).toBeUndefined();
    }
    expect(await cursor(r)).toBe(before);
    expect(r.fp.deletes).toEqual([]);
    expect(ids(r)).toHaveLength(n);
  });

  it('does not split a refused batch (4xx)', async () => {
    const r = await rig('delta');
    seedFiles(r.src, 2);
    const { bad, batches } = refuse(r, { status: 400 });
    bad.add('f01');
    expect((await run(r)).error).toMatch(/^import_failed: .*400/);
    expect(batches).toEqual([2]);
  });

  it('holds past five failing records in one batch, and gets through them over later passes', async () => {
    const r = await rig('delta');
    r.src.pageSize = 30;
    seedFiles(r.src, 20);
    const { bad } = refuse(r);
    for (let i = 1; i <= 7; i++) bad.add(`f0${i}`);
    expect((await run(r)).error).toMatch(/^import_failed: /);
    expect(await cursor(r)).toBeNull();
    const out = await run(r);
    expect(out.error).toBeUndefined();
    expect(out).toMatchObject({ indexed: 13, importOwed: 7 });
  });

  it('stops splitting when little time is left', async () => {
    const r = await rig('delta');
    seedFiles(r.src, 2);
    const { bad, batches } = refuse(r);
    bad.add('f01');
    const c = clock();
    const out = await run(r, { deadline: { at: c.now() + 4_000 }, now: c.now });
    expect(out.error).toMatch(/^import_failed: /);
    expect(batches).toEqual([2]);
  });

  it('gets past the record on an account whose text fetches use the whole deadline', async () => {
    const r = await rig('delta');
    seedFiles(r.src, 12);
    const { bad } = refuse(r);
    bad.add('f01');
    const c = clock();
    const download = r.adapter.downloadText!;
    r.adapter.downloadText = async (o, ctx) => {
      c.advance(10_000);
      return download(o, ctx);
    };
    const tick = () => run(r, { deadline: { at: c.now() + 60_000 }, now: c.now });
    expect((await tick()).error).toMatch(/^import_failed: /);
    const out = await tick();
    expect(out.error).toBeUndefined();
    expect(out.importOwed).toBe(1);
    expect(await cursor(r)).not.toBeNull();
  });

  it('a completed full walk forgets an owed record it no longer sees', async () => {
    const r = await rig('drive');
    seedFiles(r.src, 2);
    const { bad } = refuse(r);
    bad.add('f01');
    await run(r);
    r.src.files.delete('f01');
    await r.store.resetCursor(r.scope);
    expect((await run(r)).importOwed).toBeUndefined();
    bad.clear();
    await run(r);
    expect(ids(r)).toEqual(['f02']);
  });

  it('switching indexing off forgets the owed records', async () => {
    const r = await rig('delta');
    seedFiles(r.src, 2);
    const { bad } = refuse(r);
    bad.add('f01');
    await run(r);
    await purgeActor(r.adapter, r.store, r.fp.env, r.scope);
    const left = await r.db.prepare('SELECT COUNT(*) AS n FROM ms_pending_extractions').first<{ n: number }>();
    expect(left!.n).toBe(0);
  });

  it('a text fill the index refuses does not hold back the other fills', async () => {
    const r = await rig('delta');
    r.src.pageSize = 30;
    seedFiles(r.src, 12);
    // Out of content time: every file is queued for a fill.
    const c = clock();
    await run(r, { deadline: { at: c.now() }, now: c.now });
    await run(r, { contentFillBudgetMs: 0 });
    const { bad } = refuse(r);
    await r.store.upsertPendingContentFills!(
      [...r.fp.acl.values()].map((o) => ({
        objectId: String(o.objectID),
        jobToken: `content-fill:${r.store.walkKey(r.scope)}`,
        recordJson: JSON.stringify({ ...o, content: '' }),
        format: 'text/plain',
      })),
    );
    bad.add('f03');
    const out = await run(r);
    expect(out).toMatchObject({ contentFilled: 11, contentPending: 1 });
    expect(ids(r)).toHaveLength(12);
  });
});
