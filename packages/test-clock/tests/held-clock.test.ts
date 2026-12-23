/**
 * #319: fake time must not pass while real async work runs. The "slow runner"
 * is reproduced on any machine by making WebCrypto take REAL milliseconds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeTimeoutSignals, onHeldClock } from '../src/index';

const realSetTimeout = globalThis.setTimeout;
const START = new Date('2026-01-01T00:00:00Z').getTime();
const DEADLINE_MS = 15_000;

/** Every digest takes `ms` of real time, as on a loaded runner. */
function slowDigest(ms: number) {
  const real = crypto.subtle.digest.bind(crypto.subtle);
  return vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...args) => {
    await new Promise((r) => realSetTimeout(r, ms));
    return real(...args);
  });
}

const digest = () => crypto.subtle.digest('SHA-256', new Uint8Array([1]));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** `work` under a fake deadline that is armed before any of its real work. */
function withDeadline<T>(work: () => Promise<T>): Promise<T | 'deadline'> {
  return Promise.race([work(), sleep(DEADLINE_MS).then(() => 'deadline' as const)]);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: START });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('onHeldClock', () => {
  it('real work before the call, inside its deadline, costs no fake time', async () => {
    slowDigest(150);
    let calls = 0;
    let startedAt = -1;
    const r = await onHeldClock(() => withDeadline(async () => {
      await digest();
      startedAt = Date.now() - START;
      calls++;
      await sleep(5_000);
      return Date.now() - START;
    }), { inFlight: () => calls > 0 });
    expect(startedAt).toBe(0);
    expect(r).toBe(5_000);
  });

  it('real work after the call is in flight costs no fake time either', async () => {
    slowDigest(150);
    let calls = 0;
    const r = await onHeldClock(() => withDeadline(async () => {
      calls++;
      await sleep(1_000);
      await digest();
      await digest();
      return Date.now() - START;
    }), { inFlight: () => calls > 0 });
    expect(r).toBe(1_000);
  });

  it('a hung call is cut exactly at its deadline', async () => {
    let calls = 0;
    const r = await onHeldClock(
      () => withDeadline(() => { calls++; return new Promise<never>(() => {}); }).then((v) => [v, Date.now() - START]),
      { inFlight: () => calls > 0 },
    );
    expect(r).toEqual(['deadline', DEADLINE_MS]);
  });

  it('stops at each timer in turn, so a backoff between two calls runs', async () => {
    const at: number[] = [];
    await onHeldClock(async () => {
      at.push(Date.now() - START);
      await sleep(37);
      at.push(Date.now() - START);
      await sleep(1_003);
      at.push(Date.now() - START);
    }, { inFlight: () => at.length > 0 });
    expect(at).toEqual([0, 37, 1_040]);
  });

  it('a call that settles without going out returns, and a rejection passes through', async () => {
    await expect(onHeldClock(async () => 'refused', { inFlight: () => false })).resolves.toBe('refused');
    await expect(onHeldClock(async () => { throw new Error('boom'); }, { inFlight: () => false })).rejects.toThrow('boom');
    expect(Date.now()).toBe(START);
  });

  it('fails by name when the call never goes out, leaving the clock where it was', async () => {
    const p = onHeldClock(() => withDeadline(() => new Promise<never>(() => {})), { inFlight: () => false, idleRealMs: 50 });
    await expect(p).rejects.toThrow(/never reported in flight/);
    expect(Date.now()).toBe(START);
  });

  it('fails by name when the call hangs with no timer to end it', async () => {
    let calls = 0;
    const p = onHeldClock(() => { calls++; return new Promise<never>(() => {}); }, { inFlight: () => calls > 0, idleRealMs: 50 });
    await expect(p).rejects.toThrow(/no fake timer is armed/);
  });

  it('fails when the call is still running after maxMs of fake time', async () => {
    let calls = 0;
    const p = onHeldClock(async () => { calls++; for (;;) await sleep(400); }, { inFlight: () => calls > 0, maxMs: 1_000 });
    await expect(p).rejects.toThrow(/still running after 1000 ms/);
  });

  it('refuses to run on the real clock', async () => {
    vi.useRealTimers();
    await expect(onHeldClock(async () => 1, { inFlight: () => true })).rejects.toThrow(/vi\.useFakeTimers/);
  });

  it('leaves crypto.subtle as it found it, a spy included', async () => {
    const own = () => Object.getOwnPropertyNames(crypto.subtle);
    const before = own();
    await onHeldClock(async () => { await digest(); }, { inFlight: () => true });
    expect(own()).toEqual(before);
    const spy = slowDigest(1);
    await onHeldClock(async () => { await digest(); }, { inFlight: () => true });
    expect(crypto.subtle.digest).toBe(spy);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('fakeTimeoutSignals', () => {
  it('puts AbortSignal.timeout on the fake clock, with the native TimeoutError', async () => {
    fakeTimeoutSignals();
    let calls = 0;
    const reason = await onHeldClock(() => new Promise<DOMException>((resolve) => {
      const signal = AbortSignal.timeout(DEADLINE_MS);
      signal.addEventListener('abort', () => resolve(signal.reason as DOMException));
      calls++;
    }), { inFlight: () => calls > 0 });
    expect(reason.name).toBe('TimeoutError');
    expect(Date.now() - START).toBe(DEADLINE_MS);
  });
});
