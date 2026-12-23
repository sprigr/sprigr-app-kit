/**
 * A fake clock for vitest that real async work cannot race. Fake time stepped
 * in a loop passes while a token decrypt runs, so a slow runner fires a fake
 * deadline on a healthy call. This clock stands still until the call is in
 * flight, then moves timer to timer, and never while real work is pending.
 */
import { vi } from 'vitest';

export interface HeldClockOptions {
  /** True once the call under test is out, e.g. `() => posts > 0` from the fetch stub. */
  inFlight: () => boolean;
  /** The most fake ms the call may take. Default 60,000. */
  maxMs?: number;
  /** Real ms to wait for something to happen before failing. Default 4,000, under vitest's own
   *  5 s test timeout, so the reason is reported. */
  idleRealMs?: number;
}

// Taken at import, before a test fakes them.
const realImmediate = globalThis.setImmediate;
const realNow = performance.now.bind(performance);
const realTurn = () => new Promise<void>((r) => { realImmediate(() => r()); });

/** Event-loop turns with nothing pending before the clock may move: stream and
 *  promise chains (a Response body read) need several. */
const QUIET_TURNS = 10;

/** Count the crypto.subtle calls in progress: they run off the event loop, so
 *  no number of quiet turns shows that one has finished. */
function watchCrypto(): { pending: () => number; restore: () => void } {
  let pending = 0;
  const undo: Array<() => void> = [];
  const subtle = globalThis.crypto?.subtle as unknown as Record<string, unknown> | undefined;
  for (const name of subtle ? Object.getOwnPropertyNames(Object.getPrototypeOf(subtle)) : []) {
    const original = subtle![name];
    if (name === 'constructor' || typeof original !== 'function') continue;
    // A test's own spy sits on the instance: put exactly that back.
    const own = Object.getOwnPropertyDescriptor(subtle!, name);
    const counted = async (...args: unknown[]) => {
      pending++;
      try {
        return await original.apply(subtle, args);
      } finally {
        pending--;
      }
    };
    Object.defineProperty(subtle!, name, { value: counted, configurable: true, writable: true });
    undo.push(() => {
      if (own) Object.defineProperty(subtle!, name, own);
      else delete subtle![name];
    });
  }
  return { pending: () => pending, restore: () => undo.forEach((f) => f()) };
}

/**
 * Run `run` on the fake clock and settle as it does. Call `vi.useFakeTimers()`
 * first. Throws when the call never goes out, hangs with no timer to end it,
 * or is still running after `maxMs` of fake time.
 */
export async function onHeldClock<T>(run: () => Promise<T>, opts: HeldClockOptions): Promise<T> {
  if (!vi.isFakeTimers()) throw new Error('onHeldClock: call vi.useFakeTimers() first');
  const maxMs = opts.maxMs ?? 60_000;
  const idleRealMs = opts.idleRealMs ?? 4_000;
  const work = watchCrypto();
  // The cap is a fake timer of its own, so it needs no fake Date to measure.
  let expired = false;
  const cap = setTimeout(() => { expired = true; }, maxMs);
  try {
    let settled = false;
    const running = (async () => run())().finally(() => { settled = true; });
    // Awaited below; this only stops an early rejection reading as unhandled.
    running.catch(() => {});

    let started = false;
    let quiet = 0;
    let movedAt = realNow();
    while (!settled) {
      await realTurn();
      if (settled) break;
      started ||= opts.inFlight();
      const held = work.pending() > 0 ? 'a crypto.subtle call has not finished'
        : !started ? 'the call was never reported in flight'
        : !expired && vi.getTimerCount() <= 1 ? 'no fake timer is armed to end the call'
        : null;
      if (held) {
        quiet = 0;
        if (realNow() - movedAt > idleRealMs) throw new Error(`onHeldClock: ${held} (waited ${idleRealMs} real ms)`);
        continue;
      }
      if (++quiet < QUIET_TURNS) continue;
      if (expired) throw new Error(`onHeldClock: still running after ${maxMs} ms of fake time`);
      await vi.advanceTimersToNextTimerAsync();
      quiet = 0;
      movedAt = realNow();
    }
    return await running;
  } finally {
    clearTimeout(cap);
    work.restore();
  }
}

/**
 * Put `AbortSignal.timeout` on the fake `setTimeout`, with the native
 * TimeoutError. `vi.restoreAllMocks()` undoes it.
 */
export function fakeTimeoutSignals() {
  return vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), ms);
    return ctrl.signal;
  });
}
