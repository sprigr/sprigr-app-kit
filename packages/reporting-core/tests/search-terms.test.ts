import { describe, it, expect } from 'vitest';
import { compileView, inlineParams, type CompileContext, type ViewState } from '../src';
import { fixtureModel } from './fixture';

// #384: a long text search, the same terms looked for in a product's code or its name, grew the
// statement by a whole match per term, and again for every stream stage, until it passed the route's limit.
const TODAY = '2026-11-21';
const asCtx = (c: Record<string, unknown> = {}) => ({ today: TODAY, ...c }) as CompileContext;
const unlimited = asCtx({ maxSqlChars: Infinity });

const terms = (count: number): string[] => Array.from({ length: count }, (_, i) => `K${String(i).padStart(4, '0')}-BOLT`);

/** One brand, and products whose code or name holds any of `count` terms. */
function searchFilter(count: number) {
  const values = terms(count);
  return {
    op: 'and',
    rules: [
      { dimension: 'product', property: 'brand', cmp: 'in', values: ['BR1'] },
      {
        op: 'or',
        rules: [
          { dimension: 'product', cmp: 'contains', values },
          { dimension: 'product', property: 'name', cmp: 'contains', values },
        ],
      },
    ],
  };
}

/** A total view of one stream, one measure, over rolling 12 months. */
const totalView = (count: number) => ({
  mode: 'total', stream: 'sales', measures: ['sales'], period: { preset: 'rolling_12' }, group_by: 'branch', filters: searchFilter(count),
}) as unknown as ViewState;

/** A custom view over two streams, one of them with a snapshot measure read twice. */
const twoStreamView = (count: number) => ({
  mode: 'custom', stream: 'sales', measures: [], period: { preset: 'rolling_12' }, group_by: 'product',
  custom_columns: [
    { key: 'inv', point: { measure: 'sales' } },
    { key: 'ord', point: { measure: 'ordered' } },
    { key: 'soh', point: { measure: 'soh' } },
    { key: 'soh_lm', point: { measure: 'soh', period: { preset: 'previous_month' } } },
  ],
  filters: searchFilter(count),
}) as unknown as ViewState;

describe('#384: a long text search does not grow the statement term by term', () => {
  it('compiles 449 terms on code and on name within the route limit', () => {
    const out = compileView(fixtureModel(), totalView(449), asCtx());
    expect(out.ok ? '' : `${out.reason}: ${out.detail}`).toBe('');
    if (!out.ok) return;
    expect(out.sql.length).toBeLessThan(24_000);
    expect(out.params.reduce((sum, value) => sum + value.length, 0)).toBeLessThan(24_000);
  });

  it('adds far less than a match to the statement for each further term', () => {
    const small = compileView(fixtureModel(), totalView(45), unlimited);
    const large = compileView(fixtureModel(), totalView(449), unlimited);
    if (!small.ok || !large.ok) throw new Error('both views compile with no limit');
    // Two fields, 404 more terms each. A written-out ILIKE match is about 50 characters.
    const perTerm = (large.sql.length - small.sql.length) / (2 * (449 - 45));
    expect(perTerm).toBeLessThan(10);
  });

  it('binds the same escaped patterns in the same order, code OR name, AND the brand', () => {
    // Matching a list matches the rows the OR of its matches does, so the patterns are what must not change.
    const view = totalView(0) as unknown as Record<string, unknown>;
    const values = ['50%', 'a_b', 'c\\d', 'plain'];
    const filters = {
      op: 'and',
      rules: [
        { dimension: 'product', property: 'brand', cmp: 'in', values: ['BR1'] },
        { op: 'or', rules: [{ dimension: 'product', cmp: 'contains', values }, { dimension: 'product', property: 'name', cmp: 'contains', values }] },
      ],
    };
    const out = compileView(fixtureModel(), { ...view, filters } as unknown as ViewState, asCtx());
    if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
    // %, _ and \ escaped with a backslash, as likePattern writes them, each pattern a value of its own.
    const patterns = ['%50\\%%', '%a\\_b%', '%c\\\\d%', '%plain%'];
    expect(out.params[0]).toBe('BR1');
    const rest = out.params.slice(1);
    // Bound once for both fields, or once for each field, in the order given.
    expect([1, 2]).toContain(rest.length / patterns.length);
    for (let at = 0; at < rest.length; at += patterns.length) expect(rest.slice(at, at + patterns.length)).toEqual(patterns);
    expect(out.sql).toMatch(/"d_product"\."brand" AS VARCHAR\) IN \(\?\) AND [^\n]*f\."product_code"[^\n]* OR [^\n]*"d_product"\."name"/);
  });

  it('looks for each term once in a view of two streams, not once in each stream stage', () => {
    const out = compileView(fixtureModel(), twoStreamView(77), unlimited);
    if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
    expect(out.streams).toEqual(['sales', 'orders']);
    const written = inlineParams(out.sql, out.params);
    // At most once for the code and once for the name.
    expect(written.split('K0007-BOLT').length - 1).toBeLessThanOrEqual(2);
  });
});
