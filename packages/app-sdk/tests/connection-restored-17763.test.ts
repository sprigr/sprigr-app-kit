/**
 * sprigr/sprigr-team#17763: once an app's OAuth callback stores a new grant for
 * an actor it reported lost (decision 0388), it tells the platform the
 * connection works again, so the trigger hold on that actor lifts at once
 * (decision 0404) instead of at the next 6-hourly probe.
 *
 * `reportConnectionRestored(env, actorKey)` prefers the injected
 * `env.SPRIGR.connect.restored`, falls back to the install-token POST to
 * `/internal/wfp/connection-restored`, and never throws: a failed report must
 * not fail the reconnect.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reportConnectionRestored } from '../src/connection-lost';
import * as sdk from '../src/index';

const BRIDGE = { SPRIGR_PLATFORM_BASE: 'https://webhooks.test/', SPRIGR_INSTALL_TOKEN: 'v2.tok' };
let calls: Array<{ url: string; auth: string | null; body: unknown }>;
let status: number;

beforeEach(() => {
  calls = [];
  status = 200;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const headers = new Headers(init?.headers);
    calls.push({ url: String(input), auth: headers.get('authorization'), body: JSON.parse(String(init?.body)) });
    const reply = status === 200 ? { ok: true, cleared: true } : { error: 'actor_not_in_company' };
    return new Response(JSON.stringify(reply), { status });
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('reportConnectionRestored: the injected binding', () => {
  it('R1 calls env.SPRIGR.connect.restored once with the actor key and sends no HTTP', async () => {
    const restored = vi.fn(async () => ({ ok: true as const, cleared: true }));
    const env = { ...BRIDGE, SPRIGR: { connect: { restored } } };
    await expect(reportConnectionRestored(env, 'u:pu_alice')).resolves.toBe(true);
    expect(restored.mock.calls).toEqual([['u:pu_alice']]);
    expect(calls).toEqual([]);
  });

  it('R2 resolves false when the binding throws, and does not retry over HTTP', async () => {
    const restored = vi.fn(async () => {
      throw new Error('env.SPRIGR.connect.restored failed: 404 actor_not_in_company');
    });
    const env = { ...BRIDGE, SPRIGR: { connect: { restored } } };
    await expect(reportConnectionRestored(env, 'a:agt_1')).resolves.toBe(false);
    expect(restored).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
  });
});

describe('reportConnectionRestored: the install-token fallback', () => {
  it('R3 POSTs the actor key to /internal/wfp/connection-restored when SPRIGR is not bound', async () => {
    await expect(reportConnectionRestored(BRIDGE, 'u:pu_alice')).resolves.toBe(true);
    expect(calls).toEqual([
      { url: 'https://webhooks.test/internal/wfp/connection-restored', auth: 'Bearer v2.tok', body: { actor_key: 'u:pu_alice' } },
    ]);
  });

  it('R4 falls back to HTTP when SPRIGR is bound without connect.restored (an older runtime)', async () => {
    const env = { ...BRIDGE, SPRIGR: { connect: { lost: vi.fn() } } };
    await expect(reportConnectionRestored(env, 'a:agt_1')).resolves.toBe(true);
    expect(calls.map((c) => c.body)).toEqual([{ actor_key: 'a:agt_1' }]);
  });

  it('R5 resolves false instead of throwing when the platform refuses', async () => {
    status = 404;
    await expect(reportConnectionRestored(BRIDGE, 'u:pu_gone')).resolves.toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('R6 resolves false and sends nothing when neither the binding nor the bridge is there', async () => {
    await expect(reportConnectionRestored({}, 'u:pu_alice')).resolves.toBe(false);
    expect(calls).toEqual([]);
  });
});

describe('package surface', () => {
  it('R7 exports reportConnectionRestored from the package index', () => {
    expect(typeof (sdk as Record<string, unknown>).reportConnectionRestored).toBe('function');
  });
});
