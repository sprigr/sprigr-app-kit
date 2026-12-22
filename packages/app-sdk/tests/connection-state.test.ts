import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { reportConnectionState } from '../src/index';

const BRIDGE = { SPRIGR_PLATFORM_BASE: 'https://staging-webhooks.sprigr.com', SPRIGR_INSTALL_TOKEN: 'inst_1.sig' };

describe('reportConnectionState', () => {
  let warn: MockInstance;
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const posted = () => {
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    return { path: new URL(url).pathname, body: JSON.parse(String(init.body)) };
  };

  it('uses the host object when it is there, and does not post as well', async () => {
    const reportState = vi.fn(async () => ({ ok: true }));
    await reportConnectionState({ ...BRIDGE, SPRIGR: { connect: { reportState } } }, { platformUserId: 'p1' }, { connected: true, label: 'a@b.co' });
    expect(reportState).toHaveBeenCalledWith('u:p1', { connected: true, label: 'a@b.co' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps `this` on the host object', async () => {
    const connect = { seen: '', async reportState(key: string) { this.seen = key; } };
    await reportConnectionState({ SPRIGR: { connect } }, 'a:agt_1', { connected: false });
    expect(connect.seen).toBe('a:agt_1');
  });

  it('posts with the install token when the host object is absent', async () => {
    await reportConnectionState(BRIDGE, 'a:agt_1', { connected: false });
    expect(posted()).toEqual({ path: '/internal/wfp/connect/state', body: { actor_key: 'a:agt_1', connected: false } });
  });

  it('cuts a label to the 320 characters the platform takes, and sends null through', async () => {
    await reportConnectionState(BRIDGE, 'u:p1', { connected: true, label: 'x'.repeat(400) });
    expect(posted().body.label).toHaveLength(320);
    fetchMock.mockClear();
    await reportConnectionState(BRIDGE, 'u:p1', { connected: true, label: null });
    expect(posted().body.label).toBeNull();
  });

  it('warns and resolves when there is no way to report, or no actor', async () => {
    await expect(reportConnectionState({}, 'u:p1', { connected: true })).resolves.toBeUndefined();
    await expect(reportConnectionState(BRIDGE, {}, { connected: true })).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('a failed report never throws and does not log the actor', async () => {
    const reportState = vi.fn(async () => {
      throw new Error('platform down');
    });
    await reportConnectionState({ SPRIGR: { connect: { reportState } } }, 'u:p1', { connected: true });
    fetchMock.mockResolvedValue(new Response('no', { status: 500 }));
    await reportConnectionState(BRIDGE, 'u:p1', { connected: true });
    const logged = warn.mock.calls.flat().join('\n');
    expect(warn).toHaveBeenCalledTimes(2);
    expect(logged).toContain('[connect-state]');
    expect(logged).toContain('platform down');
    expect(logged).not.toContain('u:p1');
  });

  it('gives up on a hanging post after timeoutMs', async () => {
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted')))),
    );
    await reportConnectionState(BRIDGE, 'u:p1', { connected: true }, { timeoutMs: 20 });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
