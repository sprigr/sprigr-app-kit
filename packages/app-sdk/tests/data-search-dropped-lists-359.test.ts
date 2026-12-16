/**
 * #359: data.search over the install-token bridge hands the platform's
 * `dropped_filters` / `dropped_facets` to the app unchanged, and adds neither
 * when the platform sent none.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeDataClient } from '../src/data-purge';

const BRIDGE_ENV = { SPRIGR_PLATFORM_BASE: 'https://staging-webhooks.sprigr.com/', SPRIGR_INSTALL_TOKEN: 'inst_1.sig' };

function stubSearch(answer: Record<string, unknown>) {
  vi.stubGlobal('fetch', async () => Response.json({ ok: true, hits: [], nbHits: 0, page: 0, index: 'cards', ...answer }));
}

afterEach(() => vi.unstubAllGlobals());

describe('data.search dropped lists (#359)', () => {
  it('passes the platform lists through', async () => {
    stubSearch({ dropped_filters: ['brand', 'size'], dropped_facets: ['colour'] });
    const res = await makeDataClient(BRIDGE_ENV)!.search({ query: 'q', filters: 'brand:x', index: 'cards' });
    expect(res.dropped_filters).toEqual(['brand', 'size']);
    expect(res.dropped_facets).toEqual(['colour']);
  });

  it('adds neither list when the platform dropped nothing', async () => {
    stubSearch({});
    const res = await makeDataClient(BRIDGE_ENV)!.search({ query: 'q', index: 'cards' });
    expect('dropped_filters' in res).toBe(false);
    expect('dropped_facets' in res).toBe(false);
  });
});
