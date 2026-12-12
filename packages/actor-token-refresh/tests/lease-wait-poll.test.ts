/**
 * sprigr/sprigr-team#18051: a caller that loses the refresh lease must keep
 * re-reading the cached token until the winner persists it, bounded by
 * `maxWaitMs` and the caller's deadline. One 500 ms wait failed every loser
 * of a simPRO burst: every simPRO refresh in 30 days of prod took longer
 * than that (p50 1.35 s, max 5.4 s), so the losers got `lease_busy`.
 *
 * Only a caller that passes its deadline gets the longer poll; one that
 * passes none keeps the old 500 ms bound, so a consumer bumping this
 * package without opting in still settles inside its old budget.
 *
 * The lease is held by a sibling isolate for the whole test: the fake D1
 * refuses every acquire, which is what a live row looks like from here.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ActorRefreshLatch,
  RefreshLeaseBusyError,
  type D1Like,
  type RefreshLeaseConfig,
} from '../src/index';

/** A D1 whose lease row is always held by someone else. */
function heldLeaseD1(): D1Like {
  return {
    prepare() {
      const stmt = {
        bind() {
          return stmt;
        },
        async first<T = unknown>(): Promise<T | null> {
          return null;
        },
        async run(): Promise<unknown> {
          return { meta: { changes: 0 } };
        },
      };
      return stmt;
    },
  };
}

/**
 * The fields under test are new; cast so this file still compiles against
 * the old config type and fails at run time, not at tsc.
 */
function cfg(extra: Record<string, unknown>): RefreshLeaseConfig<string> {
  return { db: heldLeaseD1(), table: 'simpro_refresh_lease', ...extra } as unknown as RefreshLeaseConfig<string>;
}

/** Start a losing caller and record when (in fake time) it settles. */
function startLoser(config: RefreshLeaseConfig<string>) {
  const latch = new ActorRefreshLatch<string>();
  const refresh = vi.fn(async () => 'should-not-happen');
  const t0 = Date.now();
  const outcome: { settledAfterMs: number | null; value?: string; error?: unknown } = { settledAfterMs: null };
  void latch.run('u:one', refresh, config).then(
    (value) => {
      outcome.value = value;
      outcome.settledAfterMs = Date.now() - t0;
    },
    (error: unknown) => {
      outcome.error = error;
      outcome.settledAfterMs = Date.now() - t0;
    },
  );
  return { outcome, refresh, t0 };
}

/** A cached token that the winner persists `afterMs` from now (fake time). */
function persistedAfter(afterMs: number): () => Promise<string | null> {
  const writeAt = Date.now() + afterMs;
  return async () => (Date.now() >= writeAt ? 'winner-token' : null);
}

describe('a lease loser polls for the winner\'s token (sprigr-team#18051)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('a caller with no deadline keeps the old 500 ms bound, even when the winner lands later', async () => {
    const { outcome, refresh } = startLoser(cfg({ cachedToken: persistedAfter(1_500) }));

    await vi.advanceTimersByTimeAsync(10_000);

    expect(outcome.error).toBeInstanceOf(RefreshLeaseBusyError);
    expect(outcome.settledAfterMs).toBeGreaterThanOrEqual(500);
    expect(outcome.settledAfterMs).toBeLessThan(750);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('returns the winner\'s token when the refresh takes 1.5 s, a typical simPRO redemption', async () => {
    const deadline = { at: Date.now() + 25_000 };
    const { outcome, refresh } = startLoser(cfg({ cachedToken: persistedAfter(1_500), deadline }));

    await vi.advanceTimersByTimeAsync(10_000);

    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toBe('winner-token');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('returns as soon as the token lands, not at the cap', async () => {
    const deadline = { at: Date.now() + 25_000 };
    const { outcome } = startLoser(cfg({ cachedToken: persistedAfter(1_500), pollMs: 250, deadline }));

    await vi.advanceTimersByTimeAsync(10_000);

    expect(outcome.value).toBe('winner-token');
    // One poll interval after the write at most, nowhere near the 6 s cap.
    expect(outcome.settledAfterMs).toBeGreaterThanOrEqual(1_500);
    expect(outcome.settledAfterMs).toBeLessThanOrEqual(1_750);
  });

  it('gives up at maxWaitMs with RefreshLeaseBusyError when the token never lands', async () => {
    const { outcome, refresh } = startLoser(cfg({ cachedToken: async () => null, maxWaitMs: 6_000, pollMs: 250 }));

    await vi.advanceTimersByTimeAsync(60_000);

    expect(outcome.error).toBeInstanceOf(RefreshLeaseBusyError);
    // Not early (the old single 500 ms wait), and not at the 30 s lease TTL.
    expect(outcome.settledAfterMs).toBeGreaterThanOrEqual(6_000);
    expect(outcome.settledAfterMs).toBeLessThan(6_500);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('stops at the caller\'s deadline when that comes before maxWaitMs', async () => {
    const deadline = { at: Date.now() + 2_000 };
    const { outcome } = startLoser(
      cfg({ cachedToken: async () => null, maxWaitMs: 6_000, pollMs: 250, deadline }),
    );

    await vi.advanceTimersByTimeAsync(60_000);

    expect(outcome.error).toBeInstanceOf(RefreshLeaseBusyError);
    expect(outcome.settledAfterMs).toBeGreaterThanOrEqual(1_750);
    expect(outcome.settledAfterMs).toBeLessThanOrEqual(2_000);
  });
});
