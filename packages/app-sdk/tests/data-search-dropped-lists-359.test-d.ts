/**
 * #359: the platform's data.search answer names the filter and facet
 * attributes the engine ignored (`dropped_filters`, `dropped_facets`). A typed
 * app must read them without a cast. Run by `vitest run` (typecheck enabled in
 * vitest.config.ts).
 */
import { describe, expectTypeOf, it } from 'vitest';
import type { SprigrDataSearchResult } from '../src/index';

describe('SprigrDataSearchResult dropped lists (#359)', () => {
  it('declares dropped_filters and dropped_facets as optional string arrays', () => {
    expectTypeOf<SprigrDataSearchResult['dropped_filters']>().toEqualTypeOf<string[] | undefined>();
    expectTypeOf<SprigrDataSearchResult['dropped_facets']>().toEqualTypeOf<string[] | undefined>();
  });

  it('an app reads them off a search answer with no cast', () => {
    const ignoredPartOfRequest = (res: SprigrDataSearchResult): boolean =>
      (res.dropped_filters?.length ?? 0) > 0 || (res.dropped_facets?.length ?? 0) > 0;
    expectTypeOf(ignoredPartOfRequest).returns.toEqualTypeOf<boolean>();
  });
});
