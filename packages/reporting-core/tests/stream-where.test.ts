import { describe, it, expect } from 'vitest';
import { compileRollupView, compileView, inlineParams, validateModel, type CompiledView, type ReportingModel, type ViewState } from '../src';
import { MODEL_JSON } from './fixture';

const TODAY = '2026-11-21';
const base: ViewState = { mode: 'total', stream: 'sales', measures: ['sales'], period: { preset: 'current_month' }, group_by: 'branch' };

const SALES_WHERE = { dimension: 'product', cmp: 'not_in', values: ['X1'] };
const ORDERS_WHERE = { op: 'or', rules: [{ dimension: 'department', cmp: 'in', values: ['D1'] }, { dimension: 'product', property: 'brand', cmp: 'contains', values: ['acme'] }] };

/** The fixture with a `where` on each stream given one, or a problem list when the model refuses. */
function withWhere(where: { sales?: unknown; orders?: unknown }, rollups?: unknown[]): ReturnType<typeof validateModel> {
  const model = structuredClone(MODEL_JSON);
  return validateModel({
    ...model,
    streams: model.streams.map((s) => {
      const extra = where[s.key as 'sales' | 'orders'];
      const own = s.key === 'sales' && rollups ? { ...s, rollups } : s;
      return extra === undefined ? own : { ...own, where: extra };
    }),
  });
}

function filteredModel(rollups?: unknown[]): ReportingModel {
  const checked = withWhere({ sales: SALES_WHERE, orders: ORDERS_WHERE }, rollups);
  if (!checked.ok) throw new Error(`model refused: ${JSON.stringify(checked.problems)}`);
  return checked.model;
}

function compiled(change: Record<string, unknown> = {}, ctx: { periodShape?: 'wide' | 'long' } = {}, model = filteredModel()): CompiledView {
  const out = compileView(model, { ...base, ...change } as ViewState, { today: TODAY, ...ctx });
  if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
  return { ...out, sql: inlineParams(out.sql, out.params) };
}

/** Every place the statement reads `table`: as the filtered source, or straight. */
function reads(sql: string, table: string): { filtered: number; straight: number } {
  const all = [...sql.matchAll(new RegExp(`FROM "${table}"`, 'g'))].length;
  const filtered = [...sql.matchAll(new RegExp(`SELECT "__w"\\.\\* FROM "${table}" AS "__w"`, 'g'))].length;
  return { filtered, straight: all - filtered };
}

const SALES_SOURCE = '(SELECT "__w".* FROM "sales_lines" AS "__w" WHERE ("__w"."product_code" IS NULL OR CAST("__w"."product_code" AS VARCHAR) NOT IN (\'X1\'))) AS "w__sales"';

describe('validateModel, a stream filter', () => {
  it('keeps a rule and a group in the model it returns', () => {
    const checked = withWhere({ sales: SALES_WHERE, orders: ORDERS_WHERE });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.model.streams.map((s) => s.where)).toEqual([SALES_WHERE, ORDERS_WHERE]);
  });

  it('leaves a stream with no filter as it was', () => {
    const checked = withWhere({});
    expect(checked.ok && checked.model.streams.every((s) => s.where === undefined)).toBe(true);
  });

  it.each([
    ['a dimension the stream has no key for, directly or through a parent', { dimension: 'customer', cmp: 'in', values: ['C1'] }, 'stream_filter_not_on_stream', 'streams[0].where'],
    ['an unknown dimension', { dimension: 'colour', cmp: 'in', values: ['red'] }, 'unknown_dimension', 'streams[0].where'],
    ['an unknown comparison', { dimension: 'product', cmp: 'like', values: ['X1'] }, 'stream_filter_invalid', 'streams[0].where'],
    ['no values', { dimension: 'product', cmp: 'in', values: [] }, 'stream_filter_invalid', 'streams[0].where'],
    ['an empty text to look for', { dimension: 'product', cmp: 'contains', values: [''] }, 'stream_filter_invalid', 'streams[0].where'],
    ['an unknown property', { dimension: 'product', property: 'size', cmp: 'in', values: ['L'] }, 'stream_filter_invalid', 'streams[0].where'],
    ['a measure rule', { measure: 'sales', cmp: '>', value: 0 }, 'stream_filter_invalid', 'streams[0].where'],
    ['a group with no rules', { op: 'and', rules: [] }, 'stream_filter_invalid', 'streams[0].where'],
    ['a group with no op', { rules: [SALES_WHERE] }, 'stream_filter_invalid', 'streams[0].where'],
    ['a bad rule inside a group', { op: 'and', rules: [SALES_WHERE, { dimension: 'customer', cmp: 'in', values: ['C1'] }] }, 'stream_filter_not_on_stream', 'streams[0].where.rules[1]'],
    ['groups nested too deep', { op: 'and', rules: [{ op: 'and', rules: [{ op: 'and', rules: [{ op: 'and', rules: [{ op: 'and', rules: [SALES_WHERE] }] }] }] }] }, 'stream_filter_invalid', 'streams[0].where.rules[0].rules[0].rules[0].rules[0]'],
  ])('refuses %s, with its path', (_name, where, reason, path) => {
    const checked = withWhere({ sales: where });
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(checked.problems).toContainEqual(expect.objectContaining({ reason, path }));
  });
});

describe('compileView, a stream filter', () => {
  it('reads the stream from a source that keeps only the rows the filter passes, as a view filter would', () => {
    const out = compiled();
    expect(out.sql).toContain(`FROM (SELECT * FROM ${SALES_SOURCE} WHERE "sale_date" >= DATE '2026-11-01' AND "sale_date" < DATE '2026-12-01') AS f`);
    expect(out.streams_filtered).toEqual(['sales']);
  });

  it('binds the filter values like any other typed value', () => {
    const out = compileView(filteredModel(), base, { today: TODAY });
    expect(out.ok && out.params).toEqual(['X1']);
  });

  it('reaches a dimension through its parent and a property through its table', () => {
    const out = compiled({ stream: 'orders', measures: ['ordered'], group_by: 'product' });
    expect(out.sql).toContain('(SELECT "__w".* FROM "order_lines" AS "__w" '
      + 'LEFT JOIN "products" AS "__w_product" ON "__w_product"."code" = "__w"."product_code" '
      + 'WHERE (CAST("__w_product"."dept" AS VARCHAR) IN (\'D1\') OR (CAST("__w_product"."brand" AS VARCHAR) ILIKE \'%acme%\' ESCAPE \'\\\'))) AS "w__orders"');
    expect(out.streams_filtered).toEqual(['orders']);
  });

  it('marks nothing on a model with no stream filter', () => {
    const checked = withWhere({});
    if (!checked.ok) throw new Error('fixture refused');
    const out = compileView(checked.model, base, { today: TODAY });
    expect(out.ok && 'streams_filtered' in out).toBe(false);
  });

  const rolling = { preset: 'rolling_3' };
  it.each([
    ['a total view', {}, {}],
    ['a snapshot measure, whose latest day is found among the kept rows', { measures: ['soh', 'sales'] }, {}],
    ['a period view', { mode: 'period', period: rolling }, {}],
    ['a period view of snapshots', { mode: 'period', period: rolling, measures: ['soh'] }, {}],
    ['a period view in the long shape', { mode: 'period', period: rolling }, { periodShape: 'long' as const }],
    ['a variance', { mode: 'variance', measures: ['soh', 'sales'] }, {}],
    ['a period variance', { mode: 'period_variance', period: rolling, measures: ['soh', 'sales'] }, {}],
    ['a transaction list', { mode: 'transaction', measures: ['sales', 'lines'] }, {}],
    ['a matrix', { mode: 'matrix', across: { dimension: 'product' }, measures: ['soh', 'sales'] }, {}],
    ['a custom view', { mode: 'custom', custom_columns: [{ key: 'now', point: { measure: 'soh' } }, { key: 'then', point: { measure: 'sales', period: rolling } }] }, {}],
    ['a member list under "all"', { group_by: 'product', options: { activity: 'all' } }, {}],
    ['a stream view', { mode: 'stream', group_by: 'product', measures: ['sales', 'ordered'] }, {}],
    ['a period view with a measure of another stream', { mode: 'period', period: rolling, group_by: 'product', measures: ['sales', 'ordered'] }, {}],
    ['a member rule on another stream', { group_by: 'product', filters: { op: 'and', rules: [{ dimension: 'product', measure: 'ordered', cmp: '>', value: 0 }] } }, {}],
  ])('never reads a filtered stream straight: %s', (_name, change, ctx) => {
    const { sql } = compiled(change, ctx);
    const sales = reads(sql, 'sales_lines');
    const orders = reads(sql, 'order_lines');
    expect(sales.straight + orders.straight).toBe(0);
    expect(sales.filtered + orders.filtered).toBeGreaterThan(0);
  });

  it('lists the members the filter keeps, when the member table can answer it', () => {
    const { sql } = compiled({ group_by: 'product', options: { activity: 'all' } });
    expect(sql).toContain('("mb"."code" IS NULL OR CAST("mb"."code" AS VARCHAR) NOT IN (\'X1\'))');
  });

  it('names each filtered stream the statement reads', () => {
    expect(compiled({ mode: 'stream', group_by: 'product', measures: ['sales', 'ordered'] }).streams_filtered).toEqual(['sales', 'orders']);
  });

  it('finds a snapshot\'s latest day among the kept rows, so a day holding only dropped rows is never picked', () => {
    const { sql } = compiled({ measures: ['soh'] });
    expect(sql).toContain(`("sale_date" = (SELECT MAX("sale_date") FROM ${SALES_SOURCE} WHERE "sale_date" >= DATE '2026-11-01' AND "sale_date" < DATE '2026-12-01')) AS "__lastw"`);
  });

  it('filters each stream of a custom view by its own rule only, and leaves an unfiltered stream whole', () => {
    const custom = { mode: 'custom', group_by: 'product', custom_columns: [{ key: 'stock', point: { measure: 'soh' } }, { key: 'ord', point: { measure: 'ordered' } }] };
    const onlyOrders = withWhere({ orders: ORDERS_WHERE });
    if (!onlyOrders.ok) throw new Error('model refused');
    const mixed = compiled(custom, {}, onlyOrders.model);
    expect(reads(mixed.sql, 'sales_lines')).toMatchObject({ filtered: 0 });
    expect(reads(mixed.sql, 'sales_lines').straight).toBeGreaterThan(0);
    expect(reads(mixed.sql, 'order_lines')).toMatchObject({ straight: 0 });
    expect(mixed.streams_filtered).toEqual(['orders']);

    const both = compiled(custom).sql;
    const sources = [...both.matchAll(/\(SELECT "__w"\.\* FROM "(\w+)" AS "__w" (.*?)\) AS "w__(\w+)"/g)];
    expect(sources.length).toBeGreaterThan(0);
    sources.forEach(([, table, body, key]) => {
      expect(table).toBe(key === 'sales' ? 'sales_lines' : 'order_lines');
      expect(body?.includes("'X1'")).toBe(key === 'sales');
      expect(body?.includes("'D1'")).toBe(key === 'orders');
    });
    expect(new Set(sources.map((m) => m[3]))).toEqual(new Set(['sales', 'orders']));
  });
});

describe('compileRollupView, a stream filter', () => {
  it('reads only a rollup that keeps every dimension the filter names, and filters it the same way', () => {
    const out = compileRollupView(filteredModel(), base, { today: TODAY });
    if (!out.ok) throw new Error(`refused: ${out.reason}`);
    expect(out.rollups).toEqual([{ stream: 'sales', rollup: 'by_product_branch', table: 'sales_month_product_branch' }]);
    const sql = inlineParams(out.sql, out.params);
    expect(reads(sql, 'sales_month_product_branch')).toEqual({ filtered: 1, straight: 0 });
    expect(out.streams_filtered).toEqual(['sales']);
  });

  it('refuses rather than read a rollup that cannot apply the filter', () => {
    const narrow = [{ key: 'by_branch', table: 'sales_month_branch', date: 'month', dimension_keys: { branch: 'branch_code' }, measure_columns: { sales: 'amount' } }];
    const out = compileRollupView(filteredModel(narrow), base, { today: TODAY });
    expect(out.ok ? 'did not refuse' : out.reason).toBe('no_rollup');
  });
});
