/**
 * A list result that is not the whole set says so (sprigr/sprigr-team#18073,
 * decision 0501). An agent reading one page of 200 rows cannot tell it from the
 * whole answer. The platform reads the reserved `_page` key off an app's result
 * and states a partial list in the text the model reads; this builds that key.
 *
 * The platform validates `_page` with parseListPage in sprigr-team
 * packages/shared/src/utils/list-page.ts and DROPS one it cannot parse, with no
 * error. So this emits only what that parser keeps. Its rules, copied here so a
 * drift between the two is visible in review:
 *   - `_page` must be an object, not an array.
 *   - `complete` is a boolean; `returned` is a whole number >= 0. Either one
 *     wrong drops the whole `_page`.
 *   - `total`, when present, is a whole number >= `returned`; otherwise the
 *     whole `_page` is dropped.
 *   - `next`, when present, is an object (else the whole `_page` is dropped).
 *     It keeps `cursor` only as a non-empty string, and `offset` and `page`
 *     only as whole numbers >= 0; `next` is left out when none survive.
 *   - `unit` is kept only as a string that is non-blank after trim, trimmed
 *     and cut to 40 characters.
 */

/** What an app knows about the list it is returning. */
export interface PageInfo {
  /** Items in this result. */
  returned: number;
  /** True when more items match than this result holds. */
  has_more: boolean;
  /** Items in the whole set, when the source knows it. */
  total?: number;
  /** How to ask for the next page: whichever the tool takes. */
  next?: { cursor?: string; offset?: number; page?: number };
  /** What the items are ("jobs", "products"), for the line the model reads. */
  unit?: string;
}

/** The `_page` value, in the shape the platform's parser accepts. */
export interface ListPageWire {
  complete: boolean;
  returned: number;
  total?: number;
  next?: { cursor?: string; offset?: number; page?: number };
  unit?: string;
}

/** A page description that cannot be turned into a `_page` the platform keeps. */
export class ListPageError extends Error {
  readonly name = 'ListPageError';
}

const UNIT_MAX_CHARS = 40;

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/**
 * The `_page` value for a list result. Throws ListPageError when `returned` is
 * not a whole number or `has_more` is not a boolean: those cannot be fixed
 * without guessing, and a wrong partial line misleads as much as a missing one.
 * Optional fields the platform would refuse are left out instead.
 */
export function listPage(info: PageInfo): ListPageWire {
  if (!isCount(info.returned)) {
    throw new ListPageError(`returned must be a whole number >= 0, got ${String(info.returned)}`);
  }
  if (typeof info.has_more !== 'boolean') {
    throw new ListPageError(`has_more must be a boolean, got ${typeof info.has_more}`);
  }
  const page: ListPageWire = { complete: !info.has_more, returned: info.returned };
  // A total below returned would drop the whole _page on the platform side.
  if (isCount(info.total) && info.total >= info.returned) page.total = info.total;
  if (info.next) {
    const next: NonNullable<ListPageWire['next']> = {};
    if (typeof info.next.cursor === 'string' && info.next.cursor !== '') next.cursor = info.next.cursor;
    if (isCount(info.next.offset)) next.offset = info.next.offset;
    if (isCount(info.next.page)) next.page = info.next.page;
    if (Object.keys(next).length > 0) page.next = next;
  }
  if (typeof info.unit === 'string' && info.unit.trim() !== '') {
    page.unit = info.unit.trim().slice(0, UNIT_MAX_CHARS);
  }
  return page;
}

/**
 * A list result with its `_page` added. An object keeps its own keys (an
 * existing `_page` is replaced); a bare array becomes `{ items, _page }`,
 * because the platform reads `_page` only off an object.
 */
export function withPage<T extends object>(
  result: T | readonly unknown[],
  info: PageInfo,
): (T | { items: readonly unknown[] }) & { _page: ListPageWire } {
  const _page = listPage(info);
  if (Array.isArray(result)) return { items: result, _page };
  return { ...(result as T), _page };
}
