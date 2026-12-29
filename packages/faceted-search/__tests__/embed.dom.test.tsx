/**
 * DOM smoke test for the embed mount() API.
 *
 * Runs under jsdom. It mounts FacetBrowse via the mount() entry with a mocked
 * fetch (searchKey source) and asserts the UI renders real content: the title,
 * facet counts from the response, and a result card. This exercises the same
 * component tree the built bundle ships, using the real React renderer (the
 * bundle swaps in preact/compat, verified separately by the build smoke check).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, unmount } from '../embed/mount';
import type { FacetBrowseConfig, SearchParams } from '../src/types';

const RESPONSE = {
  hits: [
    {
      objectID: 'p1',
      title: '6ft Fish',
      brand: 'Album',
      price: 899,
      images: [{ url: 'https://x/a.jpg' }],
      availability: 'in_stock',
      volume_litres: 32,
    },
  ],
  nb_hits: 1,
  page: 0,
  nb_pages: 1,
  facets: { brand: { Album: 1, Firewire: 4 } },
};

const CONFIG: FacetBrowseConfig = {
  title: 'Demo Surf',
  source: { kind: 'searchKey', indexName: 'idx', apiKey: 'sk_test' },
  facets: [{ attr: 'brand', label: 'Brand' }],
  card: {
    title: 'title',
    subtitle: 'brand',
    primary: { attr: 'price', format: 'money', locale: 'en-AU' },
    badges: [{ attr: 'availability', map: { in_stock: { label: 'In stock', tone: 'ok' } } }],
    meta: [{ attr: 'volume_litres', suffix: 'L' }],
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Poll until the container's textContent includes the marker, or time out.
 *
 * The component debounces the query (160ms) and then awaits an async fetch
 * before committing results, so a fixed sleep races the render under parallel
 * test load (the aggregate "Run all tests" CI job runs every suite at once and
 * a starved worker can blow past any fixed budget). Polling with a generous
 * deadline makes the wait deterministic: fast when idle, tolerant under load.
 * Real timers only: fake timers would freeze both the debounce and the mocked
 * fetch's microtask scheduling, so this file never installs them.
 */
async function waitForText(el: HTMLElement, marker: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if ((el.textContent ?? '').includes(marker)) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `waitForText: "${marker}" did not appear within ${timeoutMs}ms. ` +
          `textContent (first 300 chars): ${(el.textContent ?? '').slice(0, 300)}`,
      );
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('embed mount()', () => {
  it('renders the UI, facet counts, and a result card', { timeout: 15000 }, async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => RESPONSE,
        text: async () => JSON.stringify(RESPONSE),
      })),
    );

    const host = document.createElement('div');
    document.body.appendChild(host);

    mount(host, CONFIG);
    // Wait for the async source fetch + render commit before asserting.
    await waitForText(host, '6ft Fish');

    const html = host.innerHTML;
    expect(html).toContain('Demo Surf'); // title
    expect(host.textContent).toContain('6ft Fish'); // result card title
    expect(host.textContent).toContain('$899'); // formatted money primary
    expect(host.textContent).toContain('In stock'); // badge
    // Facet count from the response's `facets` block.
    expect(host.querySelector('.fb-cnt')?.textContent).toBeTruthy();
    expect(host.querySelector('.fb-card')).not.toBeNull();

    unmount(host);
    expect(host.innerHTML).toBe('');
    host.remove();
  });

  it('mount() throws for a selector that matches nothing', () => {
    expect(() => mount('#does-not-exist', CONFIG)).toThrow(/no element matches/);
  });
});

/** Longer than the hook's 160ms query debounce, so a stray refetch would show. */
const settle = () => new Promise((r) => setTimeout(r, 400));

async function waitFor(check: () => boolean, what: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const PAGED = { ...RESPONSE, nb_hits: 3, nb_pages: 3 };

function nextButton(host: HTMLElement): HTMLButtonElement | undefined {
  return [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Next'));
}

describe('embed mount() rule contexts', () => {
  it('searches again from page 0 on new contexts, and not on an equal array', { timeout: 30000 }, async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(init!.body as string) as Record<string, unknown>);
        return { ok: true, status: 200, json: async () => PAGED, text: async () => '' };
      }),
    );
    const last = () => bodies[bodies.length - 1]!;
    const host = document.createElement('div');
    document.body.appendChild(host);

    mount(host, { ...CONFIG, ruleContexts: ['category:Wetsuits'] });
    await waitForText(host, '6ft Fish');
    nextButton(host)!.click();
    await waitFor(() => last().page === 1, 'the page 1 request');
    await settle();

    // Equal content in a new array and config object. The new title proves the
    // re-render happened, so an unchanged request count means no refetch.
    const before = bodies.length;
    mount(host, { ...CONFIG, title: 'Same contexts', ruleContexts: ['category:Wetsuits'] });
    await waitForText(host, 'Same contexts');
    await settle();
    expect(bodies).toHaveLength(before);

    mount(host, { ...CONFIG, ruleContexts: ['category:Boards'] });
    await waitFor(() => bodies.length > before && last().page === 0, 'the page 0 request');
    await settle();
    expect(last()).toMatchObject({ page: 0, rule_contexts: ['category:Boards'] });
    expect(last()).not.toHaveProperty('sort_by');

    unmount(host);
    host.remove();
  });

  // mount() is untyped, so a hand-written page can pass a value that is not a list.
  it.each<unknown>(['category:Wetsuits', 0, false, { a: 1 }])(
    'sends %j to the engine as it is',
    { timeout: 30000 },
    async (value) => {
      const fetchFn = vi.fn(async (_url: string, _init?: RequestInit) => ({
        ok: true,
        status: 200,
        json: async () => RESPONSE,
        text: async () => '',
      }));
      vi.stubGlobal('fetch', fetchFn);
      const host = document.createElement('div');
      document.body.appendChild(host);

      mount(host, { ...CONFIG, ruleContexts: value as string[] });
      await waitForText(host, '6ft Fish');
      const body = JSON.parse(fetchFn.mock.calls[0]![1]!.body as string) as Record<string, unknown>;
      expect(body.rule_contexts).toEqual(value);

      unmount(host);
      host.remove();
    },
  );

  it('leaves a custom source alone', { timeout: 30000 }, async () => {
    const search = vi.fn(async (_params: SearchParams) => ({
      hits: PAGED.hits,
      nb_hits: 3,
      page: 0,
      nb_pages: 3,
    }));
    const config: FacetBrowseConfig = { ...CONFIG, source: { kind: 'custom', search } };
    const host = document.createElement('div');
    document.body.appendChild(host);

    mount(host, { ...config, ruleContexts: ['category:Wetsuits'] });
    await waitForText(host, '6ft Fish');
    await settle();
    expect(search.mock.calls[0]![0]).not.toHaveProperty('ruleContexts');
    expect(search.mock.calls[0]![0].sort).toBe('relevance');

    const before = search.mock.calls.length;
    mount(host, { ...config, title: 'Other contexts', ruleContexts: ['category:Boards'] });
    await waitForText(host, 'Other contexts');
    await settle();
    expect(search).toHaveBeenCalledTimes(before);

    unmount(host);
    host.remove();
  });
});
