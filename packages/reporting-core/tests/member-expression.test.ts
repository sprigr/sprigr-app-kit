import { describe, it, expect } from 'vitest';
import { compileRollupView, compileView, inlineParams, type CompiledView, type ViewState } from '../src';
import { fixtureModel } from './fixture';

const TODAY = '2026-11-21';
const base: ViewState = { mode: 'total', stream: 'sales', measures: ['sales'], period: { preset: 'current_month' }, group_by: 'branch' };
const LAST_FISCAL_YEAR = { custom: { from: '2025-07-01', to: '2026-06-30' } };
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

const SALES_FY = 'FROM (SELECT * FROM "sales_lines" WHERE "sale_date" >= DATE \'2025-07-01\' AND "sale_date" < DATE \'2026-07-01\') AS f';
const NOV = 'WHERE "sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\'';
const STOCK_NOV = `FROM (SELECT *, ("sale_date" = (SELECT MAX("sale_date") FROM "sales_lines" ${NOV})) AS "__lastw" FROM "sales_lines" ${NOV}) AS f`;
const ORDERS_NOV = 'FROM (SELECT * FROM "order_lines" WHERE "order_date" >= DATE \'2026-11-01\' AND "order_date" < DATE \'2026-12-01\') AS f';
const SNAPSHOT = 'SUM(f."qty") FILTER (WHERE f."__lastw")';

/** One point's figure for each product it has rows for. */
const figures = (figure: string, from: string, where = '') =>
  `SELECT CAST(f."product_code" AS VARCHAR) AS "__m", ${figure} AS "__v" ${from} ${where}GROUP BY f."product_code"`;

/** Stock cover: this month's stock over a twelfth of last year's sales, at least 0.1. */
const cover = {
  dimension: 'product', cmp: '>=', value: 0.1, expression: 'b/(a/12)',
  points: { a: { measure: 'sales', period: LAST_FISCAL_YEAR }, b: { measure: 'soh' } },
};
/** Stock of one branch less what one department ordered, each point with its own rule. */
const gap = {
  dimension: 'product', cmp: '>=', value: 0, expression: 'a-b',
  points: {
    a: { measure: 'soh', where: { dimension: 'branch', cmp: 'in', values: ['B1'] } },
    b: { measure: 'ordered', where: { dimension: 'department', cmp: 'in', values: ['D1'] } },
  },
};

describe('compileView, a member rule on an expression over points', () => {
  it('reads each point over its own dates and compares the expression for each member', () => {
    const out = compiled(only(cover));
    expect(out.sql).toContain(
      `WHERE (CAST(f."product_code" AS VARCHAR) IN (SELECT "__p1"."__m" FROM (${figures('SUM(f."amount")', SALES_FY)}) AS "__p1" `
        + `JOIN (${figures(SNAPSHOT, STOCK_NOV)}) AS "__p2" ON "__p2"."__m" = "__p1"."__m" `
        + 'WHERE (("__p2"."__v") / NULLIF((("__p1"."__v") / NULLIF(12, 0)), 0)) >= 0.1))',
    );
    // The view still groups by branch over its own month, and the months read cover every point's dates.
    expect(out.sql).toContain('GROUP BY f."branch_code"\n');
    expect(out.ruleWindows).toEqual([{ from: '2025-07-01', to: '2026-07-01' }, { from: '2026-11-01', to: '2026-12-01' }]);
    expect(out.months).toEqual({ from: '2025-07', to: '2026-11' });
  });

  it('applies each point\'s own rule inside its own read, on its own stream', () => {
    const out = compiled(only(gap));
    expect(out.sql).toContain(
      `IN (SELECT "__p1"."__m" FROM (${figures(SNAPSHOT, STOCK_NOV, 'WHERE CAST(f."branch_code" AS VARCHAR) IN (\'B1\') ')}) AS "__p1" `
        + `JOIN (${figures('SUM(f."amount")', `${ORDERS_NOV} LEFT JOIN "products" AS "d_product" ON "d_product"."code" = f."product_code"`, 'WHERE CAST("d_product"."dept" AS VARCHAR) IN (\'D1\') ')}) AS "__p2" `
        + 'ON "__p2"."__m" = "__p1"."__m" WHERE (("__p1"."__v") - ("__p2"."__v")) >= 0)',
    );
    expect([...out.tables].sort()).toEqual(['order_lines', 'products', 'sales_lines']);
  });

  it('keeps only members with a figure for every point, so a missing point fails the rule', () => {
    const { sql } = compiled(only(gap));
    expect(sql).not.toContain('FULL OUTER JOIN');
    expect(sql).not.toContain('COALESCE("__p');
    expect(sql).not.toContain('"__mb"');
  });

  it('is answered from rollups of both streams when each holds what it reads', () => {
    const rule = { dimension: 'product', cmp: '>', value: 0, expression: 'a-b', points: { a: { measure: 'sales' }, b: { measure: 'ordered' } } };
    const out = compileRollupView(fixtureModel(), { ...base, ...only(rule) } as ViewState, { today: TODAY });
    if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
    expect(out.rollups).toEqual([
      { stream: 'sales', rollup: 'by_product_branch', table: 'sales_month_product_branch' },
      { stream: 'orders', rollup: 'by_product', table: 'orders_month_product' },
    ]);
    expect(out.sql).not.toContain('"order_lines"');
  });

  it.each([
    // The expression names a point it does not have.
    [{ ...cover, expression: 'a+c' }, 'measure_filter_unsupported'],
    // Only arithmetic: no functions and no comparisons inside the expression.
    [{ ...cover, expression: 'ABS(a)' }, 'measure_filter_unsupported'],
    [{ ...cover, expression: 'a > b' }, 'measure_filter_unsupported'],
    [{ ...cover, expression: '' }, 'measure_filter_unsupported'],
    [{ ...cover, points: {} }, 'measure_filter_unsupported'],
    // An expression rule does not also name a measure.
    [{ ...cover, measure: 'sales' }, 'measure_filter_unsupported'],
    [{ ...cover, points: { a: { measure: 'nope' }, b: { measure: 'soh' } } }, 'unknown_measure'],
    // A formula over two streams has no one stream to read the point on.
    [{ ...cover, points: { a: { measure: 'fill' }, b: { measure: 'soh' } } }, 'measure_not_on_stream'],
    // The point's stream cannot reach the rule's dimension.
    [{ ...cover, dimension: 'branch', points: { a: { measure: 'sales' }, b: { measure: 'ordered' } } }, 'dimension_not_on_stream'],
    [{ ...cover, value: 'x' }, 'bad_number'],
  ])('refuses the rule %j with %s', (rule, reason) => {
    expect(refusal(only(rule))).toBe(reason);
  });
});
