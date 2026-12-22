# @sprigr/apps-test-clock

A fake clock for vitest that a slow machine cannot upset. Use it in any test where your code runs under a deadline, a timeout or a backoff.

Stepping fake time in a loop goes wrong when real work, such as decrypting a stored token, runs inside a fake deadline: the slower the runner, the more fake time passes, until the deadline fires on a healthy call. This clock stands still while real work runs.

```ts
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeTimeoutSignals, onHeldClock } from '@sprigr/apps-test-clock';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  fakeTimeoutSignals(); // only if your code uses AbortSignal.timeout
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('a post that never answers is reported as unknown at its deadline', async () => {
  let posts = 0;
  globalThis.fetch = () => { posts++; return new Promise(() => {}); };
  const startedAt = Date.now();
  const res = await onHeldClock(() => sendMessage(env, args), { inFlight: () => posts > 0 });
  expect(res.error).toBe('write_outcome_unknown');
  expect(Date.now() - startedAt).toBe(15_000); // exact, on any runner
});
```

## `onHeldClock(run, { inFlight, maxMs?, idleRealMs? })`

Runs `run` and returns what it returns, or rejects as it rejects. Install fake timers first.

- The clock, and `Date` if you fake it, holds still until `inFlight()` is true. Have your fetch stub report it, and let it stay true (`() => posts > 0`).
- After that the clock moves only to the next timer's due time, and only once the real event loop is quiet and every `crypto.subtle` call has finished.
- `maxMs` (default 60,000) is the most fake time the call may take. Set it above the deadline you expect.
- `idleRealMs` (default 4,000) is how long it waits in real time for something to happen. Keep it under your test timeout (vitest's default is 5,000), or the test times out without saying why.

It throws, naming the reason, when the call never goes out, when it hangs with no timer to end it, or when it passes `maxMs`.

**What it cannot see:** real work other than `crypto.subtle`, such as a real `setTimeout` inside a stub, or crypto functions your code saved in a variable before the run. The clock may move during those.

## `fakeTimeoutSignals()`

Puts `AbortSignal.timeout` on the fake `setTimeout`, with the same `TimeoutError`. The native one runs on the real clock, so fake time never reaches it. It is a `vi.spyOn`: `vi.restoreAllMocks()` undoes it.

Add it to `devDependencies` at an exact version. It needs vitest 2 or later.
