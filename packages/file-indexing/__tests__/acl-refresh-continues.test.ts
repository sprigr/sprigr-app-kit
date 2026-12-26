/**
 * The permission refresh continues past a file whose update keeps failing, and
 * never takes a row out of the index because a write failed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { indexActorFiles, refreshAclPrincipals } from '../src/indexer';
import type { FileIndexingEnv } from '../src/types';
import { rig, seedFiles, type Rig } from './helpers/setup';

type Data = NonNullable<NonNullable<FileIndexingEnv['SPRIGR']>['data']>;

const run = (r: Rig) => indexActorFiles(r.adapter, r.store, r.fp.env, r.scope);
const refresh = (r: Rig, opts = {}) => refreshAclPrincipals(r.adapter, r.store, r.fp.env, r.scope, opts);
const row = (r: Rig, id: string) => [...r.fp.acl.values()].find((o) => String(o.objectID).endsWith(`:${id}`));
const link = async (r: Rig) => (await r.store.load(r.scope))!.acl_refresh_link ?? null;
const CAROL = ['user:alice@corp.com', 'user:carol@corp.com'];
const BOB = ['user:alice@corp.com', 'user:bob@corp.com'];

/** An indexed source whose files have all moved from bob to carol, and an
 *  index that answers an update of any file in `bad` with a 5xx. */
async function shared(n: number, opts: { status?: number; pageSize?: number } = {}) {
  const r = await rig('delta');
  r.src.pageSize = opts.pageSize ?? 100;
  seedFiles(r.src, n);
  await run(r);
  for (const [id, f] of r.src.files) r.src.files.set(id, { ...f, perms: ['carol@corp.com'] });
  const bad = new Set<string>();
  const updates: number[] = [];
  const data = r.fp.env.SPRIGR!.data as Data;
  const real = data.partialUpdate!.bind(data);
  data.partialUpdate = async (objects, o) => {
    updates.push(objects.length);
    if (objects.some((x) => bad.has(x.objectID.split(':').pop()!))) {
      throw new Error(`env.SPRIGR.data.partialUpdate failed: ${opts.status ?? 502} partial_update_failed`);
    }
    return real(objects, o);
  };
  return { r, bad, updates, imports: r.fp.imports.length };
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('the permission refresh continues past a failing batch', () => {
  it('updates every other file, leaves the failing row as it is, and updates it later with its text kept', async () => {
    const { r, bad, imports } = await shared(25);
    bad.add('f07');
    const out = await refresh(r);
    expect(out).toMatchObject({ completed: true, restamped: 24, owed: 1 });
    expect(out!.error).toBeUndefined();
    expect(row(r, 'f08')!.acl_principals).toEqual(CAROL);
    expect(row(r, 'f07')).toMatchObject({ acl_principals: BOB, content: 'body 7' });

    bad.clear();
    expect((await run(r)).importOwed).toBeUndefined();
    expect(row(r, 'f07')).toMatchObject({ acl_principals: CAROL, content: 'body 7' });
    expect(r.fp.imports).toHaveLength(imports);
    expect(r.fp.deletes).toEqual([]);
  });

  it('imports the file whole when its update still fails but an import works', async () => {
    const { r, bad } = await shared(3);
    bad.add('f02');
    await refresh(r);
    expect((await run(r)).importOwed).toBeUndefined();
    await run(r);
    expect(row(r, 'f02')).toMatchObject({ acl_principals: CAROL, content: 'body 2' });
  });

  it.each([1, 3, 100])('holds, owes nothing and removes nothing while every update fails and deletes work (%i files)', async (n) => {
    const { r, bad } = await shared(n);
    for (const id of r.src.files.keys()) bad.add(id);
    for (let i = 0; i < 4; i++) {
      const out = await refresh(r);
      expect(out!.error).toMatch(/502/);
      expect(out).toMatchObject({ completed: false, restamped: 0 });
      expect(out!.owed).toBeUndefined();
      expect((await run(r)).importOwed).toBeUndefined();
    }
    expect(r.fp.acl.size).toBe(n);
    expect(r.fp.deletes).toEqual([]);
  });

  it('gets past a last page that holds only the failing file, once an update of another file has landed', async () => {
    const { r, bad } = await shared(6, { pageSize: 5 });
    bad.add('f06');
    expect(await refresh(r, { maxPages: 1 })).toMatchObject({ completed: false, restamped: 5 });
    expect(await refresh(r, { maxPages: 1 })).toMatchObject({ completed: true, owed: 1 });
    expect(row(r, 'f06')!.acl_principals).toEqual(BOB);
  });

  it('holds at that last page while no other update lands either', async () => {
    const { r, bad } = await shared(6, { pageSize: 5 });
    await refresh(r, { maxPages: 1 });
    const at = await link(r);
    for (const id of r.src.files.keys()) bad.add(id);
    const out = await refresh(r, { maxPages: 1 });
    expect(out!.error).toMatch(/502/);
    expect(out!.owed).toBeUndefined();
    expect(await link(r)).toBe(at);
  });

  /** Indexing passes until every one of `ids` is owed by indexing. */
  async function owedByIndexing(r: Rig, ids: string[]) {
    const data = r.fp.env.SPRIGR!.data as Data;
    const real = data.import.bind(data);
    data.import = async (objects, o) => {
      if (objects.some((x) => ids.includes(x.objectID.split(':').pop()!))) throw new Error('env.SPRIGR.data.import failed: 502 x');
      return real(objects, o);
    };
    for (const id of [...ids, 'f20']) r.src.touch(id, { name: `${id} v2.txt` });
    for (let i = 0; i < 4; i++) await run(r);
    expect((await run(r)).importOwed).toBe(ids.length);
    return () => void (data.import = real);
  }
  const f = (n: number) => `f${String(n).padStart(2, '0')}`;

  it.each([
    ['six', [1, 2, 3, 4, 5, 6]],
    ['seven', [1, 2, 3, 4, 5, 6, 7]],
    ['one in every part of the split', [1, 3, 5, 7, 9, 11, 13, 15, 17, 19]],
  ])('completes when records owed by indexing fail their update too (%s)', async (_, nums) => {
    const { r, bad } = await shared(20);
    const ids = nums.map(f);
    const heal = await owedByIndexing(r, ids);
    for (const id of ids) bad.add(id);
    for (let i = 0; i < 3; i++) {
      const out = await refresh(r, { intervalMs: 0 });
      expect(out!.error).toBeUndefined();
      expect(out).toMatchObject({ completed: true, owed: ids.length });
      await run(r);
    }
    expect(row(r, 'f18')!.acl_principals).toEqual(CAROL);
    expect(row(r, 'f01')).toMatchObject({ acl_principals: BOB, name: 'file 1.txt' });

    heal();
    bad.clear();
    for (let i = 0; i < 3; i++) await run(r);
    for (const id of ids) expect(row(r, id)).toMatchObject({ acl_principals: CAROL, name: `${id} v2.txt` });
  });

  it('still updates the permissions of a file whose import keeps failing', async () => {
    const { r } = await shared(20);
    await owedByIndexing(r, ['f01', 'f02']);
    expect(await refresh(r)).toMatchObject({ completed: true, restamped: 19, owed: 2 });
    expect(row(r, 'f01')).toMatchObject({ acl_principals: CAROL, name: 'file 1.txt' });
  });

  it('does not split a refused batch (4xx)', async () => {
    const { r, bad, updates } = await shared(3, { status: 400 });
    bad.add('f01');
    expect((await refresh(r))!.error).toMatch(/400/);
    expect(updates).toEqual([3]);
  });
});
