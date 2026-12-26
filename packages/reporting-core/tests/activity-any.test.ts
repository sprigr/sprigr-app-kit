import { describe, it, expect } from 'vitest';
import { compileRollupView, compileView, inlineParams, type CompiledView, type ViewState } from '../src';
import { fixtureModel } from './fixture';

const TODAY = '2026-11-21';
const base: ViewState = {
  mode: 'total', stream: 'sales', measures: ['sales'], period: { preset: 'current_month' }, group_by: 'product',
  options: { activity: 'any', total_row: true },
};

function compiled(change: Record<string, unknown> = {}): CompiledView {
  const out = compileView(fixtureModel(), { ...base, ...change } as ViewState, { today: TODAY });
  if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
  return { ...out, sql: inlineParams(out.sql, out.params) };
}

function refusal(change: Record<string, unknown>): string {
  const out = compileView(fixtureModel(), { ...base, ...change } as ViewState, { today: TODAY });
  return out.ok ? 'did not refuse' : out.reason;
}

const plain = (change: Record<string, unknown>) => compiled({ ...change, options: { total_row: true } });
const NOV = (date: string) => `WHERE "${date}" >= DATE '2026-11-01' AND "${date}" < DATE '2026-12-01') AS f`;

describe('compileView, members with rows on any stream', () => {
  it('groups the other stream beside the view\'s own, for its members only', () => {
    const out = compiled();
    expect(out.streams).toEqual(['sales', 'orders']);
    expect(out.sql).toContain(`), s2 AS (\nSELECT f."product_code" AS "code", CAST(GROUPING(f."product_code") AS INTEGER) AS "__total"\nFROM (SELECT * FROM "order_lines" ${NOV('order_date')}`);
    // No product table is read, so a code with rows that is missing there is listed too.
    expect(out.tables).toEqual(['sales_lines', 'order_lines']);
  });

  it('returns the columns the view has without it', () => {
    expect(compiled().columns).toEqual(plain({}).columns);
    const variance = { mode: 'variance', compare: 'previous_year', properties: ['name'] };
    expect(compiled(variance).columns).toEqual(plain(variance).columns);
  });

  it('narrows the other stream by the path and the filters', () => {
    const { sql } = compiled({
      path: [{ dimension: 'department', selected: ['D1'] }],
      filters: { op: 'and', rules: [{ dimension: 'product', cmp: 'not_in', values: ['P9'] }] },
    });
    const stage = sql.slice(sql.indexOf('s2 AS ('), sql.indexOf('g AS ('));
    expect(stage).toContain('CAST("d_product"."dept" AS VARCHAR) IN (\'D1\')');
    expect(stage).toContain('CAST(f."product_code" AS VARCHAR) NOT IN (\'P9\')');
  });

  it('leaves out a stream that lacks a dimension the view groups or filters by', () => {
    expect(compiled({ group_by: 'branch' }).streams).toEqual(['sales']);
    expect(compiled({ path: [{ dimension: 'branch', selected: ['B1'] }] }).streams).toEqual(['sales']);
    // Reading the lacking dimension as blank is for a stream whose figures are shown, not for one that lists members.
    expect(compiled({ group_by: 'branch', options: { activity: 'any', blank_missing_dimensions: true } }).streams).toEqual(['sales']);
  });

  it('reads both windows of a variance and works by period, nested and with a second stream shown', () => {
    const { sql } = compiled({ mode: 'variance', compare: 'previous_year' });
    expect(sql).toMatch(/FROM "order_lines" WHERE \("order_date" >= DATE '2026-11-01'.*OR \("order_date" >= DATE '2025-11-01'/);
    expect(compiled({ mode: 'period', period: { preset: 'rolling_12' } }).streams).toEqual(['sales', 'orders']);
    expect(compiled({ levels: ['department'] }).sql).toContain('s2 AS (');
    expect(compiled({ measures: ['sales', 'ordered'] }).sql).toBe(plain({ measures: ['sales', 'ordered'] }).sql);
  });

  it('refuses what it cannot be combined with', () => {
    expect(refusal({ options: { activity: 'any', hide_zero_rows: true } })).toBe('option_unsupported');
    expect(refusal({ options: { activity: 'any', others_row: true } })).toBe('option_unsupported');
    expect(refusal({ mode: 'matrix', across: { dimension: 'branch' } })).toBe('option_unsupported');
    // A dimension the view's own stream lacks still refuses.
    expect(refusal({ group_by: 'customer' })).toBe('dimension_not_on_stream');
  });

  it('is never answered from a rollup, as a month can net to zero where its rows do not', () => {
    const out = compileRollupView(fixtureModel(), base, { today: TODAY });
    expect(out.ok ? 'answered' : out.reason).toBe('no_rollup');
  });

  it('counts a row only when one of its stream\'s summed columns is not zero, or any row where it has none', () => {
    expect(compiled().sql).toContain('WHERE (f."amount" <> 0)\nGROUP BY GROUPING SETS ((f."product_code"), ())\n), g AS (');
    // The view's own stream lists every member with a row, as before.
    expect(compiled().sql.split('<> 0')).toHaveLength(2);
    const model = fixtureModel();
    const counted = { ...model, measures: model.measures.filter((m) => m.key !== 'ordered' && m.key !== 'fill') };
    const out = compileView(counted, base, { today: TODAY });
    expect(out.ok && out.streams).toEqual(['sales', 'orders']);
    expect(out.ok && out.sql).not.toContain('<> 0');
  });
});
