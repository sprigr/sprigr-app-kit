import { describe, it, expect } from 'vitest';
import { compileRollupView, compileView, inlineParams, validateModel, type CompiledView, type ReportingModel, type ViewState } from '../src';
import { MODEL_JSON } from './fixture';

const TODAY = '2026-11-21';

/** A daily stock stream whose month-end history is a separate, older table. */
const HISTORY = {
  table: 'stock_month_end', date: 'month_start',
  dimension_keys: { product: 'product_code', branch: 'store_code' },
  columns: { on_hand: 'units', stock_value: 'value' },
};

function stockModel(stock: Record<string, unknown> = {}, measures: unknown[] = []): ReturnType<typeof validateModel> {
  const model = structuredClone(MODEL_JSON) as typeof MODEL_JSON & { streams: unknown[]; measures: unknown[] };
  return validateModel({
    ...model,
    streams: [
      ...model.streams,
      { key: 'stock', label: 'Stock', table: 'stock_daily', date: 'snap_date', dimension_keys: { product: 'product_code', branch: 'branch_code' }, history: HISTORY, ...stock },
    ],
    measures: [
      ...model.measures,
      { key: 'units', label: 'Units on hand', agg: 'sum', column: 'on_hand', stream: 'stock', snapshot: true },
      { key: 'value', label: 'Stock value', agg: 'sum', column: 'stock_value', stream: 'stock', snapshot: true },
      ...measures,
    ],
  });
}

function model(stock: Record<string, unknown> = {}): ReportingModel {
  const checked = stockModel(stock);
  if (!checked.ok) throw new Error(`model refused: ${JSON.stringify(checked.problems)}`);
  return checked.model;
}

const june2025: ViewState = { mode: 'total', stream: 'stock', measures: ['units', 'value'], period: { custom: { from: '2025-06-01', to: '2025-06-30' } }, group_by: 'branch' } as ViewState;

function compiled(view: ViewState = june2025, m = model()): CompiledView {
  const out = compileView(m, view, { today: TODAY });
  if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
  return { ...out, sql: inlineParams(out.sql, out.params) };
}

/** The stock stream's rows: the daily table, then each history month that ends before its first day, read as that last day. */
const STOCK_SOURCE = '(SELECT * FROM "stock_daily" UNION ALL BY NAME '
  + 'SELECT CAST(last_day("__h"."month_start") AS TIMESTAMP) AS "snap_date", "__h"."product_code" AS "product_code", "__h"."store_code" AS "branch_code", '
  + '"__h"."units" AS "on_hand", "__h"."value" AS "stock_value" FROM "stock_month_end" AS "__h" '
  + 'WHERE last_day("__h"."month_start") < COALESCE((SELECT MIN("snap_date") FROM "stock_daily"), DATE \'9999-12-31\')) AS "h__stock"';

describe('validateModel, a stream history', () => {
  it('keeps the history on the stream it returns', () => {
    const checked = stockModel();
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    // Cast loosely: the field is new, and a typed read would stop the suite at tsc before it runs.
    expect((checked.model.streams.find((s) => s.key === 'stock') as { history?: unknown } | undefined)?.history).toEqual(HISTORY);
  });

  it('leaves a stream with no history as it was', () => {
    const checked = stockModel({ history: undefined });
    expect(checked.ok && checked.model.streams.every((s) => (s as { history?: unknown }).history === undefined)).toBe(true);
  });

  it.each([
    ['a measure that adds up rows, which month-end rows would count twice', {}, [{ key: 'moved', label: 'Moved', agg: 'sum', column: 'qty', stream: 'stock' }], 'history_on_flow_stream', 'streams[2].history'],
    ['a dimension the stream has no key for', { history: { ...HISTORY, dimension_keys: { customer: 'cust' } } }, [], 'history_dimension_not_on_stream', 'streams[2].history.dimension_keys.customer'],
    ['no columns', { history: { ...HISTORY, columns: {} } }, [], 'history_invalid', 'streams[2].history.columns'],
    ['no table', { history: { ...HISTORY, table: '' } }, [], 'bad_identifier', 'streams[2].history.table'],
  ])('refuses %s, with its path', (_name, stock, measures, reason, path) => {
    const checked = stockModel(stock, measures);
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(checked.problems).toContainEqual(expect.objectContaining({ reason, path }));
  });
});

describe('compileView, a stream history', () => {
  it('reads a month before the daily table starts from its month-end row', () => {
    const out = compiled();
    expect(out.sql).toContain(`FROM ${STOCK_SOURCE} WHERE "snap_date" >= DATE '2025-06-01' AND "snap_date" < DATE '2025-07-01'`);
  });

  it('lists the history table among the tables the statement reads, so a role must hold it', () => {
    expect(compiled().tables).toEqual(expect.arrayContaining(['stock_daily', 'stock_month_end']));
  });

  it('finds the latest day among daily and month-end rows alike, so a window picks its last month-end', () => {
    const { sql } = compiled();
    expect(sql).toContain(`("snap_date" = (SELECT MAX("snap_date") FROM ${STOCK_SOURCE} WHERE "snap_date" >= DATE '2025-06-01' AND "snap_date" < DATE '2025-07-01')) AS "__lastw"`);
  });

  it('applies a stream filter to the month-end rows too', () => {
    const { sql } = compiled(june2025, model({ where: { dimension: 'product', cmp: 'not_in', values: ['X1'] } }));
    expect(sql).toContain(`(SELECT "__w".* FROM ${STOCK_SOURCE.replace(' AS "h__stock"', ' AS "__w"')}`);
    expect(sql).not.toMatch(/FROM "stock_daily" AS "__w"/);
  });

  it('reads every history month while the daily table is still empty', () => {
    // MIN over no rows is NULL, and a comparison with NULL would drop every month-end row.
    expect(compiled().sql).toContain(`< COALESCE((SELECT MIN("snap_date") FROM "stock_daily"), DATE '9999-12-31')`);
  });

  it('is never answered from a rollup, which holds no month-end rows', () => {
    const withRollup = model({ rollups: [{ key: 'by_branch', table: 'stock_by_branch', date: 'month', dimension_keys: { branch: 'branch_code' }, measure_columns: {} }] });
    const out = compileRollupView(withRollup, june2025, { today: TODAY });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.reason).toBe('no_rollup');
    expect(out.detail).toContain('month-end history');
  });

  it('leaves a stream with no history reading its own table', () => {
    const { sql } = compiled({ ...june2025, stream: 'sales', measures: ['sales'] } as ViewState);
    expect(sql).not.toContain('UNION ALL BY NAME');
    expect(sql).not.toContain('stock_month_end');
  });

  it.each([
    ['a period view', { mode: 'period', period: { preset: 'rolling_3' } }],
    ['a variance', { mode: 'variance' }],
    ['a matrix', { mode: 'matrix', across: { dimension: 'product' } }],
  ])('never reads the daily table without its history: %s', (_name, change) => {
    const { sql } = compiled({ ...june2025, ...change } as ViewState);
    const all = [...sql.matchAll(/FROM "stock_daily"/g)].length;
    const inSource = [...sql.matchAll(/SELECT \* FROM "stock_daily" UNION ALL BY NAME/g)].length;
    const minRead = [...sql.matchAll(/SELECT MIN\("snap_date"\) FROM "stock_daily"/g)].length;
    expect(inSource).toBeGreaterThan(0);
    expect(all).toBe(inSource + minRead);
  });
});
