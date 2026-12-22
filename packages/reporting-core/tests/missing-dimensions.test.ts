/** Counting a dimension reached through another, and a stream beside the view's own that has no such dimension. The statements were also run on DuckDB (see the PR). */
import { describe, it, expect } from 'vitest';
import { compileRollupView, compileView, inlineParams, measureAvailability, validateModel, type CompiledView, type ReportingModel, type ViewState } from '../src';
import { MODEL_JSON } from './fixture';

const TODAY = '2026-11-21';
const COUNT = { key: 'depts', label: 'Departments', agg: 'count_distinct', dimension: 'department' };
const withMeasures = (measures: unknown[]) => validateModel({ ...structuredClone(MODEL_JSON), measures: [...MODEL_JSON.measures, ...measures] });
const model = (measures: unknown[] = [COUNT]): ReportingModel => {
  const checked = withMeasures(measures);
  if (!checked.ok) throw new Error(JSON.stringify(checked.problems));
  return checked.model;
};
const base = { mode: 'total', stream: 'sales', measures: ['depts'], period: { custom: { from: '2026-10-01', to: '2026-10-31' } }, group_by: 'branch', options: { total_row: true } };
const run = (more: object = {}, m = model()) => compileView(m, { ...base, ...more } as unknown as ViewState, { today: TODAY });
const compiled = (more: object = {}, m = model()): CompiledView => {
  const out = run(more, m);
  if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
  return { ...out, sql: inlineParams(out.sql, out.params) };
};
const reason = (more: object = {}, m = model()) => { const out = run(more, m); return out.ok ? 'not refused' : out.reason; };

describe('a count of a dimension reached through another', () => {
  it('reads the code off the table it hangs from, and names that table', () => {
    const out = compiled();
    expect(out.sql).toContain('(SELECT "__w".*, "__w_product"."dept" AS "__n_department" FROM "sales_lines" AS "__w" LEFT JOIN "products" AS "__w_product" ON "__w_product"."code" = "__w"."product_code") AS "c__sales"');
    expect(out.sql).toContain('COUNT(DISTINCT f."__n_department")');
    expect(out.tables).toEqual(['sales_lines', 'products']);
  });

  it('reads the stream\'s own column where it has one, as a count of that column does', () => {
    const direct = compiled({}, model([{ ...COUNT, dimension: 'product' }]));
    const column = compiled({}, model([{ key: 'depts', label: 'Departments', agg: 'count_distinct', column: 'product_code' }]));
    expect(direct.sql).toBe(column.sql);
  });

  it('joins nothing for a view that does not read the count', () => {
    expect(compiled({ measures: ['sales'] }).sql).toBe(compiled({ measures: ['sales'] }, model([])).sql);
  });

  it.each([
    ['a formula', { measures: ['per'] }, [COUNT, { key: 'per', label: 'Per department', formula: 'sales / depts' }]],
    ['a calculation of the view', { measures: ['x'], calculations: [{ key: 'x', label: 'X', formula: 'depts * 2' }] }, [COUNT]],
    ['a filter', { measures: ['sales'], filters: { op: 'and', rules: [{ measure: 'depts', cmp: '>', value: 1 }] } }, [COUNT]],
    ['a custom column', { mode: 'custom', measures: [], custom_columns: [{ key: 'c', point: { measure: 'depts' } }] }, [COUNT]],
    ['a period view', { mode: 'period' }, [COUNT]],
    ['a variance', { mode: 'variance' }, [COUNT]],
    ['a matrix', { mode: 'matrix', group_by: 'product', across: { dimension: 'branch' } }, [COUNT]],
  ])('runs in %s', (_name, more, measures) => {
    expect(compiled(more, model(measures)).sql).toContain('COUNT(DISTINCT f."__n_department")');
  });

  it('is never read from a rollup', () => {
    expect(compileRollupView(model(), base as unknown as ViewState, { today: TODAY })).toMatchObject({ ok: false, reason: 'no_rollup' });
  });

  it.each([
    ['another kind of measure', { ...COUNT, agg: 'sum' }, 'measure_shape'],
    ['a column beside it', { ...COUNT, column: 'doc_no' }, 'measure_shape'],
    ['an unknown dimension', { ...COUNT, dimension: 'nope' }, 'unknown_dimension'],
    ['one the stream has no way to', { ...COUNT, dimension: 'customer' }, 'measure_dimension_not_on_stream'],
  ])('refuses %s in the model', (_name, measure, problem) => {
    const checked = withMeasures([measure]);
    expect(checked.ok ? [] : checked.problems.map((p) => p.reason)).toEqual([problem]);
  });

  it('is hidden from a role that lacks a column on the way', () => {
    const schema = { sales_lines: ['sale_date', 'product_code'], products: ['code', 'dept'] };
    expect(measureAvailability(model(), schema).depts).toBe(true);
    expect(measureAvailability(model(), { ...schema, products: ['code'] }).depts).toBe(false);
    expect(measureAvailability(model(), { sales_lines: schema.sales_lines }).depts).toBe(false);
  });
});

describe('a stream that has no such dimension, read as blank', () => {
  const both = { measures: ['sales', 'ordered'] };
  const blank = { total_row: true, blank_missing_dimensions: true };

  it('refuses without the option, as before', () => {
    expect(reason(both)).toBe('dimension_not_on_stream');
  });

  it('keeps that stream\'s total and drops its one row on no member', () => {
    const out = compiled({ ...both, options: blank });
    expect(out.sql).toContain(`GROUP BY GROUPING SETS ((NULLIF('branch', 'branch')), ()) HAVING GROUPING(NULLIF('branch', 'branch')) = 1`);
    expect(out.missing_dimensions).toEqual([{ stream: 'orders', dimension: 'branch' }]);
  });

  it.each([
    ['period', { mode: 'period' }], ['variance', { mode: 'variance' }], ['period variance', { mode: 'period_variance' }],
    ['a level', { group_by: 'product', levels: ['branch'] }],
    ['custom', { mode: 'custom', measures: [], custom_columns: [{ key: 'a', point: { measure: 'sales' } }, { key: 'b', point: { measure: 'ordered' } }] }],
    ['matrix columns', { mode: 'matrix', group_by: 'product', across: { dimension: 'branch' } }],
    ['matrix rows', { mode: 'matrix', group_by: 'branch', across: { dimension: 'product' } }],
  ])('runs in %s', (_name, more) => {
    const out = compiled({ ...both, options: blank, ...more });
    expect(out.missing_dimensions).toEqual([{ stream: 'orders', dimension: 'branch' }]);
    expect(out.sql).toContain('= 1');
  });

  it('changes nothing where every stream has the dimension', () => {
    const plain = compiled({ ...both, group_by: 'product' });
    const asked = compiled({ ...both, group_by: 'product', options: blank });
    expect(asked.sql).toBe(plain.sql);
    expect(asked.missing_dimensions).toBeUndefined();
  });

  it('still refuses when the view\'s own stream is the one without it', () => {
    expect(reason({ ...both, stream: 'orders', options: blank })).toBe('dimension_not_on_stream');
  });

  it('passes over a rollup that would lose a dimension the rows hold', () => {
    const out = compileRollupView(model(), { ...base, ...both, group_by: 'product', stream: 'orders', options: blank } as unknown as ViewState, { today: TODAY });
    expect(out).toMatchObject({ ok: true, rollups: [{ stream: 'orders' }, { stream: 'sales', rollup: 'by_product_branch' }] });
  });
});
