/**
 * 0.2.16: a binary the main walk could not read for a reason that may pass is
 * queued and read again later. The cursor has moved past it, so nothing else
 * would come back for it until the file changes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAILED_BINARY_RETRY_WAIT_MS, indexActorFiles, type FileSourceAdapter, type IndexedFileObject } from '../src/index';
import type { FakeFile } from './helpers/fake-source';
import { rig, type Rig } from './helpers/setup';

const PDF = 'application/pdf';
const MINUTE = 60_000;

/** As the platform's wrapper throws them: the status is only in the message. */
const thrown = (call: 'putStream' | 'extract', status: number, detail = 'unavailable') =>
  new Error(`env.SPRIGR.files.${call} failed: ${status} ${detail} (callRef 0a1b2c)`);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface Failing {
  put?: Error;
  extract?: Error;
  download?: number;
}

/** PDFs in a source whose reads fail while `failing` is set, one pass a minute. */
async function source(count: number, first: Failing) {
  const r: Rig = await rig('drive');
  r.src.pageSize = 1_000;
  for (let i = 0; i < count; i++) {
    r.src.put({ id: `p${i}`, name: `p${i}.pdf`, mime: PDF, size: 8 * 1024 * 1024, perms: [] });
    r.src.binary.set(`p${i}`, new TextEncoder().encode(`text ${i}`));
  }
  const state = { failing: first as Failing };
  const files = r.fp.env.SPRIGR!.files!;
  const { putStream, extract } = files;
  files.putStream = async (key, body, opts) => {
    if (state.failing.put) throw state.failing.put;
    return putStream!.call(files, key, body, opts);
  };
  files.extract = async (input) => {
    if (state.failing.extract) throw state.failing.extract;
    return extract!.call(files, input);
  };
  const downloads = new Map<string, number>();
  const adapter: FileSourceAdapter<FakeFile> = {
    ...r.adapter,
    async downloadBinary(o: IndexedFileObject, ctx) {
      downloads.set(o.objectID, (downloads.get(o.objectID) ?? 0) + 1);
      if (state.failing.download) return new Response('no', { status: state.failing.download });
      return r.adapter.downloadBinary!(o, ctx);
    },
  };
  const id = (i: number) => `gw:file:p${i}`;
  return {
    r,
    adapter,
    recover: () => (state.failing = {}),
    downloads: (i: number) => downloads.get(id(i)) ?? 0,
    totalDownloads: () => [...downloads.values()].reduce((a, b) => a + b, 0),
    text: (i: number) => r.fp.acl.get(id(i))?.content,
    pending: () => r.store.listPendingExtractionsFor(Array.from({ length: count }, (_, i) => id(i))),
    async pass() {
      const out = await indexActorFiles(adapter, r.store, r.fp.env, r.scope);
      vi.setSystemTime(Date.now() + MINUTE);
      return out;
    },
  };
}

describe('a binary the main walk could not read for now', () => {
  it.each<[string, Failing]>([
    ['the temporary copy could not be stored (500)', { put: thrown('putStream', 500, 'internal_error') }],
    ['the reader was away (503)', { extract: thrown('extract', 503) }],
    ['a call that never landed', { extract: new Error('fetch failed') }],
    ['the source answered 500', { download: 500 }],
    ['the source answered 429', { download: 429 }],
  ])('%s: it is queued, and a later pass fills its text', async (_what, failing) => {
    const s = await source(1, failing);
    const first = await s.pass();
    expect(first).toMatchObject({ indexed: 1, contentPending: 1 });
    expect(first.error).toBeUndefined();
    expect(s.text(0)).toBe('');

    s.recover();
    expect(await s.pass()).toMatchObject({ contentFilled: 1, contentPending: 0 });
    expect(s.text(0)).toBe('text 0');
  });

  it.each<[string, Failing]>([
    ['the platform refused the document', { extract: thrown('extract', 422, 'extraction failed') }],
    ['the platform refused the copy', { put: thrown('putStream', 413, 'too_large') }],
    ['the file is gone', { download: 404 }],
  ])('%s: it is not queued', async (_what, failing) => {
    const s = await source(1, failing);
    expect(await s.pass()).toMatchObject({ indexed: 1, contentPending: 0 });
    expect(await s.pending()).toEqual([]);
  });

  it('is not read again in the pass that failed on it', async () => {
    const s = await source(1, { download: 500 });
    await s.pass();
    expect(s.downloads(0)).toBe(1);
  });

  it('asks a rate-limited source once a pass, however many files wait', async () => {
    const s = await source(4, { download: 429 });
    expect(await s.pass()).toMatchObject({ contentPending: 4 });
    expect(s.totalDownloads()).toBe(1);
  });
});

describe('what a long failure costs', () => {
  it('an hour of failing downloads: one row a file, few downloads, the cursor moves, and the text arrives after', async () => {
    const files = 3;
    const s = await source(files, { download: 503 });
    for (let minute = 0; minute < 60; minute++) {
      const out = await s.pass();
      expect(out.error).toBeUndefined();
      expect(out.contentPending).toBe(files);
    }
    expect(await s.pending()).toHaveLength(files);
    // The walk's own read, one on the next pass, then after 10, 20 and 40 minutes at the least.
    for (let i = 0; i < files; i++) expect(s.downloads(i)).toBeLessThanOrEqual(4);

    // New files are listed and read as usual while those wait.
    s.recover();
    s.r.src.put({ id: 'new', name: 'new.pdf', mime: PDF, perms: [] });
    s.r.src.binary.set('new', new TextEncoder().encode('new text'));
    await s.pass();
    expect(s.r.fp.acl.get('gw:file:new')!.content).toBe('new text');

    for (let minute = 0; minute < 60; minute++) await s.pass();
    for (let i = 0; i < files; i++) expect(s.text(i)).toBe(`text ${i}`);
    expect(await s.pending()).toEqual([]);
  });

  it('a file that never reads is let go after five tries, spread over more than two hours', async () => {
    const s = await source(1, { download: 503 });
    let minutes = 0;
    while (((await s.pass()).contentPending ?? 0) > 0 && minutes < 1_000) minutes++;
    expect(s.downloads(0)).toBe(6);
    expect(minutes).toBeGreaterThan(120);
    expect(FAILED_BINARY_RETRY_WAIT_MS).toBe(10 * MINUTE);
    for (let i = 0; i < 30; i++) await s.pass();
    expect(s.downloads(0)).toBe(6);
  });
});
