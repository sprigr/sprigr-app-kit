/**
 * sprigr-app-kit#292. A file-index tick runs every 15 minutes per actor, and
 * most passes find nothing new. Such a pass must not rewrite its unchanged
 * state row (one D1 row written per fire), and must not COUNT the
 * content-fill queue twice (one extra D1 read per fire).
 */
import { describe, expect, it } from 'vitest';
import { indexActorFiles } from '../src/indexer';
import type { FileIndexingStore } from '../src/types';
import { rig, seedFiles, type Rig } from './helpers/setup';

const MIN = 60_000;

function counting(store: FileIndexingStore) {
  const calls = { recordSuccess: 0, countPendingContentFills: 0 };
  const wrapped: FileIndexingStore = {
    ...store,
    recordSuccess: async (...a: Parameters<FileIndexingStore['recordSuccess']>) => {
      calls.recordSuccess++;
      return store.recordSuccess(...a);
    },
    ...(store.countPendingContentFills
      ? {
          countPendingContentFills: async (token: string) => {
            calls.countPendingContentFills++;
            return store.countPendingContentFills!(token);
          },
        }
      : {}),
    // The same COUNT, over two tokens in one read.
    ...(store.countPendingByToken
      ? {
          countPendingByToken: async (tokens: string[]) => {
            calls.countPendingContentFills++;
            return store.countPendingByToken!(tokens);
          },
        }
      : {}),
  };
  return { store: wrapped, calls };
}

async function caughtUp(): Promise<Rig> {
  const r = await rig('delta');
  seedFiles(r.src, 2);
  await indexActorFiles(r.adapter, r.store, r.fp.env, r.scope);
  expect((await r.store.load(r.scope))!).toMatchObject({ cursor: 'delta:2', last_status: 'ok' });
  return r;
}

describe('a caught-up pass leaves its state row alone (#292)', () => {
  it('writes no row when the cursor did not move and nothing was indexed', async () => {
    const r = await caughtUp();
    const before = (await r.store.load(r.scope))!;
    const c = counting(r.store);
    const out = await indexActorFiles(r.adapter, c.store, r.fp.env, r.scope);
    expect(out).toMatchObject({ indexed: 0, skipped: 0 });
    expect(out.error).toBeUndefined();
    expect(c.calls.recordSuccess).toBe(0);
    expect((await r.store.load(r.scope))!).toMatchObject({
      cursor: before.cursor,
      last_indexed_at: before.last_indexed_at,
      files_indexed: before.files_indexed,
    });
  });

  it('still writes once last_indexed_at is older than the heartbeat, so listEnabled keeps its order', async () => {
    const r = await caughtUp();
    const c = counting(r.store);
    const later = () => Date.now() + 31 * MIN;
    await indexActorFiles(r.adapter, c.store, r.fp.env, r.scope, { now: later });
    expect(c.calls.recordSuccess).toBe(1);
  });

  it('honours a caller heartbeat shorter than the default', async () => {
    const r = await caughtUp();
    const c = counting(r.store);
    const later = () => Date.now() + 6 * MIN;
    await indexActorFiles(r.adapter, c.store, r.fp.env, r.scope, { now: later, cursorHeartbeatMs: 5 * MIN });
    expect(c.calls.recordSuccess).toBe(1);
  });

  it('writes when the pass indexed a file', async () => {
    const r = await caughtUp();
    r.src.touch('f01', {});
    const c = counting(r.store);
    const out = await indexActorFiles(r.adapter, c.store, r.fp.env, r.scope);
    expect(out.indexed).toBe(1);
    expect(c.calls.recordSuccess).toBe(1);
    expect((await r.store.load(r.scope))!.cursor).toBe('delta:3');
  });

  it('writes to clear an error the last pass recorded', async () => {
    const r = await caughtUp();
    await r.store.recordError(r.scope, 'import_failed: boom');
    const c = counting(r.store);
    await indexActorFiles(r.adapter, c.store, r.fp.env, r.scope);
    expect(c.calls.recordSuccess).toBe(1);
    expect((await r.store.load(r.scope))!).toMatchObject({ last_status: 'ok', last_error: null });
  });
});

describe('a pass counts the content-fill queue once (#292)', () => {
  it('a caught-up pass with a deadline runs one COUNT and still reports the queue', async () => {
    const r = await caughtUp();
    const c = counting(r.store);
    const out = await indexActorFiles(r.adapter, c.store, r.fp.env, r.scope, { deadline: { at: Date.now() + 60_000 } });
    expect(out.error).toBeUndefined();
    expect(out.contentPending).toBe(0);
    expect(c.calls.countPendingContentFills).toBe(1);
  });
});
