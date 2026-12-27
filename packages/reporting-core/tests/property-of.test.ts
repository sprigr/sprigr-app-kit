import { describe, expect, it } from 'vitest';
import { compileView, validateModel, type CompiledView, type ReportingModel, type ViewState } from '../src';
import { MODEL_JSON } from './fixture';

/** The product table holds a department code: "Made by" reads that department's name from the department table. */
const made = (of: unknown = 'department', extra: Record<string, unknown> = {}) => ({
  ...MODEL_JSON,
  dimensions: MODEL_JSON.dimensions.map((d) => (d.key === 'product'
    ? { ...d, properties: [{ key: 'brand', label: 'Brand', column: 'brand' }, { key: 'maker', label: 'Made by', column: 'maker_code', of, ...extra }] }
    : d)),
});

function model(): ReportingModel {
  const checked = validateModel(made());
  if (!checked.ok) throw new Error(JSON.stringify(checked.problems));
  return checked.model;
}

const refused = (change: Record<string, unknown>) => compileView(model(), {
  mode: 'total', stream: 'sales', measures: ['sales'], period: { preset: 'current_month' }, group_by: 'product', ...change,
} as ViewState, { today: '2026-11-21' });
function compiled(change: Record<string, unknown>): CompiledView {
  const out = refused(change);
  if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
  return out;
}
const JOIN = 'LEFT JOIN "departments" AS "dp7_product_maker" ON "dp7_product_maker"."code" = "d_product"."maker_code"';
const times = (sql: string, part: string): number => sql.split(part).length - 1;

describe('a property that reads another dimension\'s name', () => {
  it('is kept by the model check, and an ordinary property is as before', () => {
    expect(model().dimensions[0]!.properties).toEqual([
      { key: 'brand', label: 'Brand', column: 'brand' },
      { key: 'maker', label: 'Made by', column: 'maker_code', of: 'department' },
    ]);
  });

  it('is refused where it names no dimension, or one with no name to read', () => {
    const reasons = (of: unknown): string[] => {
      const checked = validateModel(made(of));
      return checked.ok ? [] : checked.problems.map((p) => p.reason);
    };
    expect(reasons('nobody')).toEqual(['unknown_dimension']);
    expect(reasons('branch')).toEqual(['dimension_table_incomplete']);
    expect(reasons(7).length).toBeGreaterThan(0);
  });

  it('reads the name through a join of its own', () => {
    const out = compiled({ properties: ['maker', 'brand'] });
    expect(out.sql).toContain(JOIN);
    expect(out.sql).toContain('"dp7_product_maker"."name"');
    expect(out.sql).toContain('"d_product"."brand"');
    expect(out.tables).toContain('departments');
  });

  it('sits beside the same dimension reached another way', () => {
    const out = compiled({ properties: ['maker'], path: [{ dimension: 'department', selected: ['A'] }] });
    expect(out.sql).toContain(JOIN);
    expect(out.sql).toContain('"d_product"."dept"');
  });

  it('can be filtered on, with one join for the column and the rule', () => {
    const rule = { dimension: 'product', property: 'maker', cmp: 'contains', values: ['acme'] };
    const out = compiled({ properties: ['maker'], filters: { op: 'and', rules: [rule] } });
    expect(times(out.sql, JOIN)).toBe(1);
    expect(times(out.sql, '"dp7_product_maker"."name"')).toBeGreaterThan(1);
  });

  it('is read for every member when the view lists members with no rows', () => {
    const out = compiled({ properties: ['maker'], options: { activity: 'all' } });
    expect(out.sql).toContain('LEFT JOIN "departments" AS "mbp7_product_maker" ON "mbp7_product_maker"."code" = "mb"."maker_code"');
  });

  it('still refuses a property the dimension does not have', () => {
    expect(refused({ properties: ['nope'] })).toMatchObject({ ok: false, reason: 'unknown_property' });
  });
});
