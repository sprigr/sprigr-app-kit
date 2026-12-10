/**
 * 0.2.0 (sprigr-apps#6896): a walk that runs for days keeps expiring what ages
 * out while it runs, an unfinished walk past the caller's age limit is closed
 * and a fresh one started, every result says why the tick stopped, and a
 * listing with no `files` array (or one that throws) is a failed listing, not
 * an empty last page.
 *
 * The new result fields are read through `loose` so this file compiles
 * against 0.1.0's types, and fails there on behaviour, not on tsc.
 */

import { describe, expect, it } from 'vitest';
import { runFileSweep, type FileSweepOptions, type SweepFilesApi } from '../src/index';

const DAY = 86_400_000;
const NOW = Date.parse('2026-10-30T12:00:00Z');
const OFFLOAD = /^read_file\/[a-z]+\/[0-9a-f]{40}\/[^/]+$/;
const sha = (n: number) => n.toString(16).padStart(40, '0');
const key = (n: number) => `read_file/acme/${sha(n)}/f${n}.ts`;
/** An ISO upload time `days` days before NOW. */
const before = (days: number) => new Date(NOW - days * DAY).toISOString();

type Loose = Record<string, unknown> & {
  stop_reason?: unknown;
  rolled_over?: Record<string, unknown> | null;
  state?: Record<string, unknown> | null;
};
const loose = (v: unknown) => v as Loose;

type Stored = { key: string; bytes: number; uploaded: string };

/** The platform's list shape: pages of `pageSize`, cursor = last key listed (as with R2). */
function fakeStore(initial: Stored[], pageSize = 1) {
  const objects = new Map(initial.map((f) => [f.key, f]));
  const deleted: string[] = [];
  let listAnswer: 'normal' | 'not_ok' | 'throws' = 'normal';
  const files: SweepFilesApi = {
    async list(prefix, opts) {
      if (listAnswer === 'not_ok') return { ok: false } as never;
      if (listAnswer === 'throws') throw new Error('listing refused');
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      const after = opts?.cursor ? keys.filter((k) => k > opts.cursor!) : keys;
      const page = after.slice(0, pageSize).map((k) => objects.get(k)!);
      const more = after.length > page.length;
      return { files: page, truncated: more, cursor: more ? page[page.length - 1]!.key : undefined };
    },
    async delete(k) {
      deleted.push(k);
      objects.delete(k);
      return { ok: true };
    },
  };
  return { files, objects, deleted, answerLists: (a: typeof listAnswer) => { listAnswer = a; } };
}

function memoryState() {
  let raw: string | null = null;
  return { store: { read: async () => raw, write: async (r: string) => { raw = r; } }, peek: () => raw };
}

function options(files: SweepFilesApi, state: FileSweepOptions['state'], over: Partial<FileSweepOptions> & Record<string, unknown> = {}): FileSweepOptions {
  return {
    files,
    prefixes: ['read_file/'],
    classify: (k) => (OFFLOAD.test(k) ? 'read_file' : null),
    // The second argument is the tick's time from 0.2.0 (the walk's start before).
    isExpired: (uploadedMs, asOf) => uploadedMs + 7 * DAY < asOf,
    mode: 'delete',
    walkId: '2026-10-30',
    state,
    now: () => NOW,
    ...over,
  } as FileSweepOptions;
}

describe('the expiry horizon moves with the tick', () => {
  // Page 1 holds a fresh key, so a one-listing first tick leaves the walk unfinished on day 0.
  const seed = (): Stored[] => [
    { key: key(1), bytes: 1, uploaded: before(1) },
    { key: key(2), bytes: 1, uploaded: before(5) }, // 8 days old on day 3
    { key: key(3), bytes: 1, uploaded: before(3) }, // 6 days old on day 3
  ];

  it('H1: a walk resumed on day 3 deletes what aged past retention since the walk started', async () => {
    const store = fakeStore(seed());
    const state = memoryState();
    const first = await runFileSweep(options(store.files, state.store, { maxListingsPerTick: 1 }));
    expect(first.done).toBe(false);
    expect(store.deleted).toEqual([]);

    const day3 = await runFileSweep(options(store.files, state.store, { now: () => NOW + 3 * DAY }));

    expect(store.deleted).toContain(key(2));
    expect(day3.done).toBe(true);
  });

  it('H2 (guard): on that day 3 tick, a key 6 days old is kept', async () => {
    const store = fakeStore(seed());
    const state = memoryState();
    await runFileSweep(options(store.files, state.store, { maxListingsPerTick: 1 }));
    await runFileSweep(options(store.files, state.store, { now: () => NOW + 3 * DAY }));

    expect(store.deleted).not.toContain(key(3));
    expect(store.objects.has(key(3))).toBe(true);
  });
});

describe('an unfinished walk past maxWalkAgeMs rolls over', () => {
  const seed = (): Stored[] => [1, 2, 3].map((n) => ({ key: key(n), bytes: 10, uploaded: before(1) }));

  it('R1: a 10 day old unfinished walk under a 7 day limit is closed, and a fresh walk starts under the new id', async () => {
    const store = fakeStore(seed());
    const state = memoryState();
    await runFileSweep(options(store.files, state.store, { maxListingsPerTick: 1, mode: 'report' }));

    const later = NOW + 10 * DAY;
    const result = loose(await runFileSweep(options(store.files, state.store, {
      mode: 'report', walkId: '2026-11-09', now: () => later, maxWalkAgeMs: 7 * DAY,
    })));

    expect(result.rolled_over).toMatchObject({ walk_id: '2026-10-30', started_at: NOW, mode: 'report', listings: 1 });
    expect((result.rolled_over?.seen as Record<string, unknown>)?.read_file).toEqual({ objects: 1, bytes: 10 });
    expect(result.state).toMatchObject({ walk_id: '2026-11-09', started_at: later });
    // The fresh walk counts from the first page again, never adding to the old walk's tallies.
    expect((result.state?.seen as Record<string, unknown>)?.read_file).toEqual({ objects: 3, bytes: 30 });
  });

  it('R2 (guard): a 5 day old walk, or any walk with no limit set, still resumes', async () => {
    for (const over of [{ maxWalkAgeMs: 7 * DAY, at: NOW + 5 * DAY }, { at: NOW + 30 * DAY }]) {
      const store = fakeStore(seed());
      const state = memoryState();
      await runFileSweep(options(store.files, state.store, { maxListingsPerTick: 1, mode: 'report' }));

      const { at, ...rest } = over;
      const result = loose(await runFileSweep(options(store.files, state.store, {
        mode: 'report', walkId: 'another-day', now: () => at, ...rest,
      })));

      expect(result.rolled_over ?? null).toBeNull();
      expect(result.state).toMatchObject({ walk_id: '2026-10-30', started_at: NOW });
    }
  });
});

describe('every result says why the tick stopped', () => {
  const expired = (n: number): Stored => ({ key: key(n), bytes: 1, uploaded: before(20) });

  it('S1: delete_cap, budget, listing_cap, finished and already_done', async () => {
    const cap = fakeStore([1, 2, 3].map(expired), 10);
    expect(loose(await runFileSweep(options(cap.files, memoryState().store, { maxDeletesPerTick: 1 }))).stop_reason).toBe('delete_cap');

    let calls = 0;
    const budget = fakeStore([1, 2, 3].map(expired), 10);
    expect(loose(await runFileSweep(options(budget.files, memoryState().store, { hasBudget: () => calls++ < 2 }))).stop_reason).toBe('budget');

    const listings = fakeStore([1, 2, 3].map(expired), 1);
    expect(loose(await runFileSweep(options(listings.files, memoryState().store, { maxListingsPerTick: 1, mode: 'report' }))).stop_reason).toBe('listing_cap');

    const done = fakeStore([expired(1)], 10);
    const state = memoryState();
    expect(loose(await runFileSweep(options(done.files, state.store))).stop_reason).toBe('finished');
    expect(loose(await runFileSweep(options(done.files, state.store))).stop_reason).toBe('already_done');
  });
});

describe('a listing that does not answer with files is a failed listing', () => {
  const seed = (): Stored[] => [{ key: key(1), bytes: 1, uploaded: before(20) }];

  it('F1: {ok:false} leaves the prefix unwalked, the walk unfinished, and the next tick lists it again', async () => {
    const store = fakeStore(seed());
    const state = memoryState();
    store.answerLists('not_ok');

    const failed = loose(await runFileSweep(options(store.files, state.store)));

    expect(failed.done).toBe(false);
    expect(failed.stop_reason).toBe('listing_failed');
    expect(failed.state ?? null).toMatchObject({ prefix_index: 0, cursor: null, done_at: null });

    store.answerLists('normal');
    const next = await runFileSweep(options(store.files, state.store));
    expect(next.done).toBe(true);
    expect(store.deleted).toEqual([key(1)]);
  });

  it('F3: a listing that throws is handled the same way', async () => {
    const store = fakeStore(seed());
    const state = memoryState();
    store.answerLists('throws');

    const failed = loose(await runFileSweep(options(store.files, state.store)));

    expect(failed.done).toBe(false);
    expect(failed.stop_reason).toBe('listing_failed');

    store.answerLists('normal');
    const next = await runFileSweep(options(store.files, state.store));
    expect(next.done).toBe(true);
    expect(store.deleted).toEqual([key(1)]);
  });

  it('F2 (guard): {files: [], truncated: false} is still a finished prefix', async () => {
    const files: SweepFilesApi = { list: async () => ({ files: [], truncated: false }), delete: async () => ({ ok: true }) };
    const result = await runFileSweep(options(files, memoryState().store));
    expect(result.done).toBe(true);
  });
});
