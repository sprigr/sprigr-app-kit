import { describe, it, expect } from 'vitest';
import { compileRollupView, compileView, inlineParams, type CompiledView, type ViewState } from '../src';
import type { ReportingModel } from '../src';
import { fixtureModel } from './fixture';

const TODAY = '2026-11-21';
/** The fixture with a stream of daily stock beside its sales and orders. */
function model(): ReportingModel {
  const m = fixtureModel();
  return {
    ...m,
    streams: [...m.streams, { key: 'stock', label: 'Stock', table: 'stock_days', date: 'stock_date', dimension_keys: { product: 'product_code' } }],
    measures: [...m.measures, { key: 'on_hand', label: 'On hand', agg: 'sum', column: 'units', stream: 'stock', snapshot: true }],
  };
}
const base: ViewState = {
  mode: 'total', stream: 'sales', measures: ['sales'], period: { preset: 'current_month' }, group_by: 'product',
  options: { activity: 'snapshot', total_row: true },
};

function compiled(change: Record<string, unknown> = {}): CompiledView {
  const out = compileView(model(), { ...base, ...change } as ViewState, { today: TODAY });
  if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
  return { ...out, sql: inlineParams(out.sql, out.params) };
}

function refusal(change: Record<string, unknown>): string {
  const out = compileView(model(), { ...base, ...change } as ViewState, { today: TODAY });
  return out.ok ? 'did not refuse' : out.reason;
}

const plain = (change: Record<string, unknown>) => compiled({ ...change, options: { total_row: true } });
const NOV = (date: string) => `WHERE "${date}" >= DATE '2026-11-01' AND "${date}" < DATE '2026-12-01') AS f`;

describe('compileView, members holding a figure on a snapshot stream', () => {
  it('groups the snapshot stream beside the view\'s own, for its members only', () => {
    const out = compiled();
    expect(out.streams).toEqual(['sales', 'stock']);
    expect(out.sql).toContain(`), s2 AS (\nSELECT f."product_code" AS "code", CAST(GROUPING(f."product_code") AS INTEGER) AS "__total"\nFROM (SELECT *, `);
    // Read on the latest day of the dates, as a snapshot measure is: stock gone before then lists no one.
    expect(out.sql).toContain(`= (SELECT MAX("stock_date") FROM "stock_days" ${NOV('stock_date').replace(') AS f', '')})) AS "__lastw" FROM "stock_days" ${NOV('stock_date')}`);
    // No product table is read, so a code with rows that is missing there is listed too.
    expect(out.tables).toEqual(['sales_lines', 'stock_days']);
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
    expect(compiled({ group_by: 'branch', options: { activity: 'snapshot', blank_missing_dimensions: true } }).streams).toEqual(['sales']);
  });

  it('reads only the own dates of a variance, and works by period, nested and with a second stream shown', () => {
    const { sql } = compiled({ mode: 'variance', compare: 'previous_year' });
    expect(sql).toContain(`FROM "stock_days" ${NOV('stock_date')}`);
    expect(sql).toContain("DATE '2025-11-01'");
    expect(compiled({ mode: 'period', period: { preset: 'rolling_12' } }).streams).toEqual(['sales', 'stock']);
    expect(compiled({ levels: ['department'] }).sql).toContain('s2 AS (');
    expect(compiled({ measures: ['sales', 'on_hand'] }).sql).toBe(plain({ measures: ['sales', 'on_hand'] }).sql);
  });

  it('refuses what it cannot be combined with', () => {
    expect(refusal({ options: { activity: 'snapshot', hide_zero_rows: true } })).toBe('option_unsupported');
    expect(refusal({ options: { activity: 'snapshot', others_row: true } })).toBe('option_unsupported');
    expect(refusal({ mode: 'matrix', across: { dimension: 'branch' } })).toBe('option_unsupported');
    // A dimension the view's own stream lacks still refuses.
    expect(refusal({ group_by: 'customer' })).toBe('dimension_not_on_stream');
  });

  it('is never answered from a rollup, as a month can net to zero where its rows do not', () => {
    const out = compileRollupView(model(), base, { today: TODAY });
    expect(out.ok ? 'answered' : out.reason).toBe('no_rollup');
  });

  it('counts a row only when one of its stream\'s summed columns is not zero, or any row where it has none', () => {
    expect(compiled().sql).toContain('WHERE f."__lastw" AND (f."units" <> 0)\nGROUP BY GROUPING SETS ((f."product_code"), ())\n), g AS (');
    // The view's own stream lists every member with a row, as before.
    expect(compiled().sql.split('<> 0')).toHaveLength(2);
    const m = model();
    const averaged = { ...m, measures: m.measures.map((x) => (x.key === 'on_hand' ? { ...x, agg: 'avg' as const } : x)) } as ReportingModel;
    const out = compileView(averaged, base, { today: TODAY });
    expect(out.ok && out.streams).toEqual(['sales', 'stock']);
    expect(out.ok && out.sql).not.toContain('<> 0');
  });

  it('lists no one for a stream of events, such as orders with no sales', () => {
    const out = compileView(fixtureModel(), base, { today: TODAY });
    expect(out.ok && out.streams).toEqual(['sales']);
    // Orders shown beside sales list their own members, as before, and stock still adds its own.
    expect(compiled({ measures: ['sales', 'ordered'] }).streams).toEqual(['sales', 'orders', 'stock']);
  });
});
