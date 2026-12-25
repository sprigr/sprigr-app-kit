/**
 * sprigr-apps#2521: emission used to stop at 50 events per run and drop the
 * rest while the cursor moved past them. Now every event goes out, and when
 * the emission slice runs out the cursor holds at the first page whose events
 * were not attempted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emitFileEvents, type FileEvent } from '../src/events';
import { indexActorFiles } from '../src/indexer';
import { newCallTiming, withCallTiming } from '../src/tick-timing';
import type { FileIndexingEnv } from '../src/types';
import { rig, seedFiles } from './helpers/setup';

describe('sprigr-apps#2521: no per-run event cap', () => {
  it('emits all 120 changes of one incremental run', async () => {
    const r = await rig('drive');
    r.src.pageSize = 100;
    await indexActorFiles(r.adapter, r.store, r.fp.env, r.scope);
    seedFiles(r.src, 120);
    const out = await indexActorFiles(r.adapter, r.store, r.fp.env, r.scope);
    expect(out.indexed).toBe(120);
    expect(out.eventsEmitted).toBe(120);
    expect(r.fp.emitted.length).toBe(120);
    expect(new Set(r.fp.emitted.map((e) => e.payload.objectID)).size).toBe(120);
  });

  it('holds the cursor at the first page whose events the slice could not reach', async () => {
    const r = await rig('drive');
    await indexActorFiles(r.adapter, r.store, r.fp.env, r.scope); // empty drive: cursor chg:0
    seedFiles(r.src, 6); // three pages of two
    let t = 0;
    r.fp.env.SPRIGR!.emit = async (name: string, payload: unknown) => {
      t += 300; // each emit costs 300 ms of the 1000 ms slice
      r.fp.emitted.push({ name, payload: payload as Record<string, unknown> });
    };
    const out = await indexActorFiles(r.adapter, r.store, r.fp.env, r.scope, { now: () => t, emitBudgetMs: 1000 });
    expect(out.held).toBe(true);
    expect(out.eventsEmitted).toBe(4);
    expect((await r.store.load(r.scope))!.cursor).toBe('chg:4');
    const next = await indexActorFiles(r.adapter, r.store, r.fp.env, r.scope);
    expect(next.eventsEmitted).toBe(2);
    expect(r.fp.emitted.map((e) => e.payload.objectID).slice(-2)).toEqual(['gw:file:f05', 'gw:file:f06']);
    expect((await r.store.load(r.scope))!.cursor).toBe('chg:6');
  });

  it('emitFileEvents keeps going past a failed emit and reports the page it stopped at', async () => {
    const r = await rig('drive');
    const events = Array.from({ length: 5 }, (_, i) => ({ name: i === 1 ? 'bad' : 'ok', payload: { i }, page: i < 3 ? 0 : 1 }));
    r.fp.emitFailFor.add('bad');
    const outcome = await emitFileEvents(r.fp.env, events);
    expect(outcome).toEqual({ emitted: 4, failed: 1, suppressed: 0, firstUnattemptedPage: null });
    const cut = await emitFileEvents(r.fp.env, events, { deadline: { at: 0 }, now: () => 1 });
    expect(cut.firstUnattemptedPage).toBe(0);
  });
});

describe('#467: an event the platform did not queue is not counted as sent', () => {
  type Answer = unknown | (() => unknown);
  interface Call {
    name: string;
    dedupId: string | undefined;
  }
  const NOT_QUEUED = { ok: true, queued: false, error: 'Queue send failed: Internal Server Error' };
  const SENT = { ok: true, queued: true, eventId: 'evt_1' };
  /** What the injected `env.SPRIGR.emit` throws: the status is only in the message. */
  const thrown = (message: string, extra: Record<string, unknown> = {}) => () => {
    throw Object.assign(new Error(message), extra);
  };

  /** An emit that gives `answers` in turn, the last one for good, and a clock
   *  that only the emit (`emitMs`) and the waits move. */
  function platform(answers: Answer[], emitMs = 0) {
    const calls: Call[] = [];
    const waits: number[] = [];
    let t = 1_000;
    const env: FileIndexingEnv = {
      SPRIGR: {
        async emit(name: string, _payload: unknown, opts?: { dedupId?: string }) {
          const answer = answers[Math.min(calls.length, answers.length - 1)];
          calls.push({ name, dedupId: opts?.dedupId });
          t += emitMs;
          return typeof answer === 'function' ? (answer as () => unknown)() : answer;
        },
      },
    };
    const time = {
      now: () => t,
      sleep: async (ms: number) => {
        waits.push(ms);
        t += ms;
      },
    };
    return { env, calls, waits, time };
  }
  const updated: FileEvent = { name: 'x.file.updated', payload: { objectID: 'f1' }, page: 0 };
  const deleted: FileEvent = { name: 'x.file.deleted', payload: { objectID: 'f1' }, page: 0, claimObjectID: 'f1' };

  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    warn.mockRestore();
  });

  it('queued:false to the end is a failure: counted, logged with its reason, and the deletion claim given back', async () => {
    const p = platform([NOT_QUEUED]);
    const claims = new Set<string>();
    const out = await emitFileEvents(p.env, [deleted], {
      ...p.time,
      claim: async (id) => !claims.has(id) && !!claims.add(id),
      release: async (id) => void claims.delete(id),
    });
    expect(out).toEqual({ emitted: 0, failed: 1, suppressed: 0, firstUnattemptedPage: null });
    expect(claims.size).toBe(0);
    expect(p.calls).toHaveLength(3);
    const line = warn.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');
    expect(line).toContain('x.file.deleted');
    expect(line).toContain('Queue send failed');
  });

  it('queued:false then queued is one sent event, both tries under one dedupId, and the claim is kept', async () => {
    const p = platform([NOT_QUEUED, SENT]);
    const release = vi.fn(async (_id: string) => {});
    const out = await emitFileEvents(p.env, [deleted], { ...p.time, claim: async () => true, release });
    expect(out).toEqual({ emitted: 1, failed: 0, suppressed: 0, firstUnattemptedPage: null });
    expect(p.calls).toHaveLength(2);
    expect(p.calls[0]!.dedupId).toMatch(/.{16,}/);
    expect(p.calls[1]!.dedupId).toBe(p.calls[0]!.dedupId);
    // The platform's dedup can miss a copy sent within about a second.
    expect(p.waits[0]).toBeGreaterThan(1_000);
    expect(release).not.toHaveBeenCalled();
  });

  it.each([
    ['a 5xx in the message', thrown('env.SPRIGR.emit failed: 503 unavailable')],
    ['a 5xx status field', thrown('nope', { status: 500 })],
    ['a 408', thrown('env.SPRIGR.emit failed: 408 request_timeout')],
    ['a 429 in the message', thrown('env.SPRIGR.emit failed: 429 rate_limited')],
    ['a 429 status field', thrown('nope', { status: 429 })],
    ['a timeout', thrown('env.SPRIGR.emit timed out after 60000ms', { code: 'emit_timeout' })],
    ['an abort', thrown('The operation was aborted')],
    ['a network error', thrown('fetch failed')],
    ['ok:false', { ok: false }],
  ])('%s is tried again twice at most, under one dedupId', async (_what, answer) => {
    const lasting = platform([answer]);
    expect(await emitFileEvents(lasting.env, [updated], lasting.time)).toMatchObject({ emitted: 0, failed: 1 });
    expect(lasting.calls).toHaveLength(3);
    expect(new Set(lasting.calls.map((c) => c.dedupId)).size).toBe(1);
    expect(lasting.calls[0]!.dedupId).toBeTruthy();

    const short = platform([answer, SENT]);
    expect(await emitFileEvents(short.env, [updated], short.time)).toMatchObject({ emitted: 1, failed: 0 });
    expect(short.calls).toHaveLength(2);
  });

  it.each([
    ['in the message only', thrown('env.SPRIGR.emit failed: 400 event_not_declared')],
    ['with a status field', thrown('nope', { status: 403 })],
    ['a body that names a 5xx', thrown('emit failed: 404 upstream failed: 503')],
  ])('a refusal is not tried again (%s)', async (_what, answer) => {
    const p = platform([answer]);
    const release = vi.fn(async (_id: string) => {});
    expect(await emitFileEvents(p.env, [deleted], { ...p.time, release })).toMatchObject({ emitted: 0, failed: 1 });
    expect(p.calls).toHaveLength(1);
    expect(p.waits).toEqual([]);
    expect(release).toHaveBeenCalledWith('f1');
  });

  it.each([
    ['no_recipients', { ok: true, queued: true, settled: 'no_recipients' }],
    ['deduped', { ok: true, queued: true, settled: 'deduped' }],
    ['no queued field', { ok: true, eventId: 'evt_1' }],
    ['undefined', undefined],
    ['a string', 'ok'],
  ])('an answer of %s is a success, sent once', async (_what, answer) => {
    const p = platform([answer]);
    expect(await emitFileEvents(p.env, [updated], p.time)).toMatchObject({ emitted: 1, failed: 0 });
    expect(p.calls).toHaveLength(1);
  });

  it('two changes to one file never share a dedupId, in one call or in two', async () => {
    const p = platform([SENT]);
    await emitFileEvents(p.env, [updated, updated, deleted], p.time);
    await emitFileEvents(p.env, [updated, deleted], p.time);
    const ids = p.calls.map((c) => c.dedupId);
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(5);
  });

  it('starts no wait and no repeat that would end past the deadline', async () => {
    const p = platform([NOT_QUEUED], 300);
    const out = await emitFileEvents(p.env, [updated], { ...p.time, deadline: { at: 1_400 } });
    expect(out).toMatchObject({ emitted: 0, failed: 1, firstUnattemptedPage: null });
    expect(p.calls).toHaveLength(1);
    expect(p.waits).toEqual([]);
  });

  it('starts no repeat when the wait itself ran past the deadline', async () => {
    const p = platform([NOT_QUEUED]);
    let late = 0;
    const out = await emitFileEvents(p.env, [updated], {
      now: () => p.time.now() + late,
      sleep: async () => void (late = 60_000),
      deadline: { at: 11_000 },
    });
    expect(out).toMatchObject({ emitted: 0, failed: 1 });
    expect(p.calls).toHaveLength(1);
  });

  it('starts no repeat once 10 s have passed since the first try', async () => {
    const p = platform([thrown('env.SPRIGR.emit timed out after 60000ms')], 60_000);
    await emitFileEvents(p.env, [updated], p.time);
    expect(p.calls).toHaveLength(1);
    const slow = platform([NOT_QUEUED], 8_400);
    await emitFileEvents(slow.env, [updated], slow.time);
    expect(slow.calls).toHaveLength(2);
  });

  it('one failing event does not stop the others', async () => {
    const p = platform([SENT]);
    const env: FileIndexingEnv = {
      SPRIGR: { emit: async (name, payload, opts) => (name === 'bad' ? NOT_QUEUED : p.env.SPRIGR!.emit!(name, payload, opts)) },
    };
    const events = ['a', 'bad', 'b', 'c'].map((name, i) => ({ name, payload: {}, page: i < 2 ? 0 : 1 }));
    expect(await emitFileEvents(env, events, p.time)).toEqual({ emitted: 3, failed: 1, suppressed: 0, firstUnattemptedPage: null });
    expect(p.calls.map((c) => c.name)).toEqual(['a', 'b', 'c']);
  });

  it('the dedupId gets through withCallTiming', async () => {
    const p = platform([SENT]);
    const timed = withCallTiming(p.env, newCallTiming({ deadlineAt: 60_000, now: p.time.now }));
    await emitFileEvents(timed, [updated], p.time);
    expect(p.calls[0]!.dedupId).toBeTruthy();
  });

  it('a pass that could not announce a file counts it as not sent and still moves its cursor', async () => {
    const r = await rig('drive');
    await indexActorFiles(r.adapter, r.store, r.fp.env, r.scope);
    seedFiles(r.src, 1);
    vi.stubGlobal('setTimeout', (fn: () => void) => queueMicrotask(fn)); // the default wait, without the time
    let tries = 0;
    r.fp.env.SPRIGR!.emit = async () => (tries++, NOT_QUEUED);
    const out = await indexActorFiles(r.adapter, r.store, r.fp.env, r.scope);
    expect(out.eventsEmitted).toBe(0);
    expect(tries).toBe(3);
    expect((await r.store.load(r.scope))!.cursor).toBe('chg:1');
  });
});
