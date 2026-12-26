/**
 * An extra scope (a SharePoint library) is listed again on every pass. A file
 * that has not changed since must keep the text the index holds for it and
 * must not be queued for a fill again; and the listing must leave the pass
 * time to fill text.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_CONTENT_FILL_ATTEMPTS,
  MAX_EXTRACTION_ATTEMPTS,
  contentFillToken,
  drainPendingExtractions,
  indexActorFiles,
  purgeActor,
  textKnownToken,
} from '../src/index';
import type { FileIndexingContext, FileSourceAdapter, FilesJobResult } from '../src/index';
import type { FakeFile } from './helpers/fake-source';
import { clock, rig, type Rig } from './helpers/setup';

const LIB = 'sp-a';
const PDF = 'application/pdf';
const oid = (id: string) => `ms:file:u:user_alice:${LIB}:${id}`;

interface Library extends Rig {
  /** Texts downloaded, in order. */
  downloads: string[];
  row(id: string): Record<string, unknown>;
  queued(): Promise<string[]>;
  pass(budget?: Parameters<typeof indexActorFiles>[4]): ReturnType<typeof indexActorFiles>;
}

/** One library, listed whole on every pass, beside a drive with nothing new. */
async function library(
  files: FakeFile[],
  list?: (ctx: FileIndexingContext, all: () => FakeFile[]) => Promise<FakeFile[]>,
): Promise<Library> {
  const r = await rig('delta');
  await r.store.recordSuccess(r.scope, 'delta:0', 0, 0);
  const put = (f: FakeFile) => r.src.files.set(f.id, { createdAt: '2026-10-01T00:00:00Z', modifiedAt: '2026-10-01T00:00:00Z', perms: [], driveId: LIB, ...f });
  files.forEach(put);
  const downloads: string[] = [];
  const all = () => r.src.ids().map((id) => r.src.files.get(id)!);
  const adapter: FileSourceAdapter<FakeFile> = {
    ...r.adapter,
    async downloadText(o, ctx) {
      downloads.push(String(o.itemId));
      return r.adapter.downloadText!(o, ctx);
    },
    extraScopes: async () => ({ scopes: [{ id: LIB, list: async (ctx) => (list ? list(ctx, all) : all()) }] }),
  };
  return {
    ...r,
    adapter,
    downloads,
    row: (id) => r.fp.acl.get(oid(id))!,
    queued: async () =>
      (await r.store.listPendingContentFills!(contentFillToken(r.store.walkKey(r.scope)), 1000)).map((x) => x.object_id),
    pass: (budget) => indexActorFiles(adapter, r.store, r.fp.env, r.scope, budget),
  };
}

const text = (id: string, content = `body ${id}`): FakeFile => ({ id, name: `${id}.txt`, mime: 'text/plain', content });
const pdf = (id: string): FakeFile => ({ id, name: `${id}.pdf`, mime: PDF, size: 1000 });

describe('a file listed again unchanged', () => {
  it('keeps its text: it is not read, imported or queued again', async () => {
    const lib = await library([text('a'), text('b')]);
    await lib.pass();
    expect(lib.downloads).toEqual(['a', 'b']);
    lib.fp.imports.length = 0;

    const out = await lib.pass();
    expect(out).toMatchObject({ indexed: 2, extraScopesWalked: 1 });
    expect(lib.downloads).toEqual(['a', 'b']);
    expect(lib.fp.imports).toEqual([]);
    expect(await lib.queued()).toEqual([]);
    expect(lib.row('a').content).toBe('body a');
  });

  it('text filled later stays: more binaries than one pass can take are each extracted once', async () => {
    const files = Array.from({ length: 12 }, (_, i) => pdf(`p${10 + i}`));
    const lib = await library(files);
    for (const f of files) lib.src.binary.set(f.id, new TextEncoder().encode(`text ${f.id}`));
    for (let i = 0; i < 4; i++) await lib.pass();
    expect(files.filter((f) => lib.row(f.id).content !== `text ${f.id}`)).toEqual([]);
    expect(lib.fp.extractCalls).toHaveLength(12);
    expect(await lib.queued()).toEqual([]);
  });

  it('gets a permission change without losing its text', async () => {
    const lib = await library([text('a')]);
    await lib.pass();
    lib.src.files.set('a', { ...lib.src.files.get('a')!, perms: ['bob@corp.com'] });
    await lib.pass();
    expect(lib.row('a').acl_principals).toContain('user:bob@corp.com');
    expect(lib.row('a').content).toBe('body a');
    expect(lib.downloads).toEqual(['a']);
  });

  it('a file still waiting for its text is filled under its new permissions', async () => {
    const lib = await library(Array.from({ length: 6 }, (_, i) => pdf(`p${i}`)));
    for (let i = 0; i < 6; i++) lib.src.binary.set(`p${i}`, new TextEncoder().encode('t'));
    await lib.pass();
    const [waiting] = await lib.queued();
    const id = waiting!.split(':').at(-1)!;
    lib.src.files.set(id, { ...lib.src.files.get(id)!, perms: ['bob@corp.com'] });
    await lib.pass({ contentFillBudgetMs: 0 });
    const [row] = await lib.store.listPendingExtractionsFor([waiting!]);
    expect(JSON.parse(row!.record_json).acl_principals).toContain('user:bob@corp.com');
  });

  it('writes nothing of its own when nothing changed', async () => {
    const lib = await library([text('a')]);
    await lib.pass();
    const before = JSON.stringify(await lib.db.prepare('SELECT * FROM ms_pending_extractions').bind().all());
    await new Promise((r) => setTimeout(r, 5));
    await lib.pass();
    expect(JSON.stringify(await lib.db.prepare('SELECT * FROM ms_pending_extractions').bind().all())).toBe(before);
  });
});

describe('a file that is not the one the index holds', () => {
  it.each<[string, Partial<FakeFile>]>([
    ['changed', { content: 'new body', modifiedAt: '2026-10-05T00:00:00Z' }],
    ['renamed', { name: 'new name.txt', content: 'new body' }],
  ])('%s: it is read and imported again', async (_what, patch) => {
    const lib = await library([text('a'), text('b')]);
    await lib.pass();
    lib.src.files.set('a', { ...lib.src.files.get('a')!, ...patch });
    await lib.pass();
    expect(lib.downloads).toEqual(['a', 'b', 'a']);
    expect(lib.row('a')).toMatchObject({ content: 'new body', name: patch.name ?? 'a.txt' });
    expect(lib.row('b').content).toBe('body b');
  });

  it('changed when there is no time for text: it is queued', async () => {
    const lib = await library(Array.from({ length: 5 }, (_, i) => pdf(`p${i}`)));
    for (let i = 0; i < 5; i++) lib.src.binary.set(`p${i}`, new TextEncoder().encode('t'));
    await lib.pass();
    for (let i = 5; i < 11; i++) {
      lib.src.files.set(`p${i}`, { ...lib.src.files.get('p0')!, id: `p${i}` });
      lib.src.binary.set(`p${i}`, new TextEncoder().encode('t'));
    }
    await lib.pass();
    expect(await lib.queued()).toEqual([oid('p9')]); // p10 sorts before p5: five of the six fit
  });

  it('gone from the index: it is imported again, and the others keep their text', async () => {
    const lib = await library([text('a'), text('b'), text('c')]);
    await lib.pass();
    lib.fp.acl.delete(oid('b'));
    await lib.pass();
    await lib.pass();
    expect(lib.row('b').content).toBe('body b');
    expect(lib.downloads).toEqual(['a', 'b', 'c', 'b']);
  });

  it('its import failed: the next pass sends it again', async () => {
    const lib = await library([text('a')]);
    lib.fp.failImport = true;
    expect((await lib.pass()).error).toContain('import_failed');
    lib.fp.failImport = false;
    await lib.pass();
    expect(lib.row('a').content).toBe('body a');
  });

  it('its permissions could not be read when it changed: it counts as changed once they can', async () => {
    const lib = await library([text('a')]);
    await lib.pass();
    lib.src.files.set('a', { ...lib.src.files.get('a')!, content: 'new body', modifiedAt: '2026-10-05T00:00:00Z' });
    lib.src.failPerms.add('a');
    await lib.pass();
    lib.src.failPerms.clear();
    await lib.pass();
    expect(lib.row('a').content).toBe('new body');
  });
});

describe('a file whose text could not be extracted', () => {
  const refused = (status: number, error: string) => Object.assign(new Error(`files.extract failed: ${status} ${error}`), { status });

  /** One PDF, with `fail` called before each extraction. */
  async function onePdf(fail: () => void) {
    const lib = await library([pdf('p1')]);
    lib.src.binary.set('p1', new TextEncoder().encode('pdf text'));
    const files = lib.fp.env.SPRIGR!.files!;
    const extract = files.extract!.bind(files);
    let tries = 0;
    files.extract = async (input) => {
      tries++;
      fail();
      return extract(input);
    };
    return { lib, tries: () => tries };
  }

  it.each([
    ['the platform failed', () => refused(500, 'internal')],
    ['the call never landed', () => new Error('fetch failed')],
    ['the extractor gave up', () => refused(422, 'the extractor exited with an error')],
  ])('once, because %s: it is filled on the next pass', async (_why, error) => {
    let down = true;
    const { lib } = await onePdf(() => {
      if (down) throw error();
    });
    await lib.pass({ contentFillBudgetMs: 0 });
    expect(await lib.queued()).toEqual([oid('p1')]);
    down = false;
    await lib.pass();
    expect(lib.row('p1').content).toBe('pdf text');
    expect(await lib.queued()).toEqual([]);
  });

  it('every time: it is given up on, not tried for ever', async () => {
    const { lib, tries } = await onePdf(() => {
      throw refused(500, 'internal');
    });
    for (let i = 0; i < 12; i++) await lib.pass();
    expect(tries()).toBe(1 + MAX_CONTENT_FILL_ATTEMPTS); // once in the listing, then from the queue
    expect(await lib.queued()).toEqual([]);
  });

  it('because the source was rate-limiting: it waits without using up a try', async () => {
    const { lib, tries } = await onePdf(() => {});
    const download = lib.adapter.downloadBinary!;
    lib.adapter.downloadBinary = async () => new Response('slow down', { status: 429 });
    for (let i = 0; i < 2 * MAX_CONTENT_FILL_ATTEMPTS; i++) await lib.pass();
    expect(await lib.queued()).toEqual([oid('p1')]);
    lib.adapter.downloadBinary = download;
    await lib.pass();
    expect(lib.row('p1').content).toBe('pdf text');
    expect(tries()).toBe(1);
  });

  it('because it has none (a scan): it is not tried again', async () => {
    const { lib, tries } = await onePdf(() => {});
    lib.src.binary.set('p1', new Uint8Array());
    for (let i = 0; i < 3; i++) await lib.pass();
    expect(tries()).toBe(1);
    expect(await lib.queued()).toEqual([]);
  });

  it('because its job could not be recorded: it is queued instead', async () => {
    const lib = await library([{ id: 's1', name: 's1.pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', size: 1000 }]);
    lib.src.binary.set('s1', new TextEncoder().encode('slides'));
    const upsert = lib.store.upsertPendingExtraction.bind(lib.store);
    lib.store.upsertPendingExtraction = async () => {
      throw new Error('D1_ERROR: overloaded');
    };
    await lib.pass({ contentFillBudgetMs: 0 });
    expect(await lib.queued()).toEqual([oid('s1')]);
    lib.store.upsertPendingExtraction = upsert;
    await lib.pass();
    expect((await lib.store.listPendingExtractions(5)).map((r) => r.object_id)).toEqual([oid('s1')]);
  });
});

describe('a file whose extraction job failed', () => {
  const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  const slides = (id: string): FakeFile => ({ id, name: `${id}.pptx`, mime: PPTX, size: 1000 });
  const DONE: FilesJobResult = { status: 'done', result: { ok: true, text: 'slide text' } };

  /** One deck in a library. Like the platform, extract serves a failed job's
   *  error once under the same token before it starts the job again. */
  async function oneDeck() {
    const lib = await library([slides('s1')]);
    lib.src.binary.set('s1', new TextEncoder().encode('slides'));
    lib.adapter.extractJobToken = async (o) => `job:${o.objectID}:${o.modifiedAt}`;
    const files = lib.fp.env.SPRIGR!.files!;
    const extract = files.extract!.bind(files);
    let started = 0;
    files.extract = async (input) => {
      const job = lib.fp.jobs.get(input.job_token!);
      if (job?.status === 'error') {
        lib.fp.jobs.delete(input.job_token!);
        throw new Error('env.SPRIGR.files.extract failed: 422 job failed (callRef 0a1b2c)');
      }
      if (!job) {
        started++;
        lib.fp.jobs.set(input.job_token!, { status: 'running' });
      }
      return extract(input);
    };
    const jobRow = async () => (await lib.store.listPendingExtractions(5))[0];
    /** The jobs end this way, and the app polls them. */
    const settle = async (result: FilesJobResult | null) => {
      const row = await jobRow();
      if (row && result) lib.fp.jobs.set(row.job_token, result);
      else if (row) lib.fp.jobs.delete(row.job_token);
      await drainPendingExtractions(lib.store, lib.fp.env);
    };
    return { lib, jobRow, settle, started: () => started };
  }

  it.each<[string, FilesJobResult | null]>([
    ['with an error', { status: 'error' }],
    ['and the platform forgot it', null],
  ])('once, %s: the unchanged file gets its text later', async (_how, result) => {
    const { lib, settle } = await oneDeck();
    await lib.pass();
    await settle(result);
    await lib.pass();
    await lib.pass();
    await settle(DONE);
    expect(lib.row('s1').content).toBe('slide text');
    expect(await lib.queued()).toEqual([]);
  });

  it('by never ending: it is started again', async () => {
    const { lib, jobRow, settle } = await oneDeck();
    await lib.pass();
    for (let i = 0; i < MAX_EXTRACTION_ATTEMPTS; i++) await settle({ status: 'running' });
    expect(await jobRow()).toBeUndefined();
    await lib.pass();
    await settle(DONE);
    expect(lib.row('s1').content).toBe('slide text');
  });

  it('every time: it is given up on, until the file changes', async () => {
    const { lib, settle, started } = await oneDeck();
    for (let i = 0; i < 30; i++) {
      await lib.pass();
      await settle({ status: 'error' });
    }
    expect(started()).toBe(MAX_CONTENT_FILL_ATTEMPTS);
    expect(await lib.queued()).toEqual([]);
    lib.src.files.set('s1', { ...lib.src.files.get('s1')!, modifiedAt: '2026-10-05T00:00:00Z' });
    await lib.pass();
    await settle(DONE);
    expect(lib.row('s1').content).toBe('slide text');
  });

  it('and was removed while the job was polled: it does not come back', async () => {
    const { lib, jobRow } = await oneDeck();
    await lib.pass();
    const id = (await jobRow())!.object_id;
    lib.fp.env.SPRIGR!.files!.job = async () => {
      await lib.store.deletePendingExtraction(id);
      return { status: 'error' };
    };
    await drainPendingExtractions(lib.store, lib.fp.env);
    expect(await lib.store.listPendingExtractionsFor([id])).toEqual([]);
  });

  it.each<[string, FilesJobResult]>([
    ['ended well', { status: 'done', result: { ok: true, text: 'old slides' } }],
    ['failed', { status: 'error' }],
  ])('or %s after a pass took up a newer version: the newer job stays', async (_how, result) => {
    const { lib, jobRow, settle } = await oneDeck();
    await lib.pass();
    const old = (await jobRow())!.job_token;
    const files = lib.fp.env.SPRIGR!.files!;
    const poll = files.job!;
    files.job = async () => {
      lib.src.files.set('s1', { ...lib.src.files.get('s1')!, modifiedAt: '2026-10-05T00:00:00Z' });
      await lib.pass();
      return result;
    };
    await drainPendingExtractions(lib.store, lib.fp.env);
    files.job = poll;
    expect((await jobRow())?.job_token).not.toBe(old);
    await settle(DONE);
    expect(lib.row('s1').content).toBe('slide text');
  });

  it('on the main walk: the row is dropped, as before', async () => {
    const r = await rig('delta');
    r.src.put({ ...slides('m1'), perms: [] });
    r.src.binary.set('m1', new TextEncoder().encode('slides'));
    await indexActorFiles(r.adapter, r.store, r.fp.env, r.scope);
    const [row] = await r.store.listPendingExtractions(5);
    expect(row).toBeDefined();
    r.fp.jobs.set(row!.job_token, { status: 'error' });
    await drainPendingExtractions(r.store, r.fp.env);
    expect(await r.store.listPendingExtractionsFor([row!.object_id])).toEqual([]);
  });

  it('for an older version while the new one waited its turn: the new text still lands', async () => {
    const { lib, settle } = await oneDeck();
    await lib.pass();
    lib.src.files.set('s1', { ...lib.src.files.get('s1')!, modifiedAt: '2026-10-05T00:00:00Z' });
    // No time for text in this pass, so the changed file cannot be read.
    await lib.pass({ contentFillBudgetMs: 0, binaryStartReserveMs: 1_000_000, deadline: { at: Date.now() + 60_000 } });
    await settle({ status: 'done', result: { ok: true, text: 'old slides' } });
    await lib.pass();
    await settle(DONE);
    expect(lib.row('s1').content).toBe('slide text');
  });
});

describe('a file still listed that the source would not give up once', () => {
  it.each([404, 410])('its download answered %i: it is tried again', async (status) => {
    const lib = await library([pdf('p1')]);
    lib.src.binary.set('p1', new TextEncoder().encode('pdf text'));
    const download = lib.adapter.downloadBinary!;
    lib.adapter.downloadBinary = async () => new Response('no', { status });
    await lib.pass(); // the listing and the fill both get that answer
    lib.adapter.downloadBinary = download;
    await lib.pass();
    expect(lib.row('p1').content).toBe('pdf text');
  });

  it('its re-read said it was gone: it is tried again, and not for ever', async () => {
    const lib = await library([text('a')]);
    let reads = 0;
    let gone = true;
    lib.adapter.refetchEntry = async (o) => {
      reads++;
      return gone ? null : lib.src.files.get(String(o.itemId))!;
    };
    const download = lib.adapter.downloadText!;
    lib.adapter.downloadText = async () => {
      throw new Error('fetch failed');
    };
    await lib.pass();
    lib.adapter.downloadText = download;
    gone = false;
    await lib.pass();
    expect(lib.row('a').content).toBe('body a');

    gone = true;
    reads = 0;
    lib.adapter.downloadText = async () => {
      throw new Error('fetch failed');
    };
    lib.src.files.set('a', { ...lib.src.files.get('a')!, modifiedAt: '2026-10-05T00:00:00Z' });
    for (let i = 0; i < 12; i++) await lib.pass();
    expect(reads).toBe(MAX_CONTENT_FILL_ATTEMPTS);
    expect(await lib.queued()).toEqual([]);
  });

  it('it was queued by an older version of the package: the same rules hold', async () => {
    const lib = await library([pdf('p1')]);
    lib.src.binary.set('p1', new TextEncoder().encode('pdf text'));
    const noTime = () => ({ contentFillBudgetMs: 0, binaryStartReserveMs: 1_000_000, deadline: { at: Date.now() + 60_000 } });
    await lib.pass(noTime());
    // As 0.2.12 left it: a row that does not say a scope lists it, no versions.
    await lib.db.prepare('UPDATE ms_pending_extractions SET format = ? WHERE object_id = ?').bind(PDF, oid('p1')).run();
    await lib.store.deletePendingContentFills!(textKnownToken(lib.store.walkKey(lib.scope)));
    await lib.pass(noTime());
    const download = lib.adapter.downloadBinary!;
    lib.adapter.downloadBinary = async () => new Response('no', { status: 404 });
    await lib.pass();
    lib.adapter.downloadBinary = download;
    await lib.pass();
    expect(lib.row('p1').content).toBe('pdf text');
  });

  it('nobody could see it when its text was fetched: it is read once they can', async () => {
    const lib = await library([text('a')]);
    lib.adapter.refetchEntry = async (o) => ({ ...lib.src.files.get(String(o.itemId))!, perms: undefined });
    const download = lib.adapter.downloadText!;
    lib.adapter.downloadText = async () => {
      throw new Error('fetch failed');
    };
    await lib.pass(); // queued, then the fill finds no principal and drops it
    expect(await lib.queued()).toEqual([]);
    lib.adapter.downloadText = download;
    await lib.pass();
    expect(lib.row('a').content).toBe('body a');
  });
});

describe('what is remembered', () => {
  it('is no extraction job and no waiting file, and a purge drops it', async () => {
    const lib = await library([text('a')]);
    const out = await lib.pass();
    expect(out.contentPending).toBe(0);
    expect(await lib.store.listPendingExtractions(10)).toEqual([]);
    const rows = async () => (await lib.db.prepare('SELECT object_id FROM ms_pending_extractions').bind().all()).results;
    expect(await rows()).toHaveLength(1);
    await purgeActor(lib.adapter, lib.store, lib.fp.env, lib.scope);
    expect(await rows()).toEqual([]);
  });

  it('goes with the queue when indexing is switched on again, so waiting files are queued anew', async () => {
    const lib = await library(Array.from({ length: 6 }, (_, i) => pdf(`p${i}`)));
    for (let i = 0; i < 6; i++) lib.src.binary.set(`p${i}`, new TextEncoder().encode('t'));
    await lib.pass();
    expect(await lib.queued()).toHaveLength(1);
    await lib.store.enable(lib.scope, { connectedEmail: 'alice@corp.com', extra: { tenant_id: 'tenant-1' } });
    await lib.store.recordSuccess(lib.scope, 'delta:0', 0, 0); // the drive itself has nothing new
    expect(await lib.queued()).toHaveLength(0);
    await lib.pass();
    await lib.pass();
    expect([0, 1, 2, 3, 4, 5].map((i) => lib.row(`p${i}`).content)).toEqual(Array(6).fill('t'));
  });

  it('a refused permission patch is reported, and nothing is imported without its text', async () => {
    const lib = await library([text('a')]);
    await lib.pass();
    lib.fp.partialUpdateIndex = 'the-wrong-index';
    expect((await lib.pass()).error).toContain('extra_scope_failed');
    expect(lib.row('a').content).toBe('body a');
  });

  it('without data.partialUpdate every file is imported whole, as before', async () => {
    const lib = await library([text('a')]);
    delete lib.fp.env.SPRIGR!.data!.partialUpdate;
    await lib.pass();
    lib.src.files.set('a', { ...lib.src.files.get('a')!, perms: ['bob@corp.com'] });
    await lib.pass();
    expect(lib.row('a')).toMatchObject({ content: 'body a' });
    expect(lib.row('a').acl_principals).toContain('user:bob@corp.com');
  });
});

describe('time for text while a library is listed', () => {
  /** A listing that goes on for as long as it is allowed to. */
  async function endless(files: FakeFile[]) {
    const c = clock();
    const allowed: number[] = [];
    const lib = await library(files, async (ctx, all) => {
      allowed.push(ctx.deadline!.at - c.now());
      c.set(ctx.deadline!.at);
      return all();
    });
    return { lib, allowed, pass: () => lib.pass({ now: c.now, deadline: { at: c.now() + 60_000 } }) };
  }

  it('every pass with files waiting fills some, and all are filled in the end', async () => {
    const files = Array.from({ length: 30 }, (_, i) => pdf(`p${10 + i}`));
    const { lib, pass } = await endless(files);
    for (const f of files) lib.src.binary.set(f.id, new TextEncoder().encode(`text ${f.id}`));
    await pass(); // nothing waited yet, so the listing had the whole pass
    expect(await lib.queued()).toHaveLength(30);
    let left = 30;
    while (left > 0) {
      await pass();
      const now = (await lib.queued()).length;
      expect(now).toBeLessThan(left);
      left = now;
    }
    expect(files.filter((f) => lib.row(f.id).content !== `text ${f.id}`)).toEqual([]);
  });

  /** Permission reads at 1 s a file that stop at the deadline they are given,
   *  as microsoft-365's do: the files after it come back unread. */
  async function slowPermissions(files: FakeFile[]) {
    const c = clock();
    const lib = await library(files);
    const read = lib.adapter.resolvePrincipals.bind(lib.adapter);
    const seen: string[][] = [];
    lib.adapter.resolvePrincipals = async (entries, ctx) => {
      const inTime = entries.filter(() => {
        if (c.now() >= ctx.deadline!.at) return false;
        c.advance(1_000);
        return true;
      });
      if (entries.length > 0) seen.push(inTime.map((f) => f.id));
      return read(inTime, ctx);
    };
    return { lib, seen, pass: () => lib.pass({ now: c.now, deadline: { at: c.now() + 40_000 } }) };
  }

  it('permission reads that would take the whole pass leave time for text too', async () => {
    const files = Array.from({ length: 60 }, (_, i) => text(`t${10 + i}`));
    const { lib, pass } = await slowPermissions(files);
    await pass(); // nothing waited yet: the reads had the whole pass, 40 files
    expect(await lib.queued()).toHaveLength(40);
    expect((await pass()).contentFilled).toBeGreaterThan(0);
  });

  it('when the reads are cut short, files the index does not hold go first and no file is always last', async () => {
    const files = Array.from({ length: 60 }, (_, i) => text(`t${10 + i}`));
    const { lib, seen, pass } = await slowPermissions(files);
    await pass();
    await pass();
    expect(seen[1]!.slice(0, 20).sort()).toEqual(files.slice(40).map((f) => f.id));
    expect(files.filter((f) => !lib.row(f.id))).toEqual([]);

    // Something always waits, so every listing from here on is cut as well.
    let n = 0;
    const random = vi.spyOn(Math, 'random').mockImplementation(() => (n++ * 0.618) % 1);
    seen.length = 0;
    for (let i = 0; i < 12; i++) {
      await lib.store.upsertPendingExtraction({
        objectId: 'waits',
        jobToken: contentFillToken(lib.store.walkKey(lib.scope)),
        recordJson: '{}',
        format: PDF,
      });
      await pass();
    }
    random.mockRestore();
    expect(seen.every((ids) => ids.length < files.length)).toBe(true);
    expect(new Set(seen.flat()).size).toBe(files.length);
  });

  it('the listing keeps at least half the pass, and all of it when nothing waits', async () => {
    const { lib, allowed, pass } = await endless([pdf('p1')]);
    lib.src.binary.set('p1', new TextEncoder().encode('t'));
    await pass();
    await pass();
    await pass();
    expect(allowed[0]).toBe(60_000);
    expect(allowed[1]).toBeGreaterThanOrEqual(30_000);
    expect(allowed[1]).toBeLessThan(60_000);
    expect(allowed[2]).toBe(60_000);
  });
});
