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
const ORDERS_FY = 'FROM (SELECT * FROM "order_lines" WHERE "order_date" >= DATE \'2025-07-01\' AND "order_date" < DATE \'2026-07-01\') AS f';
const SALES_FY_LATEST = 'FROM (SELECT *, ("sale_date" = (SELECT MAX("sale_date") FROM "sales_lines" '
  + 'WHERE "sale_date" >= DATE \'2025-07-01\' AND "sale_date" < DATE \'2026-07-01\')) AS "__lastw" FROM "sales_lines" '
  + 'WHERE "sale_date" >= DATE \'2025-07-01\' AND "sale_date" < DATE \'2026-07-01\') AS f';

/** One side's figure for each product it has rows for. */
const figures = (figure: string, from: string) =>
  `SELECT CAST(f."product_code" AS VARCHAR) AS "__m", ${figure} AS "__v" ${from} GROUP BY f."product_code"`;
const SALES = figures('SUM(f."amount")', SALES_FY);
const ORDERED = figures('SUM(f."amount")', ORDERS_FY);
const STOCK = figures('SUM(f."qty") FILTER (WHERE f."__lastw")', SALES_FY_LATEST);

/** Products whose sales over last fiscal year compare with what was ordered over the same dates. */
const salesVsOrdered = { dimension: 'product', measure: 'sales', cmp: '>', against: 'ordered', period: LAST_FISCAL_YEAR };

describe('compileView, a member rule comparing two measures', () => {
  it('reads each measure on its own stream over the rule\'s dates and matches them on the member', () => {
    const out = compiled(only(salesVsOrdered));
    expect(out.sql).toContain(
      `WHERE (CAST(f."product_code" AS VARCHAR) IN (SELECT COALESCE("__a"."__m", "__b"."__m") FROM (${SALES}) AS "__a" `
        + `FULL OUTER JOIN (${ORDERED}) AS "__b" ON "__b"."__m" = "__a"."__m" `
        + 'WHERE COALESCE("__a"."__v", 0) > COALESCE("__b"."__v", 0)))',
    );
    // The view still groups by branch over its own month.
    expect(out.sql).toContain('GROUP BY f."branch_code"\n');
    expect(out.ruleWindows).toEqual([{ from: '2025-07-01', to: '2026-07-01' }]);
    expect([...out.tables].sort()).toEqual(['order_lines', 'sales_lines']);
  });

  it('lists the members from the dimension\'s table when two blank flow figures pass, each blank read as 0', () => {
    const out = compiled(only({ ...salesVsOrdered, cmp: '>=' }));
    expect(out.sql).toContain(
      'CAST(f."product_code" AS VARCHAR) IN (SELECT CAST("__mb"."code" AS VARCHAR) FROM "products" AS "__mb" '
        + `LEFT JOIN (${SALES}) AS "__a" ON "__a"."__m" = CAST("__mb"."code" AS VARCHAR) `
        + `LEFT JOIN (${ORDERED}) AS "__b" ON "__b"."__m" = CAST("__mb"."code" AS VARCHAR) `
        + 'WHERE COALESCE("__a"."__v", 0) >= COALESCE("__b"."__v", 0))',
    );
    expect([...out.tables].sort()).toEqual(['order_lines', 'products', 'sales_lines']);
  });

  it('leaves a blank snapshot figure blank, so a member with no stock passes nothing', () => {
    const { sql } = compiled(only({ ...salesVsOrdered, cmp: '<', against: 'soh' }));
    expect(sql).toContain(
      `IN (SELECT COALESCE("__a"."__m", "__b"."__m") FROM (${SALES}) AS "__a" FULL OUTER JOIN (${STOCK}) AS "__b" `
        + 'ON "__b"."__m" = "__a"."__m" WHERE COALESCE("__a"."__v", 0) < "__b"."__v")',
    );
  });

  it('needs no member list when one side is a snapshot, even where two zeros would pass', () => {
    const { sql } = compiled(only({ ...salesVsOrdered, cmp: '<=', against: 'soh' }));
    expect(sql).toContain('WHERE COALESCE("__a"."__v", 0) <= "__b"."__v")');
    expect(sql).not.toContain('"__mb"');
  });

  it('is answered from rollups of both streams when each holds what it reads', () => {
    const out = compileRollupView(fixtureModel(), { ...base, ...only(salesVsOrdered) } as ViewState, { today: TODAY });
    if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
    expect(out.rollups).toEqual([
      { stream: 'sales', rollup: 'by_product_branch', table: 'sales_month_product_branch' },
      { stream: 'orders', rollup: 'by_product', table: 'orders_month_product' },
    ]);
    expect(out.sql).not.toContain('"order_lines"');
  });

  it.each([
    [{ ...salesVsOrdered, against: 'nope' }, 'unknown_measure'],
    [{ ...salesVsOrdered, against: 7 }, 'unknown_measure'],
    // A formula over two streams has no one stream to read the right side on.
    [{ ...salesVsOrdered, against: 'fill' }, 'measure_not_on_stream'],
    // The right side's stream cannot reach the rule's dimension.
    [{ ...salesVsOrdered, measure: 'qty', against: 'ordered', dimension: 'branch' }, 'dimension_not_on_stream'],
    // A rule compares with a constant or with a measure, never both.
    [{ ...salesVsOrdered, value: 100 }, 'measure_filter_unsupported'],
  ])('refuses the rule %j with %s', (rule, reason) => {
    expect(refusal(only(rule))).toBe(reason);
  });
});
