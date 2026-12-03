// The gateway client and useTool every app dashboard copied by hand (#1413).
// These pin the request a dashboard sends and how it reads the reply, so the
// copies can move onto the kit without a behaviour change.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import * as kit from '../index';

// Read loosely: the exports land with the implementation.
const k = kit as unknown as Record<string, any>;

// A made-up id in the install-id shape, not a real install.
const ID = ['inst', 'abcdefghij0123456789'].join('_');
const PROD = 'https://api.team.sprigr.com';
const STAGING = 'https://staging-api-team.sprigr.com';
const ARROW = String.fromCharCode(0x2192);

function stubPage(hostname: string, hash: string) {
  vi.stubGlobal('window', { location: { hostname, hash } });
}

function stubFetch(status: number, body: unknown) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const fetchMock = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(text),
    text: async () => text,
  }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('readInstallIdFromHash', () => {
  it('reads the install id from the URL hash', () => {
    stubPage('team.sprigr.com', `#install_id=${ID}&tab=orders`);
    expect(k.readInstallIdFromHash()).toBe(ID);
  });

  it('decodes a percent-encoded id', () => {
    stubPage('team.sprigr.com', `#tab=x&install_id=${encodeURIComponent(ID)}`);
    expect(k.readInstallIdFromHash()).toBe(ID);
  });

  it('returns null when the hash has no id, or a malformed one', () => {
    stubPage('team.sprigr.com', '#tab=orders');
    expect(k.readInstallIdFromHash()).toBeNull();
    stubPage('team.sprigr.com', '#install_id=inst_short');
    expect(k.readInstallIdFromHash()).toBeNull();
    stubPage('team.sprigr.com', `#install_id=${ID.toUpperCase()}`);
    expect(k.readInstallIdFromHash()).toBeNull();
    stubPage('team.sprigr.com', '#install_id=%E0%A4%A');
    expect(k.readInstallIdFromHash()).toBeNull();
  });

  it('returns null with no window (server render)', () => {
    expect(k.readInstallIdFromHash()).toBeNull();
  });
});

describe('gatewayBase', () => {
  it('is the staging gateway on a staging host and prod otherwise', () => {
    stubPage('staging-team.sprigr.com', '');
    expect(k.gatewayBase()).toBe(STAGING);
    stubPage('team.sprigr.com', '');
    expect(k.gatewayBase()).toBe(PROD);
  });

  it('is prod with no window', () => {
    expect(k.gatewayBase()).toBe(PROD);
  });
});

describe('invokeTool', () => {
  it('POSTs {args} with credentials to the install tool route', async () => {
    stubPage('team.sprigr.com', `#install_id=${ID}`);
    const fetchMock = stubFetch(200, { result: { n: 1 } });

    await k.invokeTool('orders/list', { page: 2 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      `${PROD}/api/v1/data/marketplace/installations/${ID}/tools/orders%2Flist`,
    );
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('include');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(String(init.body))).toEqual({ args: { page: 2 } });
  });

  it('sends empty args when none are given', async () => {
    stubPage('team.sprigr.com', `#install_id=${ID}`);
    const fetchMock = stubFetch(200, { result: null });
    await k.invokeTool('ping');
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ args: {} });
  });

  it('uses the staging gateway on a staging host', async () => {
    stubPage('staging-team.sprigr.com', `#install_id=${ID}`);
    const fetchMock = stubFetch(200, { result: 1 });
    await k.invokeTool('ping');
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe(
      `${STAGING}/api/v1/data/marketplace/installations/${ID}/tools/ping`,
    );
  });

  it('takes an explicit gateway base', async () => {
    stubPage('team.sprigr.com', `#install_id=${ID}`);
    const fetchMock = stubFetch(200, { result: 1 });
    await k.invokeTool('ping', {}, { base: 'http://localhost:8788' });
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe(
      `http://localhost:8788/api/v1/data/marketplace/installations/${ID}/tools/ping`,
    );
  });

  it('unwraps result, and returns the whole reply when there is none', async () => {
    stubPage('team.sprigr.com', `#install_id=${ID}`);
    stubFetch(200, { result: { rows: [1, 2] }, meta: 'x' });
    await expect(k.invokeTool('a')).resolves.toEqual({ rows: [1, 2] });
    stubFetch(200, { rows: [3] });
    await expect(k.invokeTool('a')).resolves.toEqual({ rows: [3] });
  });

  it('throws the tool name, status and body on a non-2xx reply', async () => {
    stubPage('team.sprigr.com', `#install_id=${ID}`);
    stubFetch(403, 'not allowed');
    await expect(k.invokeTool('orders_list')).rejects.toThrow(
      `orders_list ${ARROW} 403: not allowed`,
    );
  });

  it('throws without fetching when the hash has no install id', async () => {
    stubPage('team.sprigr.com', '#tab=orders');
    const fetchMock = stubFetch(200, { result: 1 });
    await expect(k.invokeTool('ping')).rejects.toThrow(
      'no install_id in URL hash (open this dashboard from the Sprigr Apps page)',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('useTool', () => {
  function Probe({ tool }: { tool: string | null }) {
    const s = k.useTool(tool, { a: 1 });
    return (
      <pre>
        {JSON.stringify({
          data: s.data,
          loading: s.loading,
          error: s.error,
          reload: typeof s.reload,
        })}
      </pre>
    );
  }

  function render(tool: string | null) {
    const html = renderToStaticMarkup(<Probe tool={tool} />);
    return JSON.parse(html.replace(/^<pre>|<\/pre>$/g, '').replace(/&quot;/g, '"'));
  }

  it('starts loading with a tool name, without fetching during render', () => {
    const fetchMock = stubFetch(200, { result: 1 });
    expect(render('orders_list')).toEqual({
      data: null,
      loading: true,
      error: null,
      reload: 'function',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is idle with a null tool name', () => {
    expect(render(null)).toEqual({
      data: null,
      loading: false,
      error: null,
      reload: 'function',
    });
  });
});
