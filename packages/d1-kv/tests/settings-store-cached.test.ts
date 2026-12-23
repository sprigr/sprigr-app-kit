/**
 * `cached: { ttlMs }` on makeSettingsStore (#287): a hot path reads each key
 * from D1 once per isolate per ttl, and a write through the store is seen at
 * once by the isolate that made it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSettingsStore } from '../src/settings-store';
import type { D1Like } from '../src/types';
import { makeMockD1, type DbState } from './mock-d1';

const TTL = 60_000;
const table = 'acme_settings';

/** A mock D1 that counts value reads and can hold one read open. */
function countingD1(initial: DbState) {
  const inner = makeMockD1(initial);
  const state = { reads: 0, hold: null as Promise<void> | null, failWrites: false };
  const wrap = (sql: string, stmt: ReturnType<D1Like['prepare']>): ReturnType<D1Like['prepare']> => ({
    bind: (...args: unknown[]) => wrap(sql, stmt.bind(...args)),
    async run() {
      if (state.failWrites) throw new Error('D1_ERROR: overloaded');
      return stmt.run();
    },
    async first<T = unknown>() {
      state.reads += 1;
      const row = await stmt.first<T>();
      if (state.hold) await state.hold;
      return row;
    },
    all: <T = unknown>() => stmt.all<T>(),
  });
  const db: D1Like = { prepare: (sql: string) => wrap(sql, inner.prepare(sql)) };
  return { db, state, inner };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000, toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('makeSettingsStore with cached (#287)', () => {
  it('reads a key once until the ttl passes, across stores built per request', async () => {
    const { db, state } = countingD1({ [table]: { env: 'live' } });
    const open = () => makeSettingsStore({ db, table, cached: { ttlMs: TTL } });
    expect(await open().get('env')).toBe('live');
    expect(await open().get('env')).toBe('live');
    expect(state.reads).toBe(1);
    vi.setSystemTime(Date.now() + TTL);
    expect(await open().get('env')).toBe('live');
    expect(state.reads).toBe(2);
  });

  it('remembers that a key is absent', async () => {
    const { db, state } = countingD1({ [table]: {} });
    const store = makeSettingsStore({ db, table, cached: { ttlMs: TTL } });
    expect(await store.get('missing')).toBeNull();
    expect(await store.get('missing')).toBeNull();
    expect(state.reads).toBe(1);
  });

  it('a set or a delete through any store on the table is seen at once', async () => {
    const { db } = countingD1({ [table]: { a: 'old' } });
    const reader = makeSettingsStore({ db, table, cached: { ttlMs: TTL } });
    const plain = makeSettingsStore({ db, table });
    expect(await reader.get('a')).toBe('old');
    await reader.set('a', 'new');
    expect(await reader.get('a')).toBe('new');
    await plain.set('a', 'newer');
    expect(await reader.get('a')).toBe('newer');
    await plain.delete('a');
    expect(await reader.get('a')).toBeNull();
  });

  it('a read that began before a write does not put the old value back', async () => {
    const { db, state } = countingD1({ [table]: { a: 'old' } });
    const store = makeSettingsStore({ db, table, cached: { ttlMs: TTL } });
    let release!: () => void;
    state.hold = new Promise((r) => { release = r; });
    const slow = store.get('a');
    await Promise.resolve();
    await store.set('a', 'new');
    state.hold = null;
    release();
    expect(await slow).toBe('old');
    expect(await store.get('a')).toBe('new');
  });

  it('a failed write leaves nothing remembered, so the next read asks D1', async () => {
    const { db, state } = countingD1({ [table]: { a: 'old' } });
    const store = makeSettingsStore({ db, table, cached: { ttlMs: TTL } });
    await store.get('a');
    state.failWrites = true;
    await expect(store.set('a', 'new')).rejects.toThrow('overloaded');
    expect(await store.get('a')).toBe('old');
    expect(state.reads).toBe(2);
  });

  it('never shares values between databases or tables', async () => {
    const one = countingD1({ [table]: { a: '1' }, other_settings: { a: '3' } });
    const two = countingD1({ [table]: { a: '2' } });
    const cached = { ttlMs: TTL };
    expect(await makeSettingsStore({ db: one.db, table, cached }).get('a')).toBe('1');
    expect(await makeSettingsStore({ db: two.db, table, cached }).get('a')).toBe('2');
    expect(await makeSettingsStore({ db: one.db, table: 'other_settings', cached }).get('a')).toBe('3');
  });

  it('a store without cached still reads D1 every time', async () => {
    const { db, state } = countingD1({ [table]: { a: '1' } });
    await makeSettingsStore({ db, table, cached: { ttlMs: TTL } }).get('a');
    const plain = makeSettingsStore({ db, table });
    await plain.get('a');
    await plain.get('a');
    expect(state.reads).toBe(3);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('refuses a ttlMs of %s', (ttlMs) => {
    const { db } = countingD1({});
    expect(() => makeSettingsStore({ db, table, cached: { ttlMs } })).toThrow(/ttlMs/);
  });
});
