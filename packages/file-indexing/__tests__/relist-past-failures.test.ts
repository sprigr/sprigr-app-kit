/**
 * A library listed again on every pass, with one file the index keeps failing
 * on: the other files go on, unchanged ones keep their text, and the failing
 * file is neither lost nor read over and over.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drainPendingExtractions, indexActorFiles } from '../src/index';
import type { FileIndexingEnv, FileSourceAdapter } from '../src/index';
import type { FakeFile } from './helpers/fake-source';
import { clock, rig } from './helpers/setup';

type Data = NonNullable<NonNullable<FileIndexingEnv['SPRIGR']>['data']>;

const LIB = 'sp-a';
const oid = (id: string) => `ms:file:u:user_alice:${LIB}:${id}`;

async function library(count: number) {
  const r = await rig('delta');
  await r.store.recordSuccess(r.scope, 'delta:0', 0, 0);
  const put = (id: string, patch: Partial<FakeFile> = {}) =>
    r.src.files.set(id, {
      id,
      name: `${id}.txt`,
      mime: 'text/plain',
      content: `body ${id}`,
      createdAt: '2026-10-01T00:00:00Z',
      modifiedAt: '2026-10-01T00:00:00Z',
      perms: [],
      driveId: LIB,
      ...r.src.files.get(id),
      ...patch,
    });
  for (let i = 0; i < count; i++) put(`f${i}`);
  const downloads: string[] = [];
  const listed: number[] = [];
  const adapter: FileSourceAdapter<FakeFile> = {
    ...r.adapter,
    async downloadText(o, ctx) {
      downloads.push(String(o.itemId));
      return r.adapter.downloadText!(o, ctx);
    },
    extraScopes: async () => ({
      scopes: [
        {
          id: LIB,
          list: async (ctx) => {
            listed.push(ctx.deadline?.at ?? Infinity);
            return r.src.ids().map((id) => r.src.files.get(id)!);
          },
        },
      ],
    }),
  };
  const bad = { import: new Set<string>(), update: new Set<string>() };
  const data = r.fp.env.SPRIGR!.data as Data;
  for (const [method, ids] of [['import', bad.import], ['partialUpdate', bad.update]] as const) {
    const real = (data[method] as (...a: unknown[]) => unknown).bind(data);
    (data as unknown as Record<string, unknown>)[method] = async (objects: Array<{ objectID: string }>, o: unknown) => {
      if (objects.some((x) => ids.has(x.objectID.split(':').pop()!))) throw new Error(`env.SPRIGR.data.${method} failed: 503 upstream`);
      return real(objects, o);
    };
  }
  return {
    ...r,
    adapter,
    put,
    downloads,
    listed,
    bad,
    row: (id: string) => r.fp.acl.get(oid(id)),
    pass: (budget?: Parameters<typeof indexActorFiles>[4]) => indexActorFiles(adapter, r.store, r.fp.env, r.scope, budget),
  };
}

beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe('a library with one file the index keeps failing on', () => {
  it('its permissions cannot be written: the others get theirs, new files come in, and its text stays', async () => {
    const lib = await library(12);
    await lib.pass();
    for (let i = 0; i < 12; i++) lib.put(`f${i}`, { perms: ['bob@corp.com'] });
    lib.put('new');
    lib.bad.update.add('f3');
    lib.bad.import.add('f3');

    const out = await lib.pass();
    expect(out.error).toBeUndefined();
    expect(out.importOwed).toBe(1);
    expect(lib.row('f4')).toMatchObject({ content: 'body f4' });
    expect(lib.row('f4')!.acl_principals).toContain('user:bob@corp.com');
    expect(lib.row('new')).toMatchObject({ content: 'body new' });

    // Changed again while it is owed: the newest permissions land.
    lib.put('f3', { perms: ['carol@corp.com'] });
    await lib.pass();
    lib.bad.update.clear();
    lib.bad.import.clear();
    const healed = await lib.pass();
    expect(healed.importOwed).toBeUndefined();
    expect(lib.row('f3')!.acl_principals).toContain('user:carol@corp.com');
    expect(lib.row('f3')!.content).toBe('body f3');
    expect(lib.downloads.filter((id) => id === 'f3')).toHaveLength(1);
  });

  it('it cannot be imported: it is not read again on each pass, and gets its text once it lands', async () => {
    const lib = await library(12);
    lib.bad.import.add('f3');
    expect(await lib.pass()).toMatchObject({ importOwed: 1 });
    const reads = lib.downloads.length;
    for (let i = 0; i < 3; i++) expect(await lib.pass()).toMatchObject({ importOwed: 1 });
    expect(lib.downloads).toHaveLength(reads);
    expect(lib.row('f4')!.content).toBe('body f4');

    lib.bad.import.clear();
    await lib.pass();
    await lib.pass();
    expect(lib.row('f3')!.content).toBe('body f3');
  });

  it('it changes while owed: the new version lands', async () => {
    const lib = await library(12);
    lib.bad.import.add('f3');
    await lib.pass();
    lib.put('f3', { name: 'renamed.txt', content: 'second' });
    await lib.pass();
    lib.bad.import.clear();
    await lib.pass();
    await lib.pass();
    expect(lib.row('f3')).toMatchObject({ name: 'renamed.txt', content: 'second' });
  });

  it.each(['import', 'update'] as const)('its %s lands late and the source calls it gone once: its text still comes', async (what) => {
    const lib = await library(12);
    if (what === 'update') {
      await lib.pass();
      lib.put('f3', { perms: ['bob@corp.com'] });
    }
    lib.bad[what].add('f3');
    expect(await lib.pass()).toMatchObject({ importOwed: 1 });
    // An update that keeps failing is replaced by a whole import, without text.
    if (what === 'import') lib.bad.import.clear();
    const download = lib.adapter.downloadText!;
    lib.adapter.downloadText = async () => ({ text: '', missing: true });
    await lib.pass();
    lib.adapter.downloadText = download;
    lib.bad.update.clear();
    await lib.pass();
    expect(lib.row('f3')!.content).toBe('body f3');
  });

  it('it changes while owed and an older version still has a job: the new text lands', async () => {
    const lib = await library(12);
    const mime = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    lib.adapter.extractJobToken = async (o) => `job:${o.objectID}:${o.modifiedAt}`;
    lib.src.binary.set('f3', new TextEncoder().encode('slides'));
    lib.put('f3', { name: 'f3.pptx', mime, size: 1000 });
    lib.bad.import.add('f3');
    expect(await lib.pass()).toMatchObject({ importOwed: 1 });
    const [old] = await lib.store.listPendingExtractions(5);
    lib.put('f3', { modifiedAt: '2026-10-05T00:00:00Z' });
    await lib.pass();
    lib.bad.import.clear();
    await lib.pass();
    lib.fp.jobs.set(old!.job_token, { status: 'done', result: { ok: true, text: 'old slides' } });
    await drainPendingExtractions(lib.store, lib.fp.env);
    await lib.pass();
    const [job] = await lib.store.listPendingExtractions(5);
    expect(job).toBeDefined();
    lib.fp.jobs.set(job!.job_token, { status: 'done', result: { ok: true, text: 'new slides' } });
    await drainPendingExtractions(lib.store, lib.fp.env);
    expect(lib.row('f3')!.content).toBe('new slides');
  });

  it('after a failed import, listing leaves half the pass for splitting the batch', async () => {
    const lib = await library(12);
    const c = clock();
    await lib.store.recordError(lib.scope, 'import_failed: 503');
    const start = c.now();
    await lib.pass({ deadline: { at: start + 40_000 }, now: c.now });
    expect(lib.listed.at(-1)).toBeLessThanOrEqual(start + 20_000);
  });
});
