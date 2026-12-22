/** A filter whose rules apply in the order listed. The statements were also run on DuckDB (see the PR). */
import { describe, it, expect } from 'vitest';
import { compileRollupView, compileView, inlineParams, type ViewState } from '../src';
import { fixtureModel } from './fixture';

const branch = { dimension: 'branch', cmp: 'in', values: ['B1'] };
const sold = (more: object = {}) => ({ dimension: 'product', measure: 'sales', cmp: '>', value: 15, ...more });
const view = (rules: unknown[], more: object = {}, view: object = {}): ViewState => ({
  mode: 'total', stream: 'sales', measures: ['sales'], period: { custom: { from: '2026-10-01', to: '2026-10-31' } }, group_by: 'product',
  filters: { op: 'and', rules, ...more }, ...view,
}) as unknown as ViewState;
const sql = (v: ViewState): string => {
  const out = compileView(fixtureModel(), v, { today: '2026-11-21' });
  if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
  return inlineParams(out.sql, out.params);
};
/** The statement a member rule finds its members with. */
const inner = (text: string, nth = 0): string => text.split(' IN (SELECT ')[1 + nth]!;
const ORDER = { in_order: true };
const KEPT = `WHERE (CAST(f."branch_code" AS VARCHAR) IN ('B1')) GROUP BY f."product_code"`;

describe('a filter in order', () => {
  it('works a figure out over the rows the rules above it leave', () => {
    expect(inner(sql(view([branch, sold()], ORDER)))).toContain(KEPT);
  });

  it('works it out over every row without the setting, or with the rule first', () => {
    expect(sql(view([branch, sold()]))).not.toContain(KEPT);
    expect(sql(view([sold(), branch], ORDER))).toBe(sql(view([sold(), branch])));
  });

  it('is the same as without it where no rule reads a figure', () => {
    expect(sql(view([branch, { dimension: 'product', cmp: 'in', values: ['P1'] }], ORDER))).toBe(sql(view([branch, { dimension: 'product', cmp: 'in', values: ['P1'] }])));
  });

  it('reads a figure rule above another first, itself within the rules above it', () => {
    const text = sql(view([branch, sold(), sold({ cmp: '<', value: 100, measure: 'cost' })], ORDER));
    expect(text.split(`CAST(f."branch_code" AS VARCHAR) IN ('B1')`)).toHaveLength(5);
  });

  it('carries the rules above into a group of either', () => {
    expect(sql(view([branch, { op: 'or', rules: [sold(), sold({ value: 1, measure: 'cost' })] }], ORDER)).split(KEPT)).toHaveLength(3);
  });

  it('keeps the rule\'s own where beside them', () => {
    expect(sql(view([branch, sold({ where: { dimension: 'product', cmp: 'in', values: ['P1'] } })], ORDER)))
      .toContain(`WHERE CAST(f."product_code" AS VARCHAR) IN ('P1') AND (CAST(f."branch_code" AS VARCHAR) IN ('B1')) GROUP BY`);
  });

  it.each([
    ['one figure against another', { dimension: 'product', measure: 'sales', cmp: '>', against: 'cost' }, 3],
    ['an expression', { dimension: 'product', expression: 'a - b', points: { a: { measure: 'sales' }, b: { measure: 'cost' } }, cmp: '>', value: 1 }, 3],
  ])('applies to both sides of %s', (_name, rule, parts) => {
    expect(sql(view([branch, rule], ORDER)).split(KEPT)).toHaveLength(parts);
  });

  it('passes over a filter on a measure, which tests grouped rows', () => {
    expect(sql(view([{ measure: 'sales', cmp: '>', value: 1 }, sold()], ORDER))).toBe(sql(view([{ measure: 'sales', cmp: '>', value: 1 }, sold()])));
  });

  it('refuses where the figure\'s own stream has no such dimension to go by', () => {
    const out = compileView(fixtureModel(), view([branch, sold({ measure: 'ordered' })], ORDER), { today: '2026-11-21' });
    expect(out).toMatchObject({ ok: false, reason: 'dimension_not_on_stream' });
  });

  it('is answered from a rollup only when it holds the rules above too', () => {
    const out = compileRollupView(fixtureModel(), view([branch, sold()], ORDER), { today: '2026-11-21' });
    expect(out).toMatchObject({ ok: true, rollups: [{ rollup: 'by_product_branch' }] });
  });
});
