/**
 * sprigr/sprigr-team#18073: an app's list result says when it is not the
 * whole set. `withPage` adds the reserved `_page` key in the exact shape the
 * platform's parseListPage accepts; the platform drops a `_page` it cannot
 * parse without a word, so the helper either emits one that parses or throws.
 */

import { describe, expect, it } from 'vitest';
import { ListPageError, listPage, withPage } from '../src/list-page';

describe('listPage', () => {
  it('a complete page is complete, with no next', () => {
    expect(listPage({ returned: 12, has_more: false, unit: 'jobs' })).toEqual({
      complete: true,
      returned: 12,
      unit: 'jobs',
    });
  });

  it('a page with more and a cursor says so and carries the cursor', () => {
    expect(listPage({ returned: 50, has_more: true, total: 331, next: { cursor: 'abc' } })).toEqual({
      complete: false,
      returned: 50,
      total: 331,
      next: { cursor: 'abc' },
    });
  });

  it('drops a total below returned and keeps the rest', () => {
    expect(listPage({ returned: 20, has_more: true, total: 5, next: { page: 2 } })).toEqual({
      complete: false,
      returned: 20,
      next: { page: 2 },
    });
  });

  it('drops an empty cursor and a fractional or negative offset, and omits an emptied next', () => {
    expect(listPage({ returned: 3, has_more: true, next: { cursor: '', offset: 2.5 } })).toEqual({
      complete: false,
      returned: 3,
    });
    expect(listPage({ returned: 3, has_more: true, next: { cursor: '', offset: -1, page: 4 } })).toEqual({
      complete: false,
      returned: 3,
      next: { page: 4 },
    });
  });

  it('trims unit and caps it at 40 characters; a blank unit is left out', () => {
    expect(listPage({ returned: 1, has_more: false, unit: `  ${'x'.repeat(50)}  ` })).toEqual({
      complete: true,
      returned: 1,
      unit: 'x'.repeat(40),
    });
    expect(listPage({ returned: 1, has_more: false, unit: '   ' })).toEqual({ complete: true, returned: 1 });
  });

  it('throws ListPageError on a returned count it cannot normalise, never a quietly wrong _page', () => {
    for (const returned of [2.5, -1, Number.NaN]) {
      expect(() => listPage({ returned, has_more: false })).toThrow(ListPageError);
    }
    const loose = { returned: 1, has_more: 'yes' } as unknown as Parameters<typeof listPage>[0];
    expect(() => listPage(loose)).toThrow(ListPageError);
  });
});

describe('withPage', () => {
  it('keeps an object result\'s own keys and adds _page', () => {
    const result = { count: 2, has_more: true, jobs: [{ uuid: 'a' }, { uuid: 'b' }] };
    expect(withPage(result, { returned: 2, has_more: true, unit: 'jobs' })).toEqual({
      count: 2,
      has_more: true,
      jobs: [{ uuid: 'a' }, { uuid: 'b' }],
      _page: { complete: false, returned: 2, unit: 'jobs' },
    });
  });

  it('wraps a bare array as { items, _page }, since the platform reads _page only off an object', () => {
    expect(withPage(['a', 'b'], { returned: 2, has_more: false })).toEqual({
      items: ['a', 'b'],
      _page: { complete: true, returned: 2 },
    });
  });

  it('replaces an existing _page instead of merging into it', () => {
    const result = { rows: [1], _page: { complete: true, returned: 99, total: 99, unit: 'stale' } };
    expect(withPage(result, { returned: 1, has_more: true, next: { offset: 1 } })).toEqual({
      rows: [1],
      _page: { complete: false, returned: 1, next: { offset: 1 } },
    });
  });
});
