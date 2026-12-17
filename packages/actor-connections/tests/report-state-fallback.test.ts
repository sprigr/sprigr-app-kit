import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportConnectionState, REPORT_LABEL_MAX } from '../src';

const BASE = 'https://staging-webhooks.sprigr.com';
const TOKEN = 'inst_test.sig';

function stubFetch(status = 200) {
  const calls: Array<{ url: string; auth: string | null; body: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(input), auth: headers.authorization ?? null, body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify(status < 300 ? { ok: true, changed: true } : { error: 'boom' }), { status });
  }));
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('reportConnectionState without a host reportState', () => {
  it('posts the state to the platform with the install token', async () => {
    const calls = stubFetch();
    const env = { SPRIGR_INSTALL_TOKEN: TOKEN, SPRIGR_PLATFORM_BASE: `${BASE}/`, SPRIGR: { connect: {} } };
    expect(await reportConnectionState(env, 'u:usr_alice', { connected: true, label: 'Alice' })).toBe(true);
    expect(calls).toEqual([{ url: `${BASE}/internal/wfp/connect/state`, auth: `Bearer ${TOKEN}`, body: { actor_key: 'u:usr_alice', connected: true, label: 'Alice' } }]);
  });

  it('posts a disconnect with no label, and cuts a long label to the platform limit', async () => {
    const calls = stubFetch();
    const env = { SPRIGR_INSTALL_TOKEN: TOKEN, SPRIGR_PLATFORM_BASE: BASE };
    expect(await reportConnectionState(env, 'a:agt_ops', { connected: false })).toBe(true);
    expect(await reportConnectionState(env, 'u:usr_alice', { connected: true, label: 'x'.repeat(400) })).toBe(true);
    expect(calls[0]!.body).toEqual({ actor_key: 'a:agt_ops', connected: false });
    expect((calls[1]!.body as { label: string }).label).toHaveLength(REPORT_LABEL_MAX);
  });

  it('a refused post returns false and never throws', async () => {
    stubFetch(500);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const env = { SPRIGR_INSTALL_TOKEN: TOKEN, SPRIGR_PLATFORM_BASE: BASE };
    expect(await reportConnectionState(env, 'u:usr_alice', { connected: true, label: 'Alice' }, '[acme]')).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[acme] connection state report for u:usr_alice failed'));
  });

  it('with no install token there is nothing to send', async () => {
    const calls = stubFetch();
    expect(await reportConnectionState({ SPRIGR_PLATFORM_BASE: BASE }, 'u:usr_alice', { connected: true })).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('the host reportState is used when present, with no post', async () => {
    const calls = stubFetch();
    const reportState = vi.fn(async () => ({ ok: true }));
    const env = { SPRIGR_INSTALL_TOKEN: TOKEN, SPRIGR_PLATFORM_BASE: BASE, SPRIGR: { connect: { reportState } } };
    expect(await reportConnectionState(env, 'u:usr_alice', { connected: true, label: 'Alice' })).toBe(true);
    expect(reportState).toHaveBeenCalledWith('u:usr_alice', { connected: true, label: 'Alice' });
    expect(calls).toHaveLength(0);
  });
});
