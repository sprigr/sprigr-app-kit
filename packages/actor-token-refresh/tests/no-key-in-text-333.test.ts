import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  ActorRefreshLatch,
  REFRESH_JOIN_WAIT_MS,
  RefreshJoinTimeoutError,
  RefreshLeaseBusyError,
  releaseRefreshLease,
  withRefreshLease,
  type D1Like,
} from '../src/index';

// sprigr/sprigr-app-kit#333: the key carries a person's id, so it may not
// reach a log line or an error message. The errors keep it as `actorKey`.
const KEY = 'u:usr_person_1';
const never = () => new Promise<string>(() => {});

function db(run: () => Promise<unknown>): D1Like {
  const stmt = { bind: () => stmt, run, first: async () => null };
  return { prepare: () => stmt } as unknown as D1Like;
}

describe('no log line or error message names the actor key', () => {
  let warn: MockInstance;
  beforeEach(() => {
    vi.useFakeTimers();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const logged = () => warn.mock.calls.flat().map(String).join('\n');

  it('a joiner that drops a stale refresh, and one that outwaits its replacement', async () => {
    const latch = new ActorRefreshLatch<string>();
    void latch.run(KEY, never);
    void latch.run(KEY, never);
    const failed = latch.run(KEY, never).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2 * REFRESH_JOIN_WAIT_MS);

    const err = (await failed) as RefreshJoinTimeoutError;
    expect(err).toBeInstanceOf(RefreshJoinTimeoutError);
    expect(err.actorKey).toBe(KEY);
    expect(err.message).toContain('did not settle within the join wait');
    expect(err.message).not.toContain(KEY);
    expect(logged()).toContain('dropped it and refreshing on this request');
    expect(logged()).not.toContain(KEY);
  });

  it('a lease another caller holds', () => {
    const err = new RefreshLeaseBusyError(KEY);
    expect(err.actorKey).toBe(KEY);
    expect(err.message).toContain('already in flight in another invocation');
    expect(err.message).not.toContain(KEY);
  });

  it('a lease that cannot be acquired, counted or released', async () => {
    const cfg = { table: 'refresh_lease', cachedToken: async () => null };
    const broken = db(async () => {
      throw new Error('D1 down');
    });
    await withRefreshLease(KEY, async () => 't', { ...cfg, db: broken });
    await withRefreshLease(KEY, async () => 't', { ...cfg, db: db(async () => ({})) });
    await releaseRefreshLease(broken, 'refresh_lease', KEY);

    expect(logged()).toContain('refresh lease acquire failed');
    expect(logged()).toContain('no meta.changes');
    expect(logged()).toContain('refresh lease release failed');
    expect(logged()).not.toContain(KEY);
  });
});
