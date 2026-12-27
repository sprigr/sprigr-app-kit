import { describe, it, expect } from 'vitest';
import { compileView, inlineParams, type CompiledView, type ViewState } from '../src';
import { fixtureModel } from './fixture';

const TODAY = '2026-11-21';
const base: ViewState = { mode: 'total', stream: 'sales', measures: ['sales'], period: { preset: 'current_month' }, group_by: 'branch' };
const only = (rule: unknown) => ({ filters: { op: 'and', rules: [rule] } });

function compiled(change: Record<string, unknown>): CompiledView {
  const out = compileView(fixtureModel(), { ...base, ...change } as ViewState, { today: TODAY });
  if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
  return { ...out, sql: inlineParams(out.sql, out.params) };
}

function refusal(change: Record<string, unknown>): string {
  const out = compileView(fixtureModel(), { ...base, ...change } as ViewState, { today: TODAY });
  return out.ok ? 'did not refuse' : out.reason;
}

const SALES_NOV = 'FROM (SELECT * FROM "sales_lines" WHERE "sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\') AS f';
const AT_B1 = 'WHERE CAST(f."branch_code" AS VARCHAR) IN (\'B1\')';
const atB1 = { dimension: 'branch', cmp: 'in', values: ['B1'] };
/** Products whose sales at branch B1 are 0, as Phocas reads a figure limited to one member. */
const noneAtB1 = { dimension: 'product', measure: 'sales', cmp: '=', value: 0, where: atB1 };

describe('compileView, a member rule on a figure limited by where', () => {
  it('reads the figure from the rows that pass where, and counts a member with none there as 0', () => {
    const { sql } = compiled(only(noneAtB1));
    expect(sql).toContain(
      '(f."product_code" IS NOT NULL AND CAST(f."product_code" AS VARCHAR) NOT IN (SELECT "__r"."__m" FROM ('
        + `SELECT CAST(f."product_code" AS VARCHAR) AS "__m", SUM(f."amount") AS "__v" ${SALES_NOV} ${AT_B1} GROUP BY f."product_code") AS "__r" `
        + 'WHERE "__r"."__m" IS NOT NULL AND NOT (COALESCE("__r"."__v", 0) = 0)))',
    );
  });

  it('applies where when 0 fails the test too, so only rows at B1 are summed', () => {
    const { sql } = compiled(only({ ...noneAtB1, cmp: '>', value: 100 }));
    expect(sql).toContain(
      `CAST(f."product_code" AS VARCHAR) IN (SELECT CAST(f."product_code" AS VARCHAR) ${SALES_NOV} ${AT_B1} GROUP BY f."product_code" HAVING SUM(f."amount") > 100)`,
    );
  });

  // No figure names a product with no sales row, so the rule names the ones that fail and keeps the rest.
  it('passes = 0 for a member with no row anywhere in the stream, and needs no table of members', () => {
    const { sql, tables } = compiled(only(noneAtB1));
    expect(tables).toEqual(['sales_lines']);
    expect(sql).not.toContain(`IN (SELECT CAST(f."product_code" AS VARCHAR) ${SALES_NOV}`);
    const branch = compiled(only({ ...noneAtB1, dimension: 'branch', where: { dimension: 'product', cmp: 'in', values: ['P1'] } })).sql;
    expect(branch).toContain('CAST(f."branch_code" AS VARCHAR) NOT IN (SELECT "__r"."__m" FROM (');
  });

  it('joins what where needs on the measure\'s own stream', () => {
    const { sql } = compiled(only({ ...noneAtB1, cmp: '>', value: 100, where: { dimension: 'department', cmp: 'in', values: ['D1'] } }));
    expect(sql).toContain(
      `IN (SELECT CAST(f."product_code" AS VARCHAR) ${SALES_NOV} LEFT JOIN "products" AS "d_product" ON "d_product"."code" = f."product_code" `
        + 'WHERE CAST("d_product"."dept" AS VARCHAR) IN (\'D1\') GROUP BY f."product_code" HAVING SUM(f."amount") > 100)',
    );
  });

  it.each([
    // where limits the one figure a rule compares with a value; with another measure it would be unclear which side.
    [{ ...noneAtB1, value: undefined, against: 'ordered' }, 'measure_filter_unsupported'],
    [{ ...noneAtB1, where: { dimension: 'branch', cmp: '>', values: ['B1'] } }, 'empty_filter'],
    [{ ...noneAtB1, where: { dimension: 'nope', cmp: 'in', values: ['B1'] } }, 'unknown_dimension'],
  ])('refuses the rule %j with %s', (rule, reason) => {
    expect(refusal(only(rule))).toBe(reason);
  });
});
