import { describe, it, expect } from 'vitest';
import { compileRollupView, compileView, inlineParams, isStageName, tablesIn, validateModel, type CompiledView, type ReportingModel, type ViewState } from '../src';
import { MODEL_JSON, fixtureModel } from './fixture';

const TODAY = '2026-11-21';
const base: ViewState = { mode: 'total', stream: 'sales', measures: ['sales'], period: { preset: 'current_month' }, group_by: 'branch' };

/** A view as the compiler returns it, a `?` for each typed value. */
function unwritten(change: Record<string, unknown> = {}, ctx: { maxSqlChars?: number; maxRows?: number; periodShape?: 'wide' | 'long' } = {}): CompiledView {
  const out = compileView(fixtureModel(), { ...base, ...change } as ViewState, { today: TODAY, ...ctx });
  if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
  return out;
}

/** The same view with its typed values written into the statement, which is the form most of these tests read. */
function compiled(change: Record<string, unknown> = {}, ctx: { maxSqlChars?: number; maxRows?: number; periodShape?: 'wide' | 'long' } = {}): CompiledView {
  const out = unwritten(change, ctx);
  return { ...out, sql: inlineParams(out.sql, out.params) };
}

function refusal(change: Record<string, unknown>, ctx: { maxSqlChars?: number; maxRows?: number; periodShape?: 'wide' | 'long' } = {}): string {
  const out = compileView(fixtureModel(), { ...base, ...change } as ViewState, { today: TODAY, ...ctx });
  return out.ok ? 'did not refuse' : out.reason;
}

describe('compileView, total mode', () => {
  it('emits one statement that groups, ranks and pages', () => {
    const out = compiled();
    expect(out.sql).toBe([
      'WITH g AS (',
      'SELECT f."branch_code" AS "code", CAST(SUM(f."amount") AS DOUBLE) AS "m__sales", 0 AS "__total"',
      'FROM (SELECT * FROM "sales_lines" WHERE "sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\') AS f',
      'GROUP BY f."branch_code"',
      '), r AS (',
      'SELECT g.*, row_number() OVER (PARTITION BY "__total" ORDER BY round(COALESCE("m__sales", 0), 6) DESC, "code" ASC) AS "__rn",',
      'CAST(sum(CASE WHEN "__total" = 0 THEN 1 ELSE 0 END) OVER () AS INTEGER) AS "__rows"',
      'FROM g',
      ')',
      'SELECT * EXCLUDE ("__rn") FROM r',
      'WHERE "__total" = 1 OR ("__rn" > 0 AND "__rn" <= 200)',
      'ORDER BY "__total" DESC, "__rn" ASC',
    ].join('\n'));
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'm__sales', '__total', '__rows']);
    expect(out.months).toEqual({ from: '2026-11', to: '2026-11' });
  });

  it('counts rows for a count measure', () => {
    expect(compiled({ measures: ['lines'] }).sql).toContain('CAST(COUNT(*) AS DOUBLE) AS "m__lines"');
  });

  it('pages after the total row, which is always returned', () => {
    const out = compiled({ limit: 50, offset: 100, options: { total_row: true } });
    expect(out.sql).toContain('GROUP BY GROUPING SETS ((f."branch_code"), ())');
    expect(out.sql).toContain('CAST(GROUPING(f."branch_code") AS INTEGER) AS "__total"');
    expect(out.sql).toContain('WHERE "__total" = 1 OR ("__rn" > 100 AND "__rn" <= 150)');
  });
});

describe('compileView, the order of the rows', () => {
  it('ranks a blank figure as zero and figures equal but for noise as equal, then by code', () => {
    for (const dir of ['asc', 'desc'] as const) {
      expect(compiled({ sort: { by: 'total.sales', dir } }).sql)
        .toContain(`ORDER BY round(COALESCE("m__sales", 0), 6) ${dir.toUpperCase()}, "code" ASC`);
    }
  });

  it('lists a blank code last and does not round it', () => {
    expect(compiled({ sort: { by: 'code', dir: 'desc' } }).sql).toContain('ORDER BY "code" DESC NULLS LAST, "code" ASC');
  });
});

describe('compileView, period mode', () => {
  const view = {
    mode: 'period',
    measures: ['sales', 'gp'],
    period: { preset: 'rolling_3' },
    group_by: 'product',
    properties: ['name', 'brand'],
    path: [{ dimension: 'department', selected: ['010'] }],
    keyword: "koala's 50%",
    options: { total_row: true },
  };

  it('numbers each row with its period once, and filters each column on that number', () => {
    const { sql } = compiled(view);
    expect(sql).toContain('CASE WHEN "sale_date" < DATE \'2026-10-01\' THEN 1 WHEN "sale_date" < DATE \'2026-11-01\' THEN 2 WHEN "sale_date" < DATE \'2026-12-01\' THEN 3 END AS "__b"');
    expect(sql).toContain('WHERE "sale_date" >= DATE \'2026-09-01\' AND "sale_date" < DATE \'2026-12-01\'');
    expect(sql).toContain('CAST(SUM(f."__v0") FILTER (WHERE f."__b" = 2) AS DOUBLE) AS "b2__sales"');
  });

  it('adds the rows up by code and period once, whatever the number of period columns', () => {
    const { sql } = compiled({ mode: 'period', measures: ['profit', 'sales', 'lines'], period: { preset: 'rolling_12' }, options: { total_row: true } });
    expect(sql).toContain('FROM (SELECT f."branch_code" AS "__code", f."__b", SUM(f."amount") AS "__v0", SUM(f."cost") AS "__v1", COUNT(*) AS "__v2"');
    expect(sql).toContain('GROUP BY f."branch_code", f."__b") AS f\nGROUP BY GROUPING SETS ((f."__code"), ())');
    expect(sql.split('f."amount"')).toHaveLength(2);
  });

  it.each([
    ['a distinct count', { measures: ['sales', 'docs'] }],
    ['an average', { measures: ['sales', 'mean'] }],
    ['a level', { measures: ['sales', 'soh'] }],
    ['a member with no activity', { group_by: 'product', options: { activity: 'all' } }],
    ['nested rows', { group_by: 'product', levels: ['branch'] }],
  ])('reads the rows directly for %s, which cannot be added up twice', (_, change) => {
    const model = fixtureModel();
    const more = [
      { key: 'docs', label: 'Docs', agg: 'count_distinct', column: 'doc_no', stream: 'sales', format: 'integer', snapshot: false },
      { key: 'mean', label: 'Mean', agg: 'avg', column: 'amount', stream: 'sales', format: 'currency', snapshot: false },
    ] as const;
    const out = compileView({ ...model, measures: [...model.measures, ...more] }, { ...base, mode: 'period', period: { preset: 'rolling_3' }, ...change } as ViewState, { today: TODAY });
    if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
    expect(out.sql).toContain('SUM(f."amount") FILTER (WHERE f."__b" = 2');
    expect(out.sql).not.toContain('"__v0"');
  });

  it('reads the rows directly when only that statement is within the length limit', () => {
    const view30 = {
      mode: 'period_variance', compare: { years_back: 6 }, measures: ['sales', 'lines'],
      period: { custom: { from: '2024-06-01', to: '2026-11-30' }, grain: 'month' }, options: { total_row: true },
    };
    const twoStep = unwritten(view30, { maxSqlChars: 100_000 });
    expect(twoStep.sql).toContain('"__v0"');
    expect(twoStep.sql.length).toBeGreaterThan(24_000);
    const out = unwritten(view30);
    expect(out.sql).not.toContain('"__v0"');
    expect(out.sql.length).toBeLessThanOrEqual(24_000);
    expect(out.columns).toEqual(twoStep.columns);
    expect(refusal(view30, { maxSqlChars: out.sql.length })).toBe('did not refuse');
    expect(refusal(view30, { maxSqlChars: out.sql.length - 1 })).toBe('sql_too_long');
  });

  it('keeps one column per period, read from the rows directly, before it goes long', () => {
    const months = { mode: 'period', measures: ['lines'], period: { preset: 'rolling_12' }, options: { total_row: true } };
    const twoStep = unwritten(months);
    expect(twoStep.sql).toContain('"__v0"');
    const out = unwritten(months, { maxSqlChars: twoStep.sql.length - 1 });
    expect(out.shape).toBeUndefined();
    expect(out.sql).not.toContain('"__v0"');
    expect(out.columns).toEqual(twoStep.columns);
  });

  it('computes a formula measure per period from that period\'s sums, with the division guarded', () => {
    const { sql } = compiled(view);
    expect(sql).toContain('/ NULLIF((SUM(f."__v0") FILTER (WHERE f."__b" = 1)), 0)) AS DOUBLE) AS "b1__gp"');
    expect(sql).toContain('/ NULLIF((SUM(f."__v0")), 0)) AS DOUBLE) AS "m__gp"');
  });

  it('drills through a parent dimension without joining tables it does not need', () => {
    const { sql } = compiled(view);
    expect(sql).toContain('LEFT JOIN "products" AS "d_product" ON "d_product"."code" = f."product_code"');
    expect(sql).toContain('CAST("d_product"."dept" AS VARCHAR) IN (\'010\')');
    expect(sql).not.toContain('"departments"');
  });

  it('escapes the keyword as a literal and as a pattern', () => {
    const { sql } = compiled(view);
    expect(sql).toContain("CAST(f.\"product_code\" AS VARCHAR) ILIKE '%koala''s 50\\%%' ESCAPE '\\'");
    expect(sql).toContain("\"d_product\".\"name\" ILIKE '%koala''s 50\\%%' ESCAPE '\\'");
  });

  it('blanks properties on the total row', () => {
    const { sql } = compiled(view);
    expect(sql).toContain('any_value("d_product"."brand") AS "__k1"');
    expect(sql).toContain('CASE WHEN GROUPING(f."__code") = 0 THEN any_value(f."__k1") END AS "prop__brand"');
  });

  it('lists columns in display order, oldest period first unless reversed', () => {
    expect(compiled(view).columns.map((c) => c.name)).toEqual([
      'code', 'prop__name', 'prop__brand',
      'b1__sales', 'b2__sales', 'b3__sales', 'm__sales',
      'b1__gp', 'b2__gp', 'b3__gp', 'm__gp',
      '__total', '__rows',
    ]);
    const reversed = compiled({ ...view, options: { reverse_periods: true } }).columns.map((c) => c.name);
    expect(reversed.slice(3, 7)).toEqual(['b3__sales', 'b2__sales', 'b1__sales', 'm__sales']);
    expect(compiled(view).months).toEqual({ from: '2026-09', to: '2026-11' });
  });

  it('labels each period column and carries its dates', () => {
    const column = compiled(view).columns.find((c) => c.name === 'b1__sales');
    expect(column).toMatchObject({ label: 'Sales Sep 2026', measure: 'sales', format: 'currency', period: { from: '2026-09-01', to: '2026-10-01', days: 30 } });
  });

  it('sorts by a period column', () => {
    expect(compiled({ ...view, sort: { by: 'period.2.sales', dir: 'asc' } }).sql).toContain('ORDER BY round(COALESCE("b2__sales", 0), 6) ASC, "code" ASC');
  });
});

describe('compileView, dimensions and filters', () => {
  it('groups by an attribute of another dimension, joining the parent before the lookup', () => {
    const { sql } = compiled({ group_by: 'department', properties: ['name'] });
    expect(sql).toContain('SELECT CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END AS "code", any_value("d_department"."name") AS "prop__name"');
    expect(sql).toContain('LEFT JOIN "departments" AS "d_department" ON "d_department"."code" = "d_product"."dept"');
    expect(sql.indexOf('LEFT JOIN "products"')).toBeLessThan(sql.indexOf('LEFT JOIN "departments"'));
    expect(sql).toContain('GROUP BY CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END');
  });

  it('combines filter groups and keeps rows with no code under not_in', () => {
    const { sql } = compiled({
      filters: { op: 'and', rules: [
        { dimension: 'branch', cmp: 'not_in', values: ['9'] },
        { op: 'or', rules: [
          { dimension: 'product', property: 'brand', cmp: 'in', values: ['Acme'] },
          { dimension: 'product', cmp: 'in', values: ['P1', 'P2'] },
        ] },
      ] },
    });
    expect(sql).toContain('WHERE ((f."branch_code" IS NULL OR CAST(f."branch_code" AS VARCHAR) NOT IN (\'9\')) AND (CAST("d_product"."brand" AS VARCHAR) IN (\'Acme\') OR CAST(f."product_code" AS VARCHAR) IN (\'P1\', \'P2\')))');
  });

  it('keeps a quote in a selected value inside its literal', () => {
    expect(compiled({ path: [{ dimension: 'branch', selected: ["x' OR 1=1 --"] }] }).sql).toContain("IN ('x'' OR 1=1 --')");
  });

  it('writes a ? for each typed value and returns the values beside the statement', () => {
    const out = unwritten({ group_by: 'product', path: [{ dimension: 'branch', selected: ["x' OR 1=1 --", 'Home/Garden'] }], keyword: "koala's 50%" });
    expect(out.sql).not.toMatch(/Garden|koala|1=1/);
    expect(out.sql.match(/\?/g)).toHaveLength(out.params.length);
    expect(new Set(out.params)).toEqual(new Set(["x' OR 1=1 --", 'Home/Garden', "%koala's 50\\%%"]));
    const sql = inlineParams(out.sql, out.params);
    expect(sql).toContain("IN ('x'' OR 1=1 --', 'Home/Garden')");
    expect(sql).toContain("ILIKE '%koala''s 50\\%%' ESCAPE '\\'");
  });

  it('returns no values for a view with nothing typed', () => {
    const out = unwritten();
    expect(out.params).toEqual([]);
    expect(out.sql).not.toContain('?');
  });

  it('returns a typed value whole, whatever characters it holds', () => {
    const odd = ['a\u0001b\u0002c\u0003d', '\u00031', '?'];
    const out = unwritten({ path: [{ dimension: 'product', selected: odd }] });
    expect(new Set(out.params)).toEqual(new Set(odd));
    expect(out.sql).not.toMatch(/[\u0001-\u0003]/);
    expect(out.sql.match(/\?/g)).toHaveLength(out.params.length);
  });

  it('writes values into a statement, leaving a ? in a literal or a quoted name alone', () => {
    expect(inlineParams('SELECT \'?\' AS "a?b" FROM "t" WHERE x = ? AND y IN (?, ?)', ["it's", 'b', 'c?']))
      .toBe('SELECT \'?\' AS "a?b" FROM "t" WHERE x = \'it\'\'s\' AND y IN (\'b\', \'c?\')');
    expect(() => inlineParams('SELECT ?', [])).toThrow('bad_params');
    expect(() => inlineParams('SELECT ?', ['a', 'b'])).toThrow('bad_params');
  });

  it('looks for text anywhere in a code or a property, whatever its case', () => {
    const view = {
      filters: { op: 'or', rules: [
        { dimension: 'product', cmp: 'contains', values: ['mug'] },
        { dimension: 'product', property: 'name', cmp: 'contains', values: ['mug', '50%'] },
      ] },
    };
    expect(compiled(view).sql).toContain(
      'WHERE ((CAST(f."product_code" AS VARCHAR) ILIKE \'%mug%\' ESCAPE \'\\\') OR '
        + '(CAST("d_product"."name" AS VARCHAR) ILIKE \'%mug%\' ESCAPE \'\\\' OR CAST("d_product"."name" AS VARCHAR) ILIKE \'%50\\%%\' ESCAPE \'\\\'))',
    );
    const out = unwritten(view);
    expect(out.params).toEqual(['%mug%', '%mug%', '%50\\%%']);
    expect(out.sql).not.toContain('mug');
  });

  it('keeps rows with no value under not_contains', () => {
    const { sql } = compiled({ filters: { op: 'and', rules: [{ dimension: 'branch', cmp: 'not_contains', values: ['x'] }] } });
    expect(sql).toContain('WHERE ((f."branch_code" IS NULL OR NOT (CAST(f."branch_code" AS VARCHAR) ILIKE \'%x%\' ESCAPE \'\\\')))');
  });

  it('takes a contains rule on a data point and on a member list', () => {
    const rule = { dimension: 'product', property: 'name', cmp: 'contains', values: ['mug'] };
    const found = '(CAST("d_product"."name" AS VARCHAR) ILIKE \'%mug%\' ESCAPE \'\\\')';
    expect(compiled({ mode: 'custom', custom_columns: [{ key: 'mugs', point: { measure: 'sales', where: rule } }] }).sql)
      .toContain(`FILTER (WHERE f."__w1" AND ${found})`);
    expect(compiled({ group_by: 'product', options: { activity: 'all' }, filters: { op: 'and', rules: [rule] } }).sql)
      .toContain('(CAST("mb"."name" AS VARCHAR) ILIKE \'%mug%\' ESCAPE \'\\\')');
  });

  it.each([
    [{ dimension: 'product', cmp: 'contains', values: [] }, 'empty_selection'],
    [{ dimension: 'product', cmp: 'contains', values: [''] }, 'empty_selection'],
    [{ dimension: 'product', cmp: 'contains', values: ['k'.repeat(201)] }, 'keyword_too_long'],
    [{ dimension: 'product', cmp: 'starts', values: ['k'] }, 'empty_filter'],
    [{ dimension: 'customer', cmp: 'contains', values: ['k'] }, 'dimension_not_on_stream'],
  ])('refuses the rule %j with %s', (rule, reason) => {
    expect(refusal({ filters: { op: 'and', rules: [rule] } })).toBe(reason);
  });

  it('ignores an empty top-level filter', () => {
    expect(compiled({ filters: { op: 'and', rules: [] } }).sql).toBe(compiled().sql);
  });
});

describe('compileView refusals', () => {
  it.each([
    [{ mode: 'pivot' }, 'mode_unsupported'],
    [{ mode: 'matrix' }, 'bad_across'],
    [{ mode: 'matrix', across: { dimension: 'branch' } }, 'bad_across'],
    [{ mode: 'matrix', across: { dimension: 'product', order: 'random' } }, 'bad_across'],
    [{ mode: 'matrix', across: { dimension: 'product', limit: 0 } }, 'bad_across'],
    [{ mode: 'matrix', across: { dimension: 'customer' } }, 'dimension_not_on_stream'],
    [{ mode: 'matrix', across: { dimension: 'nope' } }, 'unknown_dimension'],
    [{ mode: 'matrix', across: { dimension: 'product' }, limit: 0 }, 'bad_paging'],
    [{ mode: 'matrix', across: { dimension: 'product', limit: 2000 } }, 'bad_paging'],
    [{ mode: 'matrix', across: { dimension: 'product' }, options: { activity: 'all' } }, 'option_unsupported'],
    [{ mode: 'matrix', across: { dimension: 'product' }, sort: { by: 'period.1.sales', dir: 'asc' } }, 'bad_sort'],
    [{ mode: 'stream', measures: ['sales', 'ordered'] }, 'dimension_not_on_stream'],
    [{ mode: 'stream', group_by: 'product', options: { activity: 'all' } }, 'option_unsupported'],
    [{ mode: 'stream', group_by: 'product', sort: { by: 'period.1.sales', dir: 'asc' } }, 'bad_sort'],
    // A measure of the orders stream is read there, and orders has no branch to group by.
    [{ measures: ['fill'] }, 'dimension_not_on_stream'],
    [{ mode: 'variance', compare: 'last_decade' }, 'option_unsupported'],
    [{ sort: { by: 'variance.sales', dir: 'asc' } }, 'bad_sort'],
    [{ stream: 'nope' }, 'unknown_stream'],
    [{ measures: [] }, 'no_measures'],
    [{ measures: ['sales', 'sales'] }, 'duplicate_measure'],
    [{ measures: ['nope'] }, 'unknown_measure'],
    [{ mode: 'transaction', measures: ['soh'] }, 'snapshot_measure_unsupported'],
    [{ measures: ['ordered'] }, 'dimension_not_on_stream'],
    [{ group_by: 'customer' }, 'dimension_not_on_stream'],
    [{ group_by: 'nope' }, 'unknown_dimension'],
    [{ properties: ['colour'] }, 'unknown_property'],
    [{ properties: ['name'] }, 'unknown_property'],
    [{ path: [{ dimension: 'branch', selected: [] }] }, 'empty_selection'],
    [{ filters: { op: 'or', rules: [{ dimension: 'branch', cmp: 'in', values: ['1'] }, { measure: 'sales', cmp: '<', value: 1 }] } }, 'measure_filter_unsupported'],
    [{ filters: { op: 'and', rules: [{ op: 'or', rules: [{ dimension: 'branch', cmp: 'in', values: ['1'] }, { measure: 'sales', cmp: '<', value: 1 }] }] } }, 'measure_filter_unsupported'],
    [{ filters: { op: 'and', rules: [{ measure: 'sales', cmp: 'like', value: 1 }] } }, 'measure_filter_unsupported'],
    [{ filters: { op: 'and', rules: [{ measure: 'sales', of: 'variance', cmp: '<', value: 1 }] } }, 'measure_filter_unsupported'],
    [{ filters: { op: 'and', rules: [{ measure: 'sales', cmp: '<', value: Number.NaN }] } }, 'bad_number'],
    [{ filters: { op: 'and', rules: [{ measure: 'nope', cmp: '<', value: 1 }] } }, 'unknown_measure'],
    [{ filters: { op: 'and', rules: [{ measure: 'ordered', cmp: '<', value: 1 }] } }, 'dimension_not_on_stream'],
    [{ filters: { op: 'and', rules: [{ op: 'and', rules: [{ op: 'and', rules: [{ op: 'and', rules: [{ op: 'and', rules: [{ dimension: 'branch', cmp: 'in', values: ['1'] }] }] }] }] }] } }, 'filter_too_deep'],
    [{ mode: 'transaction', options: { average_row: true } }, 'option_unsupported'],
    [{ mode: 'transaction', columns: ['nope'] }, 'unknown_column'],
    [{ mode: 'transaction', sort: { by: 'code', dir: 'asc' } }, 'bad_sort'],
    [{ mode: 'transaction', filters: { op: 'and', rules: [{ measure: 'sales', cmp: '<', value: 1 }] } }, 'measure_filter_unsupported'],
    [{ filters: { op: 'and', rules: [{ op: 'or', rules: [] }] } }, 'empty_filter'],
    [{ sort: { by: 'total.cost', dir: 'desc' } }, 'bad_sort'],
    [{ sort: { by: 'total.sales', dir: 'sideways' } }, 'bad_sort'],
    [{ limit: 5000 }, 'bad_paging'],
    [{ limit: 2000, options: { total_row: true } }, 'bad_paging'],
    [{ offset: -1 }, 'bad_paging'],
    [{ period: { named: 'nope' } }, 'unknown_period'],
    [{ options: { activity: 'sometimes' } }, 'option_unsupported'],
    [{ options: { activity: 'all' } }, 'dimension_has_no_table'],
    [{ group_by: 'product', options: { others_row: true, activity: 'all' } }, 'option_unsupported'],
    [{ keyword: 'k'.repeat(201) }, 'keyword_too_long'],
  ])('refuses %j with %s', (change, reason) => {
    expect(refusal(change)).toBe(reason);
  });

  it('refuses a statement longer than the limit it is given', () => {
    expect(refusal({}, { maxSqlChars: 100 })).toBe('sql_too_long');
  });

  it('refuses a bad today', () => {
    const out = compileView(fixtureModel(), base, { today: 'yesterday' });
    expect(out.ok ? '' : out.reason).toBe('bad_date');
  });
});

describe('compileView, variance mode', () => {
  const view = { mode: 'variance', measures: ['sales', 'gp'], group_by: 'product', options: { total_row: true } };
  const now = '"sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\'';
  const then = '"sale_date" >= DATE \'2025-11-01\' AND "sale_date" < DATE \'2025-12-01\'';

  it('reads the period and the same dates a year earlier in one pass, flagging each row', () => {
    const out = compiled(view);
    expect(out.sql).toContain(`FROM (SELECT *, (${now}) AS "__cur", (${then}) AS "__prev" FROM "sales_lines" WHERE (${now}) OR (${then})) AS f`);
    expect(out.comparison).toEqual({ from: '2025-11-01', to: '2025-12-01' });
    expect(out.months).toEqual({ from: '2025-11', to: '2026-11' });
  });

  it('sums each window under its own flag and subtracts the two columns in a later stage', () => {
    const { sql } = compiled(view);
    expect(sql).toContain('CAST(SUM(f."amount") FILTER (WHERE f."__cur") AS DOUBLE) AS "m__sales"');
    expect(sql).toContain('CAST(SUM(f."amount") FILTER (WHERE f."__prev") AS DOUBLE) AS "prev__sales"');
    expect(sql).toContain('), v AS (\nSELECT g.*, COALESCE("m__sales", 0) - COALESCE("prev__sales", 0) AS "var__sales", (COALESCE("m__sales", 0) - "prev__sales") / NULLIF(abs("prev__sales"), 0) AS "varp__sales", ');
    expect(sql).toContain('SELECT v.*, row_number() OVER (PARTITION BY "__total" ORDER BY round(COALESCE("m__sales", 0), 6) DESC, "code" ASC) AS "__rn",');
  });

  it('gives each measure four columns, the last a percent', () => {
    const out = compiled(view);
    expect(out.columns.map((c) => c.name)).toEqual([
      'code', 'm__sales', 'prev__sales', 'var__sales', 'varp__sales', 'm__gp', 'prev__gp', 'var__gp', 'varp__gp', '__total', '__rows',
    ]);
    expect(out.columns.find((c) => c.name === 'prev__sales')).toMatchObject({
      label: 'Sales Previous year', part: 'previous', period: { from: '2025-11-01', to: '2025-12-01', days: 30 },
    });
    expect(out.columns.find((c) => c.name === 'varp__gp')).toMatchObject({ format: 'percent', part: 'variance_pct' });
  });

  it('compares with the period just before when asked', () => {
    const out = compiled({ ...view, compare: 'previous_period', period: { preset: 'rolling_3' } });
    expect(out.comparison).toEqual({ from: '2026-06-01', to: '2026-09-01' });
    expect(out.columns.find((c) => c.name === 'prev__sales')?.label).toBe('Sales Previous period');
    expect(out.months).toEqual({ from: '2026-06', to: '2026-11' });
  });

  it('sorts by a variance column and filters on one', () => {
    const { sql } = compiled({
      ...view,
      sort: { by: 'variance_pct.sales', dir: 'asc' },
      filters: { op: 'and', rules: [{ measure: 'sales', of: 'variance', cmp: '<', value: 0 }] },
    });
    expect(sql).toContain('ORDER BY round(COALESCE("varp__sales", 0), 6) ASC, "code" ASC');
    expect(sql).toContain('FROM v\nWHERE "__total" = 1 OR ("var__sales" < 0)\n)');
  });

  it('lets a period longer than a year overlap the year before it', () => {
    const out = compiled({ ...view, period: { custom: { from: '2025-01-01', to: '2026-06-30' } } });
    expect(out.comparison).toEqual({ from: '2024-01-01', to: '2025-07-01' });
    expect(out.sql).not.toContain('"__b"');
  });

  it('compares with a window given as a period of its own', () => {
    const out = compiled({ ...view, compare: { period: { custom: { from: '2025-07-01', to: '2025-09-30' } } } });
    expect(out.comparison).toEqual({ from: '2025-07-01', to: '2025-10-01' });
    expect(out.sql).toContain(`(${now}) AS "__cur", ("sale_date" >= DATE '2025-07-01' AND "sale_date" < DATE '2025-10-01') AS "__prev"`);
    expect(out.columns.find((c) => c.name === 'prev__sales')).toMatchObject({
      label: 'Sales Comparison', part: 'previous', period: { from: '2025-07-01', to: '2025-10-01', days: 92 },
    });
    expect(out.months).toEqual({ from: '2025-07', to: '2026-11' });
  });

  it('reads the months of a comparison window that comes after the period', () => {
    const out = compiled({ ...view, period: { custom: { from: '2025-11-01', to: '2025-11-30' } }, compare: { period: { preset: 'current_month' } } });
    expect(out.window).toEqual({ from: '2025-11-01', to: '2025-12-01' });
    expect(out.comparison).toEqual({ from: '2026-11-01', to: '2026-12-01' });
    expect(out.months).toEqual({ from: '2025-11', to: '2026-11' });
  });

  it('compares with the same weekdays 52 weeks earlier when shifted by 364 days', () => {
    const out = compiled({ ...view, compare: { shift: { days: -364 } } });
    expect(out.comparison).toEqual({ from: '2025-11-02', to: '2025-12-02' });
    expect(out.sql).toContain(`(${now}) AS "__cur", ("sale_date" >= DATE '2025-11-02' AND "sale_date" < DATE '2025-12-02') AS "__prev"`);
    expect(out.columns.find((c) => c.name === 'prev__sales')).toMatchObject({
      label: 'Sales Comparison', part: 'previous', period: { from: '2025-11-02', to: '2025-12-02', days: 30 },
    });
  });

  it('compares with a shorter window of a saved length ending just before the period', () => {
    const out = compiled({ ...view, compare: { shift: { days: -29, length_days: 29 } } });
    expect(out.comparison).toEqual({ from: '2026-10-03', to: '2026-11-01' });
    expect(out.columns.find((c) => c.name === 'prev__sales')).toMatchObject({ period: { from: '2026-10-03', to: '2026-11-01', days: 29 } });
  });

  it('keeps a shifted comparison with the period when the period moves (10 days against the 9 before)', () => {
    const out = compiled({ ...view, period: { custom: { from: '2026-10-01', to: '2026-10-10' } }, compare: { shift: { days: -9, length_days: 9 } } });
    expect(out.window).toEqual({ from: '2026-10-01', to: '2026-10-11' });
    expect(out.comparison).toEqual({ from: '2026-09-22', to: '2026-10-01' });
    expect(out.months).toEqual({ from: '2026-09', to: '2026-10' });
  });

  it('compares the current month with the same month two years earlier (#427)', () => {
    const december = compileView(fixtureModel(), { ...base, ...view, compare: { years_back: 2 }, period: { preset: 'current_month' } } as unknown as ViewState, { today: '2026-12-10' });
    if (!december.ok) throw new Error(december.reason);
    expect(december.window).toEqual({ from: '2026-12-01', to: '2027-01-01' });
    expect(december.comparison).toEqual({ from: '2024-12-01', to: '2025-01-01' });
    expect(december.columns.find((c) => c.name === 'prev__sales')).toMatchObject({ label: 'Sales 2 years earlier', part: 'previous' });
  });

  it.each([
    ['2026-01-01', '2026-01-31', 2, { from: '2024-01-01', to: '2024-02-01' }],
    ['2026-01-10', '2026-03-05', 2, { from: '2024-01-10', to: '2024-03-06' }],
    ['2024-02-01', '2024-02-29', 1, { from: '2023-02-01', to: '2023-03-01' }],
  ])('%s to %s keeps its own dates %d years earlier across a 29 February (#427)', (from, to, years_back, comparison) => {
    expect(compiled({ ...view, period: { custom: { from, to } }, compare: { years_back } }).comparison).toEqual(comparison);
  });

  it.each([
    ['2024-02-01', '2024-02-28', 2, { from: '2022-02-01', to: '2022-03-01' }],
    ['2024-02-28', '2024-02-28', 2, { from: '2022-02-28', to: '2022-03-01' }],
    ['2024-02-28', '2024-02-28', 1, { from: '2023-02-28', to: '2023-03-01' }],
    ['2024-02-01', '2024-02-28', 4, { from: '2020-02-01', to: '2020-02-29' }],
    ['2024-02-29', '2024-02-29', 2, { from: '2022-02-28', to: '2022-03-01' }],
    ['2026-02-01', '2026-02-28', 2, { from: '2024-02-01', to: '2024-03-01' }],
  ])('%s to %s keeps its 28 February %d years earlier (#427)', (from, to, years_back, comparison) => {
    expect(compiled({ ...view, period: { custom: { from, to } }, compare: { years_back } }).comparison).toEqual(comparison);
  });

  it('the previous year of 28 February in a leap year is 28 February (#427)', () => {
    expect(compiled({ ...view, period: { custom: { from: '2024-02-28', to: '2024-02-28' } }, compare: 'previous_year' }).comparison).toEqual({ from: '2023-02-28', to: '2023-03-01' });
  });

  it('one year back is previous_year, label and all (#427)', () => {
    const one = compiled({ ...view, compare: { years_back: 1 } });
    const named = compiled({ ...view, compare: 'previous_year' });
    expect([one.sql, one.columns, one.months]).toEqual([named.sql, named.columns, named.months]);
  });

  it.each([
    [{ compare: { years_back: 0 } }, 'option_unsupported'],
    [{ compare: { years_back: 1.5 } }, 'option_unsupported'],
    [{ compare: { years_back: '2' } }, 'option_unsupported'],
    [{ compare: { years_back: 101 } }, 'option_unsupported'],
    [{ compare: { years_back: 2, period: { preset: 'current_month' } } }, 'option_unsupported'],
    [{ compare: { years_back: 2, shift: { days: -364 } } }, 'option_unsupported'],
    [{ compare: {} }, 'option_unsupported'],
    [{ compare: { period: 'last year' } }, 'option_unsupported'],
    [{ compare: { period: { named: 'nope' } } }, 'unknown_period'],
    [{ compare: { period: { custom: { from: '2025-02-30', to: '2025-03-01' } } } }, 'bad_date'],
    [{ compare: { shift: {} } }, 'option_unsupported'],
    [{ compare: { shift: { days: 1.5 } } }, 'option_unsupported'],
    [{ compare: { shift: { days: '-364' } } }, 'option_unsupported'],
    [{ compare: { shift: { days: -1e9 } } }, 'option_unsupported'],
    [{ compare: { shift: { days: -9, length_days: 0 } } }, 'option_unsupported'],
    [{ compare: { shift: { days: -9, length_days: 2.5 } } }, 'option_unsupported'],
    [{ compare: { shift: { days: -364 }, period: { preset: 'current_month' } } }, 'option_unsupported'],
  ])('refuses the comparison %j with %s', (change, reason) => {
    expect(refusal({ ...view, ...change })).toBe(reason);
  });
});

describe('compileView, filters on a measure', () => {
  it('drops rows after grouping and never the total row', () => {
    const { sql } = compiled({ options: { total_row: true }, filters: { op: 'and', rules: [{ measure: 'sales', cmp: '>=', value: 1000 }] } });
    expect(sql).toContain('FROM g\nWHERE "__total" = 1 OR ("m__sales" >= 1000)\n)');
  });

  it('computes a measure the view does not show, and leaves it out of the result', () => {
    const out = compiled({ filters: { op: 'and', rules: [{ measure: 'gp', cmp: '<', value: 0.2 }] } });
    expect(out.sql).toContain(' AS "m__gp", 0 AS "__total"');
    expect(out.sql).toContain('SELECT * EXCLUDE ("__rn", "m__gp") FROM r');
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'm__sales', '__total', '__rows']);
  });

  it('splits a mixed "and" into a condition on fact rows and one on grouped rows', () => {
    const { sql } = compiled({ filters: { op: 'and', rules: [
      { dimension: 'branch', cmp: 'in', values: ['1'] },
      { op: 'or', rules: [{ measure: 'sales', cmp: '>', value: 500 }, { measure: 'qty', cmp: '=', value: 0 }] },
    ] } });
    expect(sql).toContain('WHERE (CAST(f."branch_code" AS VARCHAR) IN (\'1\'))\nGROUP BY f."branch_code"');
    expect(sql).toContain('WHERE "__total" = 1 OR (("m__sales" > 500 OR "m__qty" = 0))');
    expect(sql).toContain('SELECT * EXCLUDE ("__rn", "m__qty") FROM r');
  });
});

describe('compileView, transaction mode', () => {
  const view = { mode: 'transaction', measures: ['sales', 'lines'], path: [{ dimension: 'branch', selected: ['1'] }] };

  it('lists the fact rows, newest first, in an order that is the same on every page', () => {
    const out = compiled(view);
    expect(out.sql).toBe([
      'WITH g AS (',
      'SELECT CAST(CAST(f."sale_date" AS DATE) AS VARCHAR) AS "date", f."product_code" AS "dim__product", f."branch_code" AS "dim__branch", f."doc_no" AS "col__doc", CAST(f."amount" AS DOUBLE) AS "m__sales", CAST(1 AS DOUBLE) AS "m__lines"',
      'FROM (SELECT * FROM "sales_lines" WHERE "sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\') AS f',
      'WHERE CAST(f."branch_code" AS VARCHAR) IN (\'1\')',
      '), r AS (',
      'SELECT g.*, row_number() OVER (ORDER BY "date" DESC NULLS LAST, "dim__product" ASC, "dim__branch" ASC, "col__doc" ASC, "m__sales" ASC, "m__lines" ASC) AS "__rn",',
      'CAST(count(*) OVER () AS INTEGER) AS "__rows"',
      'FROM g',
      ')',
      'SELECT * EXCLUDE ("__rn") FROM r',
      'WHERE "__rn" > 0 AND "__rn" <= 200',
      'ORDER BY "__rn" ASC',
    ].join('\n'));
    expect(out.columns.map((c) => `${c.kind}:${c.name}`)).toEqual([
      'date:date', 'dimension:dim__product', 'dimension:dim__branch', 'column:col__doc', 'measure:m__sales', 'measure:m__lines', 'meta:__rows',
    ]);
  });

  it('works a formula out on each row from that row\'s own values', () => {
    expect(compiled({ ...view, measures: ['gp'] }).sql).toContain('/ NULLIF((f."amount"), 0)) AS DOUBLE) AS "m__gp"');
  });

  it('lists only the extra columns it is asked for', () => {
    const out = compiled({ ...view, columns: [] });
    expect(out.sql).not.toContain('"col__doc"');
    expect(out.columns.some((c) => c.kind === 'column')).toBe(false);
  });

  it('sorts by a dimension and pages', () => {
    const { sql } = compiled({ ...view, sort: { by: 'dimension.product', dir: 'asc' }, limit: 50, offset: 100 });
    expect(sql).toContain('ORDER BY "dim__product" ASC NULLS LAST, "date" ASC, "dim__branch" ASC');
    expect(sql).toContain('WHERE "__rn" > 100 AND "__rn" <= 150');
  });

  it('filters through a lookup table like any other mode', () => {
    const { sql } = compiled({ ...view, path: [{ dimension: 'department', selected: ['010'] }] });
    expect(sql).toContain('LEFT JOIN "products" AS "d_product" ON "d_product"."code" = f."product_code"');
    expect(sql).toContain('WHERE CAST("d_product"."dept" AS VARCHAR) IN (\'010\')');
  });
});

describe('compileView, the activity option', () => {
  const view = { group_by: 'product', properties: ['name'], measures: ['sales', 'lines'] };

  it('joins the filtered fact rows to the dimension\'s own table and keeps both sides under "all"', () => {
    const { sql } = compiled({ ...view, options: { activity: 'all', total_row: true }, path: [{ dimension: 'branch', selected: ['1'] }] });
    expect(sql).toContain([
      'FROM "products" AS "mb"',
      'FULL JOIN (',
      'SELECT f.*, f."product_code" AS "__code", 1 AS "__in"',
      'FROM (SELECT * FROM "sales_lines" WHERE "sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\') AS f',
      'WHERE CAST(f."branch_code" AS VARCHAR) IN (\'1\')',
      ') AS f ON f."__code" = "mb"."code"',
      'GROUP BY GROUPING SETS ((COALESCE("mb"."code", f."__code")), ())',
    ].join('\n'));
    expect(sql).toContain('SELECT COALESCE("mb"."code", f."__code") AS "code", CASE WHEN GROUPING(COALESCE("mb"."code", f."__code")) = 0 THEN any_value("mb"."name") END AS "prop__name"');
  });

  it('does not count the row a member with no fact rows has in the join', () => {
    expect(compiled({ ...view, options: { activity: 'all' } }).sql).toContain('CAST(COUNT(f."__in") AS DOUBLE) AS "m__lines"');
    expect(compiled(view).sql).toContain('CAST(COUNT(*) AS DOUBLE) AS "m__lines"');
  });

  it('lists only the members no fact row matched under "without", with no total row', () => {
    const { sql } = compiled({ ...view, options: { activity: 'without', total_row: true } });
    expect(sql).toContain('LEFT JOIN (');
    expect(sql).toContain('GROUP BY COALESCE("mb"."code", f."__code")\nHAVING COUNT(f."__in") = 0\n), r AS (');
    expect(sql).toContain('0 AS "__total"');
  });

  it('narrows the member list by the keyword and by the filters the member\'s table can answer', () => {
    const { sql } = compiled({
      ...view,
      options: { activity: 'without' },
      keyword: 'mug',
      filters: { op: 'and', rules: [
        { dimension: 'department', property: 'name', cmp: 'in', values: ['Gifts'] },
        { dimension: 'branch', cmp: 'in', values: ['1'] },
      ] },
    });
    expect(sql).toContain('LEFT JOIN "departments" AS "mb_department" ON "mb_department"."code" = "mb"."dept"');
    expect(sql).toContain('WHERE f."__in" IS NOT NULL OR ((CAST("mb_department"."name" AS VARCHAR) IN (\'Gifts\')) AND (CAST("mb"."code" AS VARCHAR) ILIKE \'%mug%\' ESCAPE \'\\\' OR "mb"."name" ILIKE \'%mug%\' ESCAPE \'\\\'))');
  });

  it('leaves the member list open when an "or" holds a rule the member\'s table cannot answer', () => {
    const { sql } = compiled({ ...view, options: { activity: 'all' }, filters: { op: 'or', rules: [
      { dimension: 'product', property: 'brand', cmp: 'in', values: ['Acme'] },
      { dimension: 'branch', cmp: 'in', values: ['1'] },
    ] } });
    expect(sql).not.toContain('"__in" IS NOT NULL OR');
  });
});

describe('compileView, snapshot measures', () => {
  it('reads the latest day of the period, found before any filter narrows the rows', () => {
    const { sql } = compiled({ measures: ['soh', 'sales'], path: [{ dimension: 'branch', selected: ['1'] }] });
    expect(sql).toContain('CAST(SUM(f."qty") FILTER (WHERE f."__lastw") AS DOUBLE) AS "m__soh"');
    expect(sql).toContain('FROM (SELECT *, ("sale_date" = (SELECT MAX("sale_date") FROM "sales_lines" WHERE "sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\')) AS "__lastw" FROM "sales_lines" WHERE "sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\') AS f');
    expect(sql).toContain('CAST(SUM(f."amount") AS DOUBLE) AS "m__sales"');
  });

  it('reads the latest day of each period column', () => {
    const { sql } = compiled({ mode: 'period', measures: ['soh'], period: { preset: 'rolling_3' } });
    expect(sql).toContain('CAST(SUM(f."qty") FILTER (WHERE f."__b" = 2 AND f."__last") AS DOUBLE) AS "b2__soh"');
    const months = 'CASE WHEN "sale_date" < DATE \'2026-10-01\' THEN 1 WHEN "sale_date" < DATE \'2026-11-01\' THEN 2 WHEN "sale_date" < DATE \'2026-12-01\' THEN 3 END';
    const within = '"sale_date" >= DATE \'2026-09-01\' AND "sale_date" < DATE \'2026-12-01\'';
    const day = `SELECT MAX("sale_date") FROM "sales_lines" WHERE ${within}`;
    expect(sql).toContain(`FROM (SELECT *, ${months} AS "__b", ("sale_date" IN (${day} GROUP BY ${months})) AS "__last", ("sale_date" = (${day})) AS "__lastw" FROM "sales_lines" WHERE ${within}) AS f`);
  });

  it('reads the latest day of each window in a variance', () => {
    const { sql } = compiled({ mode: 'variance', measures: ['soh'] });
    const cur = '"sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\'';
    const prev = '"sale_date" >= DATE \'2025-11-01\' AND "sale_date" < DATE \'2025-12-01\'';
    const day = (within: string): string => `(SELECT MAX("sale_date") FROM "sales_lines" WHERE ${within})`;
    expect(sql).toContain(`("sale_date" = ${day(cur)}) AS "__lastc", ("sale_date" = ${day(prev)}) AS "__lastp" FROM "sales_lines" WHERE (${cur}) OR (${prev})) AS f`);
    expect(sql).toContain('CAST(SUM(f."qty") FILTER (WHERE f."__lastp") AS DOUBLE) AS "prev__soh"');
  });

  it('looks for each window\'s latest day among its own rows when the two overlap', () => {
    const { sql } = compiled({
      mode: 'variance', measures: ['soh'],
      period: { custom: { from: '2026-10-01', to: '2026-11-30' } },
      compare: { period: { custom: { from: '2026-09-01', to: '2026-10-31' } } },
    });
    const earlier = '"sale_date" >= DATE \'2026-09-01\' AND "sale_date" < DATE \'2026-11-01\'';
    expect(sql).toContain(`("sale_date" = (SELECT MAX("sale_date") FROM "sales_lines" WHERE ${earlier})) AS "__lastp"`);
  });

  it('adds nothing to a view with no snapshot measure', () => {
    expect(compiled().sql).not.toContain('__lastw');
  });
});

describe('compileView, stream mode', () => {
  const streams = { mode: 'stream', group_by: 'product', measures: ['sales', 'ordered'] };
  const NOVEMBER = '>= DATE \'2026-11-01\' AND';

  it('groups each stream in its own stage and folds them to one row per member', () => {
    const out = compiled({ ...streams, properties: ['name'], options: { total_row: true } });
    expect(out.sql).toBe([
      'WITH s1 AS (',
      'SELECT f."product_code" AS "code", CASE WHEN GROUPING(f."product_code") = 0 THEN any_value("d_product"."name") END AS "prop__name", SUM(f."amount") AS "a__sales", CAST(GROUPING(f."product_code") AS INTEGER) AS "__total"',
      'FROM (SELECT * FROM "sales_lines" WHERE "sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\') AS f',
      'LEFT JOIN "products" AS "d_product" ON "d_product"."code" = f."product_code"',
      'GROUP BY GROUPING SETS ((f."product_code"), ())',
      '), s2 AS (',
      'SELECT f."product_code" AS "code", CASE WHEN GROUPING(f."product_code") = 0 THEN any_value("d_product"."name") END AS "prop__name", SUM(f."amount") AS "a__ordered", CAST(GROUPING(f."product_code") AS INTEGER) AS "__total"',
      'FROM (SELECT * FROM "order_lines" WHERE "order_date" >= DATE \'2026-11-01\' AND "order_date" < DATE \'2026-12-01\') AS f',
      'LEFT JOIN "products" AS "d_product" ON "d_product"."code" = f."product_code"',
      'GROUP BY GROUPING SETS ((f."product_code"), ())',
      '), g AS (',
      'SELECT "code", any_value("prop__name") AS "prop__name", CAST(any_value("a__sales") AS DOUBLE) AS "m__sales", CAST(any_value("a__ordered") AS DOUBLE) AS "m__ordered", "__total"',
      'FROM (SELECT * FROM s1 UNION ALL BY NAME SELECT * FROM s2) AS u',
      'GROUP BY "code", "__total"',
      '), r AS (',
      'SELECT g.*, row_number() OVER (PARTITION BY "__total" ORDER BY round(COALESCE("m__sales", 0), 6) DESC, "code" ASC) AS "__rn",',
      'CAST(sum(CASE WHEN "__total" = 0 THEN 1 ELSE 0 END) OVER () AS INTEGER) AS "__rows"',
      'FROM g',
      ')',
      'SELECT * EXCLUDE ("__rn") FROM r',
      'WHERE "__total" = 1 OR ("__rn" > 0 AND "__rn" <= 200)',
      'ORDER BY "__total" DESC, "__rn" ASC',
    ].join('\n'));
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'prop__name', 'm__sales', 'm__ordered', '__total', '__rows']);
    expect(out.streams).toEqual(['sales', 'orders']);
    expect(out.months).toEqual({ from: '2026-11', to: '2026-11' });
  });

  it('works a formula out from the folded sums of two streams', () => {
    const { sql } = compiled({ ...streams, measures: ['fill'] });
    expect(sql).toContain('CAST(((any_value("a__sales")) / NULLIF((any_value("a__ordered")), 0)) AS DOUBLE) AS "m__fill", "__total"');
    expect(sql).toContain('SUM(f."amount") AS "a__sales", 0 AS "__total"');
    expect(sql).toContain('SUM(f."amount") AS "a__ordered", 0 AS "__total"');
  });

  it('writes each sum once, however many formulas read it', () => {
    const { sql } = compiled({ ...streams, measures: ['gp', 'profit', 'sales', 'ordered'] });
    expect(sql).toContain('SELECT f."product_code" AS "code", SUM(f."amount") AS "a__sales", SUM(f."cost") AS "a__cost", 0 AS "__total"');
  });

  it('applies the drill path to every stream', () => {
    const { sql } = compiled({ ...streams, path: [{ dimension: 'product', selected: ['P1'] }] });
    expect(sql.split('WHERE CAST(f."product_code" AS VARCHAR) IN (\'P1\')\nGROUP BY f."product_code"')).toHaveLength(3);
  });

  it('reads a snapshot measure on its own stream\'s latest day', () => {
    const { sql } = compiled({ ...streams, measures: ['soh', 'ordered'] });
    expect(sql).toContain('SUM(f."qty") FILTER (WHERE f."__lastw") AS "a__soh"');
    expect(sql).toContain(`FROM (SELECT *, ("sale_date" = (SELECT MAX("sale_date") FROM "sales_lines" WHERE "sale_date" ${NOVEMBER}`);
    expect(sql).toContain(`FROM (SELECT * FROM "order_lines" WHERE "order_date" ${NOVEMBER}`);
  });

  it('filters on a measure of another stream without showing it', () => {
    const out = compiled({ ...streams, measures: ['sales'], filters: { op: 'and', rules: [{ measure: 'ordered', cmp: '>', value: 0 }] } });
    expect(out.sql).toContain('), s2 AS (');
    expect(out.sql).toContain('CAST(any_value("a__ordered") AS DOUBLE) AS "m__ordered", "__total"');
    expect(out.sql).toContain('FROM g\nWHERE "__total" = 1 OR ("m__ordered" > 0)\n)');
    expect(out.sql).toContain('SELECT * EXCLUDE ("__rn", "m__ordered") FROM r');
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'm__sales', '__total', '__rows']);
  });

  it('always reads the view\'s own stream, and no other one its measures do not need', () => {
    const one = compiled({ ...streams, group_by: 'branch', measures: ['sales'] });
    expect(one.sql).toContain('FROM (SELECT * FROM s1) AS u');
    expect(one.sql).not.toContain('s2 AS (');
    expect(one.streams).toEqual(['sales']);
    const other = compiled({ ...streams, measures: ['ordered'] });
    expect(other.sql).toContain('SELECT f."product_code" AS "code", 0 AS "__total"\nFROM (SELECT * FROM "sales_lines"');
    expect(other.streams).toEqual(['sales', 'orders']);
  });

  it('sorts by a property', () => {
    const { sql } = compiled({ ...streams, properties: ['name'], sort: { by: 'property.name', dir: 'asc' } });
    expect(sql).toContain('ORDER BY "prop__name" ASC NULLS LAST, "code" ASC');
  });
});

describe('compileView, a period or variance view with a measure of another stream', () => {
  const periods = { mode: 'period', group_by: 'product', measures: ['sales', 'ordered'], period: { preset: 'rolling_3' } };
  const variance = { mode: 'variance', group_by: 'product', measures: ['sales', 'ordered'] };
  const BUCKET = (date: string) => `CASE WHEN "${date}" < DATE '2026-10-01' THEN 1 WHEN "${date}" < DATE '2026-11-01' THEN 2 WHEN "${date}" < DATE '2026-12-01' THEN 3 END`;
  const QUARTER = (date: string) => `"${date}" >= DATE '2026-09-01' AND "${date}" < DATE '2026-12-01'`;
  const NOW = (date: string) => `"${date}" >= DATE '2026-11-01' AND "${date}" < DATE '2026-12-01'`;
  const YEAR_AGO = (date: string) => `"${date}" >= DATE '2025-11-01' AND "${date}" < DATE '2025-12-01'`;

  it('groups each stream by period in its own stage and sets the periods side by side', () => {
    const out = compiled(periods);
    expect(out.sql).toBe([
      'WITH s1 AS (',
      'SELECT f."product_code" AS "code", SUM(f."amount") FILTER (WHERE f."__b" = 1) AS "a1__sales", SUM(f."amount") FILTER (WHERE f."__b" = 2) AS "a2__sales", SUM(f."amount") FILTER (WHERE f."__b" = 3) AS "a3__sales", SUM(f."amount") AS "a__sales", 0 AS "__total"',
      `FROM (SELECT *, ${BUCKET('sale_date')} AS "__b" FROM "sales_lines" WHERE ${QUARTER('sale_date')}) AS f`,
      'GROUP BY f."product_code"',
      '), s2 AS (',
      'SELECT f."product_code" AS "code", SUM(f."amount") FILTER (WHERE f."__b" = 1) AS "a1__ordered", SUM(f."amount") FILTER (WHERE f."__b" = 2) AS "a2__ordered", SUM(f."amount") FILTER (WHERE f."__b" = 3) AS "a3__ordered", SUM(f."amount") AS "a__ordered", 0 AS "__total"',
      `FROM (SELECT *, ${BUCKET('order_date')} AS "__b" FROM "order_lines" WHERE ${QUARTER('order_date')}) AS f`,
      'GROUP BY f."product_code"',
      '), g AS (',
      'SELECT "code", CAST(any_value("a1__sales") AS DOUBLE) AS "b1__sales", CAST(any_value("a2__sales") AS DOUBLE) AS "b2__sales", CAST(any_value("a3__sales") AS DOUBLE) AS "b3__sales", CAST(any_value("a__sales") AS DOUBLE) AS "m__sales", CAST(any_value("a1__ordered") AS DOUBLE) AS "b1__ordered", CAST(any_value("a2__ordered") AS DOUBLE) AS "b2__ordered", CAST(any_value("a3__ordered") AS DOUBLE) AS "b3__ordered", CAST(any_value("a__ordered") AS DOUBLE) AS "m__ordered", "__total"',
      'FROM (SELECT * FROM s1 UNION ALL BY NAME SELECT * FROM s2) AS u',
      'GROUP BY "code", "__total"',
      '), r AS (',
      'SELECT g.*, row_number() OVER (PARTITION BY "__total" ORDER BY round(COALESCE("m__sales", 0), 6) DESC, "code" ASC) AS "__rn",',
      'CAST(sum(CASE WHEN "__total" = 0 THEN 1 ELSE 0 END) OVER () AS INTEGER) AS "__rows"',
      'FROM g',
      ')',
      'SELECT * EXCLUDE ("__rn") FROM r',
      'WHERE "__total" = 1 OR ("__rn" > 0 AND "__rn" <= 200)',
      'ORDER BY "__total" DESC, "__rn" ASC',
    ].join('\n'));
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'b1__sales', 'b2__sales', 'b3__sales', 'm__sales', 'b1__ordered', 'b2__ordered', 'b3__ordered', 'm__ordered', '__total', '__rows']);
    expect(out.columns.find((c) => c.name === 'b2__ordered')).toMatchObject({ kind: 'measure', measure: 'ordered', label: 'Ordered Oct 2026', period: { from: '2026-10-01', to: '2026-11-01' } });
    expect(out.columns.find((c) => c.name === 'm__ordered')).toMatchObject({ label: 'Ordered Total', period: null });
    expect(out.buckets.map((b) => b.from)).toEqual(['2026-09-01', '2026-10-01', '2026-11-01']);
    expect(out.streams).toEqual(['sales', 'orders']);
    expect(out.months).toEqual({ from: '2026-09', to: '2026-11' });
    // Asking for the wide shape changes nothing: this is the wide shape.
    expect(compiled(periods, { periodShape: 'wide' }).sql).toBe(out.sql);
  });

  it('works a formula out for each period from the folded sums, with that period\'s own days', () => {
    const fill = compiled({ ...periods, measures: ['fill'] });
    expect(fill.sql).toContain('CAST(((any_value("a2__sales")) / NULLIF((any_value("a2__ordered")), 0)) AS DOUBLE) AS "b2__fill"');
    expect(fill.sql).toContain('CAST(((any_value("a__sales")) / NULLIF((any_value("a__ordered")), 0)) AS DOUBLE) AS "m__fill", "__total"');
    const daily = compiled({ ...periods, measures: ['daily', 'ordered'] });
    expect(daily.sql).toContain('CAST(((any_value("a1__sales")) / NULLIF(30, 0)) AS DOUBLE) AS "b1__daily"');
    expect(daily.sql).toContain('CAST(((any_value("a__sales")) / NULLIF(91, 0)) AS DOUBLE) AS "m__daily"');
  });

  it('shows the newest period first when the view asks', () => {
    const out = compiled({ ...periods, options: { reverse_periods: true } });
    expect(out.columns.map((c) => c.name).slice(1, 5)).toEqual(['b3__sales', 'b2__sales', 'b1__sales', 'm__sales']);
  });

  it('reads a variance of two streams, each stream on its own dates', () => {
    const out = compiled(variance);
    expect(out.sql).toBe([
      'WITH s1 AS (',
      'SELECT f."product_code" AS "code", SUM(f."amount") FILTER (WHERE f."__cur") AS "a__sales", SUM(f."amount") FILTER (WHERE f."__prev") AS "ap__sales", 0 AS "__total"',
      `FROM (SELECT *, (${NOW('sale_date')}) AS "__cur", (${YEAR_AGO('sale_date')}) AS "__prev" FROM "sales_lines" WHERE (${NOW('sale_date')}) OR (${YEAR_AGO('sale_date')})) AS f`,
      'GROUP BY f."product_code"',
      '), s2 AS (',
      'SELECT f."product_code" AS "code", SUM(f."amount") FILTER (WHERE f."__cur") AS "a__ordered", SUM(f."amount") FILTER (WHERE f."__prev") AS "ap__ordered", 0 AS "__total"',
      `FROM (SELECT *, (${NOW('order_date')}) AS "__cur", (${YEAR_AGO('order_date')}) AS "__prev" FROM "order_lines" WHERE (${NOW('order_date')}) OR (${YEAR_AGO('order_date')})) AS f`,
      'GROUP BY f."product_code"',
      '), g AS (',
      'SELECT "code", CAST(any_value("a__sales") AS DOUBLE) AS "m__sales", CAST(any_value("ap__sales") AS DOUBLE) AS "prev__sales", CAST(any_value("a__ordered") AS DOUBLE) AS "m__ordered", CAST(any_value("ap__ordered") AS DOUBLE) AS "prev__ordered", "__total"',
      'FROM (SELECT * FROM s1 UNION ALL BY NAME SELECT * FROM s2) AS u',
      'GROUP BY "code", "__total"',
      '), v AS (',
      'SELECT g.*, COALESCE("m__sales", 0) - COALESCE("prev__sales", 0) AS "var__sales", (COALESCE("m__sales", 0) - "prev__sales") / NULLIF(abs("prev__sales"), 0) AS "varp__sales", COALESCE("m__ordered", 0) - COALESCE("prev__ordered", 0) AS "var__ordered", (COALESCE("m__ordered", 0) - "prev__ordered") / NULLIF(abs("prev__ordered"), 0) AS "varp__ordered"',
      'FROM g',
      '), r AS (',
      'SELECT v.*, row_number() OVER (PARTITION BY "__total" ORDER BY round(COALESCE("m__sales", 0), 6) DESC, "code" ASC) AS "__rn",',
      'CAST(sum(CASE WHEN "__total" = 0 THEN 1 ELSE 0 END) OVER () AS INTEGER) AS "__rows"',
      'FROM v',
      ')',
      'SELECT * EXCLUDE ("__rn") FROM r',
      'WHERE "__total" = 1 OR ("__rn" > 0 AND "__rn" <= 200)',
      'ORDER BY "__total" DESC, "__rn" ASC',
    ].join('\n'));
    expect(out.columns.filter((c) => c.measure === 'ordered').map((c) => [c.name, c.label, c.part, c.format])).toEqual([
      ['m__ordered', 'Ordered', 'current', 'number'],
      ['prev__ordered', 'Ordered Previous year', 'previous', 'number'],
      ['var__ordered', 'Ordered Variance', 'variance', 'number'],
      ['varp__ordered', 'Ordered Variance %', 'variance_pct', 'percent'],
    ]);
    expect(out.comparison).toEqual({ from: '2025-11-01', to: '2025-12-01' });
    expect(out.streams).toEqual(['sales', 'orders']);
    expect(out.months).toEqual({ from: '2025-11', to: '2026-11' });
  });

  it('reads a snapshot measure on the latest day of each period, and of each window, of its own stream', () => {
    const byPeriod = compiled({ ...periods, measures: ['soh', 'ordered'] });
    expect(byPeriod.sql).toContain('SUM(f."qty") FILTER (WHERE f."__b" = 2 AND f."__last") AS "a2__soh"');
    expect(byPeriod.sql).toContain('SUM(f."qty") FILTER (WHERE f."__lastw") AS "a__soh"');
    expect(byPeriod.sql).toContain(`("sale_date" IN (SELECT MAX("sale_date") FROM "sales_lines" WHERE ${QUARTER('sale_date')} GROUP BY ${BUCKET('sale_date')})) AS "__last"`);
    // The other stream reads no snapshot, so its rows carry no latest-day flag.
    expect(byPeriod.sql).toContain(`FROM (SELECT *, ${BUCKET('order_date')} AS "__b" FROM "order_lines" WHERE ${QUARTER('order_date')}) AS f`);
    const compared = compiled({ ...variance, measures: ['soh', 'ordered'] });
    expect(compared.sql).toContain('SUM(f."qty") FILTER (WHERE f."__lastc") AS "a__soh", SUM(f."qty") FILTER (WHERE f."__lastp") AS "ap__soh"');
    expect(compared.sql).toContain(`("sale_date" = (SELECT MAX("sale_date") FROM "sales_lines" WHERE ${NOW('sale_date')})) AS "__lastc", ("sale_date" = (SELECT MAX("sale_date") FROM "sales_lines" WHERE ${YEAR_AGO('sale_date')})) AS "__lastp"`);
    expect(compared.sql).not.toContain('MAX("order_date")');
  });

  it('filters a variance on another stream\'s earlier figure without showing it', () => {
    const out = compiled({ ...variance, measures: ['sales'], filters: { op: 'and', rules: [{ measure: 'ordered', cmp: '>', value: 0, of: 'previous' }] }, options: { hide_zero_rows: true } });
    expect(out.sql).toContain('FROM v\nWHERE "__total" = 1 OR ((COALESCE("m__sales", 0) <> 0 OR COALESCE("prev__sales", 0) <> 0) AND ("prev__ordered" > 0))\n)');
    expect(out.sql).toContain('SELECT * EXCLUDE ("__rn", "m__ordered", "prev__ordered", "var__ordered", "varp__ordered") FROM r');
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'm__sales', 'prev__sales', 'var__sales', 'varp__sales', '__total', '__rows']);
  });

  it('is answered from a rollup of each stream, and keeps a count 0 where no row falls', () => {
    const out = compileRollupView(fixtureModel(), { ...base, ...periods, measures: ['lines', 'ordered'] } as ViewState, { today: TODAY });
    if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
    expect(out.rollups).toEqual([
      { stream: 'sales', rollup: 'by_product_branch', table: 'sales_month_product_branch' },
      { stream: 'orders', rollup: 'by_product', table: 'orders_month_product' },
    ]);
    expect(out.sql).toContain('COALESCE(SUM(f."line_count") FILTER (WHERE f."__b" = 2), 0) AS "a2__lines"');
    expect(out.sql).toContain(`FROM (SELECT *, ${BUCKET('month')} AS "__b" FROM "orders_month_product" WHERE ${QUARTER('month')}) AS f`);
  });

  it('refuses what a view of more than one stream does not compile yet', () => {
    expect(refusal({ ...variance, options: { activity: 'all' } })).toBe('option_unsupported');
    expect(refusal({ ...variance, options: { others_row: true } })).toBe('option_unsupported');
    // The other stream has no branch to group by.
    expect(refusal({ ...periods, group_by: 'branch' })).toBe('dimension_not_on_stream');
    expect(refusal(periods, { maxSqlChars: 900 })).toBe('sql_too_long');
    expect(refusal({ ...variance, sort: { by: 'period.1.sales', dir: 'asc' } })).toBe('bad_sort');
  });

  it('sets each period of each stream beside the same period of the comparison window', () => {
    const out = compiled({ ...periods, mode: 'period_variance' });
    const one = compiled({ ...periods, mode: 'period_variance', measures: ['sales'] });
    // The same columns, names and labels as a period variance of one stream, for every measure.
    expect(out.columns.filter((c) => c.measure !== 'ordered')).toEqual(one.columns);
    expect(out.columns.map((c) => c.name).filter((n) => n.endsWith('__ordered'))).toEqual([
      'b1__ordered', 'pb1__ordered', 'bv1__ordered', 'bvp1__ordered',
      'b2__ordered', 'pb2__ordered', 'bv2__ordered', 'bvp2__ordered',
      'b3__ordered', 'pb3__ordered', 'bv3__ordered', 'bvp3__ordered',
      'm__ordered', 'prev__ordered', 'var__ordered', 'varp__ordered',
    ]);
    expect(out.streams).toEqual(['sales', 'orders']);
    expect(out.comparison).toEqual({ from: '2025-09-01', to: '2025-12-01' });
    // Each stream numbers its own rows, by its own date column, in each window.
    expect(out.sql).toContain(`CASE WHEN ${QUARTER('order_date')} THEN CASE WHEN "order_date" < DATE '2026-10-01' THEN 1`);
    expect(out.sql).toContain(`CASE WHEN "order_date" >= DATE '2025-09-01' AND "order_date" < DATE '2025-12-01' THEN CASE WHEN "order_date" < DATE '2025-10-01' THEN 1`);
    expect(out.sql).toContain('SUM(f."amount") FILTER (WHERE f."__b" = 2) AS "a2__ordered", SUM(f."amount") FILTER (WHERE f."__pb" = 2) AS "p2__ordered"');
    expect(out.sql).toContain('CAST(any_value("p2__ordered") AS DOUBLE) AS "pb2__ordered"');
    expect(out.sql).toContain('COALESCE("b3__ordered", 0) - COALESCE("pb3__ordered", 0) AS "bv3__ordered"');
  });

  it.each(['period', 'period_variance'])('gives %s the average column it has for one stream, for every measure', (mode) => {
    const out = compiled({ ...periods, mode, options: { average_column: true } });
    const one = compiled({ ...periods, mode, measures: ['sales'], options: { average_column: true } });
    expect(out.columns.filter((c) => c.measure !== 'ordered')).toEqual(one.columns);
    expect(out.sql).toContain('list_avg(["b1__ordered", "b2__ordered", "b3__ordered"]) AS "avg__ordered"');
    expect(compiled({ ...periods, mode, sort: { by: 'average.ordered', dir: 'desc' }, options: { average_column: true } }).sql)
      .toContain('ORDER BY round(COALESCE("avg__ordered", 0), 6) DESC, "code" ASC');
  });

  it('reads a snapshot measure on the latest day of each period of each window in a period variance', () => {
    const { sql } = compiled({ ...periods, mode: 'period_variance', measures: ['soh', 'ordered'] });
    expect(sql).toContain('SUM(f."qty") FILTER (WHERE f."__b" = 2 AND f."__last") AS "a2__soh"');
    expect(sql).toContain('SUM(f."qty") FILTER (WHERE f."__pb" = 2 AND f."__plast") AS "p2__soh"');
  });

  it('takes the long shape: each stream groups by member and period in its own stage, folded by cell', () => {
    const long = { periodShape: 'long' as const };
    const out = compiled(periods, long);
    const stage = (code: string, sum: string) => `SELECT ${code} AS "code", f."__b" AS "across", ${sum}, `
      + `CAST(GROUPING(${code}) AS INTEGER) AS "__total", CAST(GROUPING(f."__b") AS INTEGER) AS "__across_total"`;
    expect(out.sql).toContain(`WITH s1 AS (\n${stage('f."product_code"', 'SUM(f."amount") AS "a__sales"')}\n`
      + `FROM (SELECT *, ${BUCKET('sale_date')} AS "__b" FROM "sales_lines" WHERE ${QUARTER('sale_date')}) AS f`);
    expect(out.sql).toContain(`), s2 AS (\n${stage('f."product_code"', 'SUM(f."amount") AS "a__ordered"')}\n`
      + `FROM (SELECT *, ${BUCKET('order_date')} AS "__b" FROM "order_lines" WHERE ${QUARTER('order_date')}) AS f`);
    expect(out.sql.split('GROUP BY GROUPING SETS ((f."product_code", f."__b"), (f."product_code"), (f."__b"), ())')).toHaveLength(3);
    expect(out.sql).toContain([
      '), g AS (',
      'SELECT "code", "across", CAST(any_value("a__sales") AS DOUBLE) AS "m__sales", CAST(any_value("a__ordered") AS DOUBLE) AS "m__ordered", "__total", "__across_total"',
      'FROM (SELECT * FROM s1 UNION ALL BY NAME SELECT * FROM s2) AS u',
      'GROUP BY "code", "across", "__total", "__across_total"',
      '), rw AS (',
    ].join('\n'));
    // From stage rw on, the statement is the one the long shape of one stream has.
    const one = compiled({ ...periods, measures: ['sales'] }, long);
    expect(out.sql.slice(out.sql.indexOf('), rw AS ('))).toBe(one.sql.slice(one.sql.indexOf('), rw AS (')));
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'across', 'm__sales', 'm__ordered', '__total', '__across_total', '__row', '__col', '__rows', '__cols']);
    expect(out.shape).toBe('long');
    expect(out.streams).toEqual(['sales', 'orders']);
    expect(out.buckets.map((b) => b.label)).toEqual(['Sep 2026', 'Oct 2026', 'Nov 2026']);
    expect(out.across).toBeUndefined();
  });

  it('goes long by itself when one column per period is too long, and reports that first refusal when long is too long too', () => {
    const wide = { ...periods, period: { preset: 'rolling_12' }, measures: ['sales', 'cost', 'qty', 'ordered'] };
    const longLength = compiled(wide, { periodShape: 'long' }).sql.length;
    expect(compiled(wide, { periodShape: 'wide' }).sql.length).toBeGreaterThan(longLength);
    const out = compiled(wide, { maxSqlChars: longLength });
    expect(out.shape).toBe('long');
    expect(out.streams).toEqual(['sales', 'orders']);
    expect(refusal(wide, { maxSqlChars: longLength, periodShape: 'wide' })).toBe('sql_too_long');
    expect(refusal(wide, { maxSqlChars: longLength - 1 })).toBe('sql_too_long');
  });

  it('works a formula of two streams out from the folded sums on every cell and total of the long shape', () => {
    const { sql } = compiled({ ...periods, measures: ['fill'] }, { periodShape: 'long' });
    expect(sql).toContain('CAST(((any_value("a__sales")) / NULLIF((any_value("a__ordered")), 0)) AS DOUBLE) AS "m__fill", "__total", "__across_total"');
  });

  it('reads a snapshot measure in the long shape on the latest day of the period on a cell, and of the window on a total', () => {
    const { sql } = compiled({ ...periods, measures: ['soh', 'ordered'] }, { periodShape: 'long' });
    expect(sql).toContain('CASE WHEN GROUPING(f."__b") = 0 THEN SUM(f."qty") FILTER (WHERE f."__last") ELSE SUM(f."qty") FILTER (WHERE f."__lastw") END AS "a__soh"');
    expect(sql).toContain(`FROM (SELECT *, ${BUCKET('sale_date')} AS "__b", ("sale_date" IN (`);
    expect(sql).toContain('SUM(f."amount") AS "a__ordered"');
  });

  it('sorts the long shape of two streams by one period of a measure of the other stream', () => {
    const { sql } = compiled({ ...periods, sort: { by: 'period.2.ordered', dir: 'asc' } }, { periodShape: 'long' });
    expect(sql).toContain('SUM(f."amount") AS "a__ordered", SUM(f."amount") FILTER (WHERE f."__b" = 2) AS "a2__ordered", CAST(GROUPING(');
    expect(sql).toContain('CAST(any_value("a2__ordered") AS DOUBLE) AS "__sort", "__total", "__across_total"');
    expect(sql).toContain('ORDER BY round(COALESCE("__sort", 0), 6) ASC, "code" ASC) AS "__row"');
    expect(sql).toContain('SELECT g.* EXCLUDE ("__sort"), COALESCE(rw."__row", 0) AS "__row"');
  });

  it.each([
    [{ group_by: 'branch' }, 'dimension_not_on_stream'],
    [{ options: { average_column: true } }, 'option_unsupported'],
    [{ levels: ['department'] }, 'option_unsupported'],
  ])('refuses the long shape of %j with %s', (change, reason) => {
    expect(refusal({ ...periods, ...change }, { periodShape: 'long' })).toBe(reason);
  });

  it('leaves a period or variance view of one stream as it was', () => {
    const one = compiled({ ...periods, measures: ['sales'] });
    expect(one.sql.startsWith('WITH g AS (')).toBe(true);
    expect(one.streams).toBeUndefined();
    expect(compiled({ ...variance, measures: ['sales'] }).streams).toBeUndefined();
  });
});

describe('compileView, a total view with a measure of another stream', () => {
  const total = { group_by: 'product', measures: ['sales', 'ordered'], properties: ['name'], options: { total_row: true } };

  it('groups each stream in its own stage and folds them to one row per member, as stream mode does', () => {
    const out = compiled(total);
    const streamMode = compiled({ ...total, mode: 'stream' });
    expect(out.sql).toBe(streamMode.sql);
    expect(out.columns).toEqual(streamMode.columns);
    expect(out.streams).toEqual(['sales', 'orders']);
  });

  it('filters on a measure of another stream without showing it', () => {
    const out = compiled({ group_by: 'product', filters: { op: 'and', rules: [{ measure: 'ordered', cmp: '>', value: 0 }] } });
    expect(out.sql).toContain('), s2 AS (');
    expect(out.sql).toContain('FROM g\nWHERE "__total" = 1 OR ("m__ordered" > 0)\n)');
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'm__sales', '__total', '__rows']);
  });

  it('nests rows as stream mode does', () => {
    const out = compiled({ ...total, levels: ['department'] });
    const streamMode = compiled({ ...total, mode: 'stream', levels: ['department'] });
    expect(out.sql).toBe(streamMode.sql);
    expect(out.columns).toEqual(streamMode.columns);
  });

  it('refuses a level the other stream does not have', () => {
    expect(refusal({ ...total, levels: ['branch'] })).toBe('dimension_not_on_stream');
  });

  it('leaves a total view of one stream as it was', () => {
    const one = compiled({ group_by: 'product' });
    expect(one.sql.startsWith('WITH g AS (')).toBe(true);
    expect(one.streams).toBeUndefined();
  });
});

describe('compileView, matrix mode', () => {
  const matrix = { mode: 'matrix', across: { dimension: 'product' } };

  it('groups cells, row totals, column totals and the grand total in one pass, and returns one row per cell', () => {
    const out = compiled(matrix);
    expect(out.sql).toBe([
      'WITH g AS (',
      'SELECT f."branch_code" AS "code", f."product_code" AS "across", CASE WHEN GROUPING(f."product_code") = 0 THEN any_value("d_product"."name") END AS "across__name", CAST(SUM(f."amount") AS DOUBLE) AS "m__sales", CAST(GROUPING(f."branch_code") AS INTEGER) AS "__total", CAST(GROUPING(f."product_code") AS INTEGER) AS "__across_total"',
      'FROM (SELECT * FROM "sales_lines" WHERE "sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\') AS f',
      'LEFT JOIN "products" AS "d_product" ON "d_product"."code" = f."product_code"',
      'GROUP BY GROUPING SETS ((f."branch_code", f."product_code"), (f."branch_code"), (f."product_code"), ())',
      '), rw AS (',
      'SELECT "code", row_number() OVER (ORDER BY round(COALESCE("m__sales", 0), 6) DESC, "code" ASC) AS "__row"',
      'FROM g',
      'WHERE "__total" = 0 AND "__across_total" = 1',
      '), cl AS (',
      'SELECT "across", row_number() OVER (ORDER BY round(COALESCE("m__sales", 0), 6) DESC, "across" ASC) AS "__col"',
      'FROM g',
      'WHERE "__total" = 1 AND "__across_total" = 0',
      ')',
      'SELECT g.*, COALESCE(rw."__row", 0) AS "__row", COALESCE(cl."__col", 0) AS "__col",',
      'CAST((SELECT count(*) FROM rw) AS INTEGER) AS "__rows", CAST((SELECT count(*) FROM cl) AS INTEGER) AS "__cols"',
      'FROM g',
      'LEFT JOIN rw ON g."__total" = 0 AND rw."code" IS NOT DISTINCT FROM g."code"',
      'LEFT JOIN cl ON g."__across_total" = 0 AND cl."across" IS NOT DISTINCT FROM g."across"',
      'WHERE ((g."__total" = 1 AND g."__across_total" = 0) OR (rw."__row" > 0 AND rw."__row" <= 152)) AND (g."__across_total" = 1 OR cl."__col" <= 12)',
      'ORDER BY g."__total" DESC, rw."__row" ASC, g."__across_total" DESC, cl."__col" ASC',
    ].join('\n'));
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'across', 'across__name', 'm__sales', '__total', '__across_total', '__row', '__col', '__rows', '__cols']);
    expect(out.across).toEqual({ dimension: 'product', limit: 12 });
  });

  it('keeps the column totals when asked, and the columns and page it is given', () => {
    const out = compiled({ ...matrix, across: { dimension: 'product', limit: 3, order: 'code' }, limit: 10, offset: 20, options: { total_row: true } });
    expect(out.sql).toContain('SELECT "across", row_number() OVER (ORDER BY "across" ASC) AS "__col"');
    expect(out.sql).toContain('WHERE (g."__total" = 1 OR (rw."__row" > 20 AND rw."__row" <= 30)) AND (g."__across_total" = 1 OR cl."__col" <= 3)');
    expect(out.across).toEqual({ dimension: 'product', limit: 3 });
  });

  it('fits a page to the result rows it may return', () => {
    const wide = compileView(fixtureModel(), { ...base, ...matrix } as ViewState, { today: TODAY, maxRows: Number.POSITIVE_INFINITY });
    expect(wide.ok ? wide.sql : wide.reason).toContain('rw."__row" <= 200)) AND');
  });

  it('filters rows on their totals, and can read a measure it does not show', () => {
    const out = compiled({ ...matrix, filters: { op: 'and', rules: [{ measure: 'qty', cmp: '>', value: 5 }] } });
    expect(out.sql).toContain('WHERE "__total" = 0 AND "__across_total" = 1 AND ("m__qty" > 5)\n), cl AS (');
    expect(out.sql).toContain('SELECT g.* EXCLUDE ("m__qty"), COALESCE(rw."__row", 0) AS "__row"');
    expect(out.columns.map((c) => c.name)).not.toContain('m__qty');
  });

  it('works a formula out at every level from that level\'s own sums', () => {
    const { sql } = compiled({ ...matrix, measures: ['gp'] });
    expect(sql).toContain('CAST(((((SUM(f."amount")) - (SUM(f."cost")))) / NULLIF((SUM(f."amount")), 0)) AS DOUBLE) AS "m__gp"');
  });

  it('shows row properties, sorts by one, and names the columns only when their dimension has names', () => {
    const out = compiled({ ...matrix, group_by: 'product', across: { dimension: 'branch' }, properties: ['name'], sort: { by: 'property.name', dir: 'asc' } });
    expect(out.sql).toContain('SELECT f."product_code" AS "code", CASE WHEN GROUPING(f."product_code") = 0 THEN any_value("d_product"."name") END AS "prop__name", f."branch_code" AS "across", CAST(SUM(f."amount") AS DOUBLE) AS "m__sales"');
    expect(out.sql).toContain('ORDER BY "prop__name" ASC NULLS LAST, "code" ASC) AS "__row"');
    expect(out.columns.map((c) => c.name).slice(0, 4)).toEqual(['code', 'prop__name', 'across', 'm__sales']);
  });

  it('reads a snapshot measure on the latest day of the period', () => {
    const { sql } = compiled({ ...matrix, measures: ['soh'] });
    expect(sql).toContain('CAST(SUM(f."qty") FILTER (WHERE f."__lastw") AS DOUBLE) AS "m__soh"');
    expect(sql).toContain('FROM (SELECT *, ("sale_date" = (SELECT MAX("sale_date") FROM "sales_lines" WHERE');
  });
});

describe('compileView, a matrix with a measure of another stream', () => {
  const mx = { mode: 'matrix', group_by: 'product', across: { dimension: 'department' }, measures: ['sales', 'ordered'] };
  const SETS = 'GROUP BY GROUPING SETS ((f."product_code", CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END), (f."product_code"), (CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END), ())';
  const stage = (sum: string) => 'SELECT f."product_code" AS "code", CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END AS "across", '
    + 'CASE WHEN GROUPING(CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END) = 0 THEN any_value("d_department"."name") END AS "across__name", '
    + `SUM(f."amount") AS "${sum}", CAST(GROUPING(f."product_code") AS INTEGER) AS "__total", CAST(GROUPING(CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> '' THEN "d_product"."dept" END) AS INTEGER) AS "__across_total"`;

  it('groups each stream four ways in its own stage, folds them by cell, and ranks and pages as a matrix of one stream', () => {
    const out = compiled(mx);
    expect(out.sql).toContain(`WITH s1 AS (\n${stage('a__sales')}\nFROM (SELECT * FROM "sales_lines"`);
    expect(out.sql).toContain(`), s2 AS (\n${stage('a__ordered')}\nFROM (SELECT * FROM "order_lines"`);
    expect(out.sql.split(SETS)).toHaveLength(3);
    expect(out.sql).toContain([
      '), g AS (',
      'SELECT "code", "across", any_value("across__name") AS "across__name", CAST(any_value("a__sales") AS DOUBLE) AS "m__sales", '
        + 'CAST(any_value("a__ordered") AS DOUBLE) AS "m__ordered", "__total", "__across_total"',
      'FROM (SELECT * FROM s1 UNION ALL BY NAME SELECT * FROM s2) AS u',
      'GROUP BY "code", "across", "__total", "__across_total"',
      '), rw AS (',
      'SELECT "code", row_number() OVER (ORDER BY round(COALESCE("m__sales", 0), 6) DESC, "code" ASC) AS "__row"',
    ].join('\n'));
    // From stage rw on, the statement is the one a matrix of one stream has.
    const one = compiled({ ...mx, measures: ['sales'] });
    expect(out.sql.slice(out.sql.indexOf('), rw AS ('))).toBe(one.sql.slice(one.sql.indexOf('), rw AS (')));
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'across', 'across__name', 'm__sales', 'm__ordered', '__total', '__across_total', '__row', '__col', '__rows', '__cols']);
    expect(out.streams).toEqual(['sales', 'orders']);
    expect(out.across).toEqual({ dimension: 'department', limit: 12 });
  });

  it('works a formula of two streams out from the folded sums, in every cell and total', () => {
    const { sql } = compiled({ ...mx, measures: ['fill'] });
    expect(sql).toContain('CAST(((any_value("a__sales")) / NULLIF((any_value("a__ordered")), 0)) AS DOUBLE) AS "m__fill", "__total", "__across_total"');
  });

  it('filters rows on a measure of another stream without showing it', () => {
    const out = compiled({ ...mx, measures: ['sales'], filters: { op: 'and', rules: [{ measure: 'ordered', cmp: '>', value: 0 }] } });
    expect(out.sql).toContain('WHERE "__total" = 0 AND "__across_total" = 1 AND ("m__ordered" > 0)\n), cl AS (');
    expect(out.sql).toContain('SELECT g.* EXCLUDE ("m__ordered"), COALESCE(rw."__row", 0) AS "__row"');
    expect(out.columns.map((c) => c.name)).not.toContain('m__ordered');
  });

  it('shows row properties from each stream\'s own joins', () => {
    const { sql } = compiled({ ...mx, properties: ['name'] });
    expect(sql).toContain('SELECT "code", any_value("prop__name") AS "prop__name", "across",');
    expect(sql.split('CASE WHEN GROUPING(f."product_code") = 0 THEN any_value("d_product"."name") END AS "prop__name"')).toHaveLength(3);
  });

  it.each([
    [{ across: { dimension: 'branch' } }, 'dimension_not_on_stream'],
    [{ group_by: 'branch', across: { dimension: 'department' } }, 'dimension_not_on_stream'],
    [{ options: { others_row: true } }, 'option_unsupported'],
    [{ levels: ['department'], across: { dimension: 'branch' } }, 'option_unsupported'],
  ])('refuses %j with %s', (change, reason) => {
    expect(refusal({ ...mx, ...change })).toBe(reason);
  });
});

describe('compileView, the long shape of a period view', () => {
  const view = { mode: 'period', period: { preset: 'rolling_3' } };
  const long = { periodShape: 'long' as const };

  it('returns one row per member and period, with the periods as the columns of a matrix', () => {
    const out = compiled(view, long);
    expect(out.sql).toBe([
      'WITH g AS (',
      'SELECT f."branch_code" AS "code", f."__b" AS "across", CAST(SUM(f."amount") AS DOUBLE) AS "m__sales", CAST(GROUPING(f."branch_code") AS INTEGER) AS "__total", CAST(GROUPING(f."__b") AS INTEGER) AS "__across_total"',
      'FROM (SELECT *, CASE WHEN "sale_date" < DATE \'2026-10-01\' THEN 1 WHEN "sale_date" < DATE \'2026-11-01\' THEN 2 WHEN "sale_date" < DATE \'2026-12-01\' THEN 3 END AS "__b" FROM "sales_lines" WHERE "sale_date" >= DATE \'2026-09-01\' AND "sale_date" < DATE \'2026-12-01\') AS f',
      'GROUP BY GROUPING SETS ((f."branch_code", f."__b"), (f."branch_code"), (f."__b"), ())',
      '), rw AS (',
      'SELECT "code", row_number() OVER (ORDER BY round(COALESCE("m__sales", 0), 6) DESC, "code" ASC) AS "__row"',
      'FROM g',
      'WHERE "__total" = 0 AND "__across_total" = 1',
      '), cl AS (',
      'SELECT "across", "across" AS "__col"',
      'FROM g',
      'WHERE "__total" = 1 AND "__across_total" = 0',
      ')',
      'SELECT g.*, COALESCE(rw."__row", 0) AS "__row", COALESCE(cl."__col", 0) AS "__col",',
      'CAST((SELECT count(*) FROM rw) AS INTEGER) AS "__rows", 3 AS "__cols"',
      'FROM g',
      'LEFT JOIN rw ON g."__total" = 0 AND rw."code" IS NOT DISTINCT FROM g."code"',
      'LEFT JOIN cl ON g."__across_total" = 0 AND cl."across" IS NOT DISTINCT FROM g."across"',
      'WHERE rw."__row" > 0 AND rw."__row" <= 200 AND (g."__across_total" = 1 OR cl."__col" <= 3)',
      'ORDER BY g."__total" DESC, rw."__row" ASC, g."__across_total" DESC, cl."__col" ASC',
    ].join('\n'));
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'across', 'm__sales', '__total', '__across_total', '__row', '__col', '__rows', '__cols']);
    expect(out.shape).toBe('long');
    expect(out.buckets.map((b) => b.label)).toEqual(['Sep 2026', 'Oct 2026', 'Nov 2026']);
    expect(out.across).toBeUndefined();
  });

  it('stays one column per period while that statement fits, and goes long by itself when it does not', () => {
    const wide = { mode: 'period', period: { preset: 'rolling_12' }, measures: ['sales', 'cost', 'qty', 'gp'] };
    expect(compiled(wide).shape).toBeUndefined();
    const out = compiled(wide, { maxSqlChars: 4000 });
    expect(out.shape).toBe('long');
    expect(out.sql).toContain('GROUP BY GROUPING SETS ((f."branch_code", f."__b"), (f."branch_code"), (f."__b"), ())');
    expect(out.limit).toBe(153);
    expect(refusal(wide, { maxSqlChars: 4000, periodShape: 'wide' })).toBe('sql_too_long');
  });

  it('reports the first refusal when the long shape cannot take the view either', () => {
    const view2 = { mode: 'period', period: { preset: 'rolling_12' }, measures: ['sales', 'cost', 'qty', 'gp'], group_by: 'product', options: { activity: 'all' } };
    expect(refusal(view2, { maxSqlChars: 4000 })).toBe('sql_too_long');
    expect(refusal(view2, long)).toBe('option_unsupported');
  });

  it('gives DAYS() the days of the period on a cell and of the whole window on a total', () => {
    const { sql } = compiled({ ...view, measures: ['daily'] }, long);
    expect(sql).toContain('CAST(((SUM(f."amount")) / NULLIF((CASE WHEN GROUPING(f."__b") = 0 THEN any_value(f."__days") ELSE 91 END), 0)) AS DOUBLE) AS "m__daily"');
    expect(sql).toContain('END AS "__b", CASE WHEN "sale_date" < DATE \'2026-10-01\' THEN 30 WHEN "sale_date" < DATE \'2026-11-01\' THEN 31 WHEN "sale_date" < DATE \'2026-12-01\' THEN 30 END AS "__days" FROM "sales_lines"');
  });

  it('reads a snapshot measure on the latest day of the period on a cell, and of the window on a total', () => {
    const { sql } = compiled({ ...view, measures: ['soh'] }, long);
    expect(sql).toContain('CAST(CASE WHEN GROUPING(f."__b") = 0 THEN SUM(f."qty") FILTER (WHERE f."__last") ELSE SUM(f."qty") FILTER (WHERE f."__lastw") END AS DOUBLE) AS "m__soh"');
    const months = 'CASE WHEN "sale_date" < DATE \'2026-10-01\' THEN 1 WHEN "sale_date" < DATE \'2026-11-01\' THEN 2 WHEN "sale_date" < DATE \'2026-12-01\' THEN 3 END';
    const within = '"sale_date" >= DATE \'2026-09-01\' AND "sale_date" < DATE \'2026-12-01\'';
    const day = `SELECT MAX("sale_date") FROM "sales_lines" WHERE ${within}`;
    expect(sql).toContain(`FROM (SELECT *, ${months} AS "__b", ("sale_date" IN (${day} GROUP BY ${months})) AS "__last", ("sale_date" = (${day})) AS "__lastw" FROM "sales_lines" WHERE ${within}) AS f`);
  });

  it('sorts rows by one period of one measure, and numbers the periods newest first when reversed', () => {
    const out = compiled({ ...view, sort: { by: 'period.2.sales', dir: 'asc' }, options: { reverse_periods: true, total_row: true } }, long);
    expect(out.sql).toContain('CAST(SUM(f."amount") FILTER (WHERE f."__b" = 2) AS DOUBLE) AS "__sort", CAST(GROUPING(f."branch_code") AS INTEGER) AS "__total"');
    expect(out.sql).toContain('ORDER BY round(COALESCE("__sort", 0), 6) ASC, "code" ASC) AS "__row"');
    expect(out.sql).toContain('SELECT g.* EXCLUDE ("__sort"), COALESCE(rw."__row", 0) AS "__row"');
    expect(out.sql).toContain('SELECT "across", 4 - "across" AS "__col"');
    expect(out.sql).toContain('WHERE (g."__total" = 1 OR (rw."__row" > 0 AND rw."__row" <= 200)) AND');
    expect(refusal({ ...view, sort: { by: 'period.9.sales', dir: 'asc' } }, long)).toBe('bad_sort');
  });
});

describe('compileView, others and average rows', () => {
  const focus = { group_by: 'product', path: [{ dimension: 'product', selected: ['P1', 'P2'] }] };

  it('adds an average row: the mean of each measure column over every row of the list', () => {
    const out = compiled({ options: { average_row: true } });
    expect(out.sql).toContain([
      'FROM g',
      '), a AS (',
      'SELECT avg("m__sales") AS "m__sales", 3 AS "__total", 0 AS "__rn", CAST(count(*) AS INTEGER) AS "__rows"',
      'FROM r',
      'WHERE "__total" = 0',
      ')',
      'SELECT * EXCLUDE ("__rn") FROM (',
      'SELECT * FROM r',
      'WHERE "__total" = 1 OR ("__rn" > 0 AND "__rn" <= 200)',
      'UNION ALL BY NAME',
      'SELECT * FROM a',
      ') AS p',
      'ORDER BY "__total" DESC, "__rn" ASC',
    ].join('\n'));
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'm__sales', '__total', '__rows']);
  });

  it('averages every column of a variance, after a measure filter has dropped rows', () => {
    const { sql } = compiled({
      mode: 'variance',
      options: { average_row: true },
      filters: { op: 'and', rules: [{ measure: 'sales', cmp: '>', value: 10 }] },
    });
    expect(sql).toContain('FROM v\nWHERE "__total" = 1 OR ("m__sales" > 10)\n), a AS (');
    expect(sql).toContain('SELECT avg("m__sales") AS "m__sales", avg("prev__sales") AS "prev__sales", avg("var__sales") AS "var__sales", avg("varp__sales") AS "varp__sales", 3 AS "__total"');
  });

  it('adds an others row: the members the focus on the group-by dimension leaves out', () => {
    const out = compiled({ ...focus, properties: ['name'], options: { others_row: true, total_row: true } });
    expect(out.sql).toContain('CASE WHEN GROUPING(f."product_code") = 0 THEN any_value("d_product"."name") END AS "prop__name"');
    expect(out.sql).toContain('COALESCE(CAST(f."product_code" AS VARCHAR) IN (\'P1\', \'P2\'), FALSE) AS "__f", CASE WHEN GROUPING(f."product_code") = 0 THEN 0 WHEN "__f" THEN 1 ELSE 2 END AS "__total"');
    expect(out.sql).toContain('GROUP BY GROUPING SETS ((f."product_code", "__f"), ("__f"))\nHAVING GROUPING(f."product_code") = 1 OR "__f"\n), r AS (');
    expect(out.sql).not.toContain('WHERE CAST(f."product_code" AS VARCHAR) IN');
    expect(out.sql).toContain('SELECT * EXCLUDE ("__rn", "__f") FROM r\nWHERE "__total" > 0 OR ("__rn" > 0 AND "__rn" <= 200)');
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'prop__name', 'm__sales', '__total', '__rows']);
  });

  it('keeps the others row and drops the total when the total row is off, and under a measure filter', () => {
    const { sql } = compiled({ ...focus, options: { others_row: true }, filters: { op: 'and', rules: [{ measure: 'sales', cmp: '>', value: 10 }] } });
    expect(sql).toContain('HAVING "__f" = (GROUPING(f."product_code") = 0)\n), r AS (');
    expect(sql).toContain('FROM g\nWHERE "__total" > 0 OR ("m__sales" > 10)\n)');
  });

  it('has no others row without a focus, and a step on another dimension is not one', () => {
    expect(compiled({ options: { others_row: true } }).sql).toBe(compiled().sql);
    const step = { path: [{ dimension: 'product', selected: ['P1'] }] };
    expect(compiled({ ...step, options: { others_row: true } }).sql).toBe(compiled(step).sql);
  });

  it('counts the extra rows against the page', () => {
    expect(refusal({ limit: 1999, options: { total_row: true, average_row: true } })).toBe('bad_paging');
    expect(compiled({ limit: 1998, options: { total_row: true, average_row: true } }).sql).toContain('"__rn" <= 1998)');
    expect(refusal({ ...focus, limit: 1998, options: { total_row: true, average_row: true, others_row: true } })).toBe('bad_paging');
  });
});

describe('compileView, the average column and hiding zero rows', () => {
  const periods = { mode: 'period', period: { preset: 'rolling_3' } };
  const ZERO = 'COALESCE("m__sales", 0) <> 0';

  it('adds one column a measure in period mode: the mean of its period columns, read from the row itself', () => {
    const out = compiled({ ...periods, options: { average_column: true } });
    expect(out.sql).toContain('), v AS (\nSELECT g.*, list_avg(["b1__sales", "b2__sales", "b3__sales"]) AS "avg__sales"\nFROM g\n), r AS (');
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'b1__sales', 'b2__sales', 'b3__sales', 'm__sales', 'avg__sales', '__total', '__rows']);
    expect(out.columns.find((c) => c.name === 'avg__sales')).toEqual(
      { name: 'avg__sales', kind: 'measure', measure: 'sales', format: 'currency', label: 'Sales Average', period: null, average: true },
    );
  });

  it('sorts by the average column, and averages it on an average row', () => {
    const sorted = compiled({ ...periods, sort: { by: 'average.sales', dir: 'asc' }, options: { average_column: true } });
    expect(sorted.sql).toContain('ORDER BY round(COALESCE("avg__sales", 0), 6) ASC, "code" ASC');
    const both = compiled({ ...periods, options: { average_column: true, average_row: true } });
    expect(both.sql).toContain('avg("m__sales") AS "m__sales", avg("avg__sales") AS "avg__sales", 3 AS "__total"');
  });

  it('keeps the oldest-first names in the average when the period columns are shown newest first', () => {
    const out = compiled({ ...periods, options: { average_column: true, reverse_periods: true } });
    expect(out.sql).toContain('list_avg(["b1__sales", "b2__sales", "b3__sales"]) AS "avg__sales"');
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'b3__sales', 'b2__sales', 'b1__sales', 'm__sales', 'avg__sales', '__total', '__rows']);
  });

  it('gives a period variance the four columns of a period: the two means, and the difference between them', () => {
    const view = { ...periods, mode: 'period_variance' };
    const out = compiled({ ...view, options: { average_column: true } });
    const now = 'list_avg(["b1__sales", "b2__sales", "b3__sales"])';
    const before = 'list_avg(["pb1__sales", "pb2__sales", "pb3__sales"])';
    expect(out.sql).toContain([
      `${now} AS "avg__sales"`,
      `${before} AS "pavg__sales"`,
      `COALESCE(${now}, 0) - COALESCE(${before}, 0) AS "vavg__sales"`,
      `(COALESCE(${now}, 0) - ${before}) / NULLIF(abs(${before}), 0) AS "vpavg__sales"`,
    ].join(', '));
    const about = { kind: 'measure', measure: 'sales', period: null, average: true };
    expect(out.columns.filter((c) => c.average)).toEqual([
      { ...about, name: 'avg__sales', format: 'currency', label: 'Sales Average', part: 'current' },
      { ...about, name: 'pavg__sales', format: 'currency', label: 'Sales Compared average', part: 'previous' },
      { ...about, name: 'vavg__sales', format: 'currency', label: 'Sales Average Variance', part: 'variance' },
      { ...about, name: 'vpavg__sales', format: 'percent', label: 'Sales Average Variance %', part: 'variance_pct' },
    ]);
    // Every other column is as it was.
    expect(out.columns.filter((c) => !c.average)).toEqual(compiled(view).columns);
    expect(compiled({ ...view, sort: { by: 'average.sales', dir: 'asc' }, options: { average_column: true } }).sql).toContain('ORDER BY round(COALESCE("avg__sales", 0), 6) ASC, "code" ASC');
    expect(refusal({ ...view, sort: { by: 'average.sales', dir: 'asc' } })).toBe('bad_sort');
  });

  it('has no average column in a view with no period columns, and refuses it in the long shape', () => {
    expect(compiled({ mode: 'variance', options: { average_column: true } }).sql).toBe(compiled({ mode: 'variance' }).sql);
    expect(compiled({ options: { average_column: true } }).sql).toBe(compiled().sql);
    expect(refusal({ sort: { by: 'average.sales', dir: 'asc' }, options: { average_column: true } })).toBe('bad_sort');
    expect(refusal({ ...periods, options: { average_column: true } }, { periodShape: 'long' })).toBe('option_unsupported');
  });

  it('hides the rows whose shown figures are all zero or blank, and never the total row', () => {
    const one = compiled({ options: { hide_zero_rows: true, total_row: true } });
    expect(one.sql).toContain(`FROM g\nWHERE "__total" = 1 OR (${ZERO})\n)`);
    const two = compiled({ measures: ['sales', 'qty'], options: { hide_zero_rows: true } });
    expect(two.sql).toContain(`FROM g\nWHERE "__total" = 1 OR (${ZERO} OR COALESCE("m__qty", 0) <> 0)\n)`);
  });

  it('applies with a filter on a measure, and judges a variance on both of its windows', () => {
    const filtered = compiled({ options: { hide_zero_rows: true }, filters: { op: 'and', rules: [{ measure: 'sales', cmp: '>', value: 10 }] } });
    expect(filtered.sql).toContain(`FROM g\nWHERE "__total" = 1 OR ((${ZERO}) AND ("m__sales" > 10))\n)`);
    const variance = compiled({ mode: 'variance', options: { hide_zero_rows: true } });
    expect(variance.sql).toContain(`FROM v\nWHERE "__total" = 1 OR (${ZERO} OR COALESCE("prev__sales", 0) <> 0)\n)`);
  });

  it('hides zero rows in stream and matrix modes and in the long shape, by the row totals', () => {
    const streams = compiled({ mode: 'stream', group_by: 'product', measures: ['sales', 'ordered'], options: { hide_zero_rows: true } });
    expect(streams.sql).toContain(`FROM g\nWHERE "__total" = 1 OR (${ZERO} OR COALESCE("m__ordered", 0) <> 0)\n)`);
    const matrix = compiled({ mode: 'matrix', across: { dimension: 'product' }, options: { hide_zero_rows: true } });
    expect(matrix.sql).toContain(`FROM g\nWHERE "__total" = 0 AND "__across_total" = 1 AND (${ZERO})\n), cl AS (`);
    const long = compiled({ ...periods, options: { hide_zero_rows: true } }, { periodShape: 'long' });
    expect(long.sql).toContain(`FROM g\nWHERE "__total" = 0 AND "__across_total" = 1 AND (${ZERO})\n), cl AS (`);
  });

  it('refuses hiding zero rows with the activity option, and a transaction list ignores it', () => {
    expect(refusal({ group_by: 'product', options: { hide_zero_rows: true, activity: 'all' } })).toBe('option_unsupported');
    const list = { mode: 'transaction', measures: ['sales'] };
    expect(compiled({ ...list, options: { hide_zero_rows: true } }).sql).toBe(compiled(list).sql);
  });
});

describe('compileView, the sum row', () => {
  const streams = { mode: 'stream', group_by: 'product', measures: ['sales', 'ordered'] };

  it('adds a sum row: each measure column added up over every row of the list', () => {
    const out = compiled({ options: { sum_row: true } });
    expect(out.sql).toContain([
      'FROM g',
      '), sm AS (',
      'SELECT sum("m__sales") AS "m__sales", 4 AS "__total", 0 AS "__rn", CAST(count(*) AS INTEGER) AS "__rows"',
      'FROM r',
      'WHERE "__total" = 0',
      ')',
      'SELECT * EXCLUDE ("__rn") FROM (',
      'SELECT * FROM r',
      'WHERE "__total" = 1 OR ("__rn" > 0 AND "__rn" <= 200)',
      'UNION ALL BY NAME',
      'SELECT * FROM sm',
      ') AS p',
      'ORDER BY "__total" DESC, "__rn" ASC',
    ].join('\n'));
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'm__sales', '__total', '__rows']);
  });

  it('sits beside the average row, each in its own stage over the same rows', () => {
    const { sql } = compiled({ measures: ['sales', 'gp'], options: { sum_row: true, average_row: true } });
    expect(sql).toContain([
      '), a AS (',
      'SELECT avg("m__sales") AS "m__sales", avg("m__gp") AS "m__gp", 3 AS "__total", 0 AS "__rn", CAST(count(*) AS INTEGER) AS "__rows"',
      'FROM r',
      'WHERE "__total" = 0',
      '), sm AS (',
      'SELECT sum("m__sales") AS "m__sales", sum("m__gp") AS "m__gp", 4 AS "__total", 0 AS "__rn", CAST(count(*) AS INTEGER) AS "__rows"',
      'FROM r',
      'WHERE "__total" = 0',
      ')',
    ].join('\n'));
    expect(sql).toContain('UNION ALL BY NAME\nSELECT * FROM a\nUNION ALL BY NAME\nSELECT * FROM sm\n) AS p');
  });

  it('gives stream mode its average and sum rows, over the folded figures', () => {
    const { sql } = compiled({ ...streams, options: { average_row: true, sum_row: true } });
    expect(sql).toContain('FROM g\n), a AS (\nSELECT avg("m__sales") AS "m__sales", avg("m__ordered") AS "m__ordered", 3 AS "__total"');
    expect(sql).toContain('), sm AS (\nSELECT sum("m__sales") AS "m__sales", sum("m__ordered") AS "m__ordered", 4 AS "__total"');
    expect(sql).toContain('SELECT * EXCLUDE ("__rn") FROM (\nSELECT * FROM r\nWHERE "__total" = 1 OR ("__rn" > 0 AND "__rn" <= 200)');
  });

  it('counts against the page, and is refused where it is not compiled', () => {
    const three = { total_row: true, average_row: true, sum_row: true };
    expect(refusal({ limit: 1998, options: three })).toBe('bad_paging');
    expect(compiled({ limit: 1997, options: three }).sql).toContain('"__rn" <= 1997)');
    expect(refusal({ ...streams, limit: 1998, options: three })).toBe('bad_paging');
    expect(refusal({ ...streams, options: { others_row: true } })).toBe('option_unsupported');
    expect(refusal({ mode: 'matrix', across: { dimension: 'product' }, options: { sum_row: true } })).toBe('option_unsupported');
    expect(refusal({ mode: 'period', period: { preset: 'rolling_3' }, options: { sum_row: true } }, { periodShape: 'long' })).toBe('option_unsupported');
    expect(refusal({ mode: 'transaction', options: { sum_row: true } })).toBe('option_unsupported');
  });
});

describe('compileRollupView', () => {
  const NOVEMBER = 'WHERE "month" >= DATE \'2026-11-01\' AND "month" < DATE \'2026-12-01\') AS f';

  function rolled(change: Record<string, unknown> = {}): CompiledView {
    const out = compileRollupView(fixtureModel(), { ...base, ...change } as ViewState, { today: TODAY });
    if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
    return { ...out, sql: inlineParams(out.sql, out.params) };
  }
  function unrolled(change: Record<string, unknown>): string {
    const out = compileRollupView(fixtureModel(), { ...base, ...change } as ViewState, { today: TODAY });
    return out.ok ? 'did not refuse' : out.reason;
  }

  it('compiles the same statement over the rollup with the fewest dimensions that covers the view', () => {
    const out = rolled();
    expect(out.rollups).toEqual([{ stream: 'sales', rollup: 'by_branch', table: 'sales_month_branch' }]);
    expect(out.sql).toBe(compiled().sql.replace('"sales_lines"', '"sales_month_branch"').replaceAll('"sale_date"', '"month"'));
    expect(out.columns).toEqual(compiled().columns);
  });

  it('moves to a wider rollup for a dimension, a parent dimension or a measure the smaller one lacks', () => {
    const wide = [{ stream: 'sales', rollup: 'by_product_branch', table: 'sales_month_product_branch' }];
    expect(rolled({ group_by: 'product' }).rollups).toEqual(wide);
    expect(rolled({ group_by: 'department' }).rollups).toEqual(wide);
    expect(rolled({ path: [{ dimension: 'product', selected: ['P1'] }] }).rollups).toEqual(wide);
    expect(rolled({ measures: ['qty'] }).rollups).toEqual(wide);
    const gp = rolled({ measures: ['gp'] });
    expect(gp.rollups).toEqual(wide);
    expect(gp.sql).toContain(`FROM (SELECT * FROM "sales_month_product_branch" ${NOVEMBER}`);
  });

  it('adds up a count the rollup holds, and keeps it 0 where no row falls', () => {
    const { sql } = rolled({ mode: 'period', measures: ['lines'], period: { preset: 'rolling_3' } });
    expect(sql).toContain('SUM(f."line_count") AS "__v0"');
    expect(sql).toContain('CAST(COALESCE(SUM(f."__v0") FILTER (WHERE f."__b" = 2), 0) AS DOUBLE) AS "b2__lines"');
    expect(sql).toContain('CAST(COALESCE(SUM(f."__v0"), 0) AS DOUBLE) AS "m__lines"');
    expect(sql).toContain('CASE WHEN "month" < DATE \'2026-10-01\' THEN 1 WHEN "month" < DATE \'2026-11-01\' THEN 2 WHEN "month" < DATE \'2026-12-01\' THEN 3 END AS "__b"');
  });

  it('reads a variance and another stream from their rollups', () => {
    expect(rolled({ mode: 'variance' }).rollups).toEqual([{ stream: 'sales', rollup: 'by_branch', table: 'sales_month_branch' }]);
    expect(rolled({ stream: 'orders', group_by: 'product', measures: ['ordered'] }).rollups).toEqual([{ stream: 'orders', rollup: 'by_product', table: 'orders_month_product' }]);
  });

  it('picks a rollup for each stream a stream view reads', () => {
    const out = rolled({ mode: 'stream', group_by: 'product', measures: ['sales', 'ordered'] });
    expect(out.rollups).toEqual([
      { stream: 'sales', rollup: 'by_product_branch', table: 'sales_month_product_branch' },
      { stream: 'orders', rollup: 'by_product', table: 'orders_month_product' },
    ]);
    expect(out.sql).toContain(`FROM (SELECT * FROM "sales_month_product_branch" ${NOVEMBER}`);
    expect(out.sql).toContain(`FROM (SELECT * FROM "orders_month_product" ${NOVEMBER}`);
    expect(out.streams).toEqual(['sales', 'orders']);
  });

  it('says no rollup answers a snapshot, a transaction list or a part month', () => {
    expect(unrolled({ measures: ['soh'] })).toBe('no_rollup');
    expect(unrolled({ mode: 'transaction' })).toBe('no_rollup');
    expect(unrolled({ options: { period_to_date: true } })).toBe('no_rollup');
    expect(unrolled({ mode: 'period', period: { preset: 'rolling_3' }, options: { period_to_date: true } })).toBe('no_rollup');
  });

  it('refuses a view that does not compile at all with that view\'s own reason', () => {
    expect(unrolled({ group_by: 'customer' })).toBe('dimension_not_on_stream');
    expect(unrolled({ measures: ['nope'] })).toBe('unknown_measure');
  });

  it('leaves compileView reading the fact table', () => {
    expect(compiled().sql).toContain('FROM "sales_lines"');
    expect(compiled().rollups).toBeUndefined();
  });
});

describe('the tables a statement reads', () => {
  it('lists the fact table and each dimension table once, in the order read', () => {
    expect(compiled().tables).toEqual(['sales_lines']);
    expect(compiled({ group_by: 'department', properties: ['name'] }).tables).toEqual(['sales_lines', 'products', 'departments']);
    const streams = compiled({ mode: 'stream', group_by: 'product', measures: ['sales', 'ordered'], properties: ['name'], options: { total_row: true } });
    expect(streams.tables).toEqual(['sales_lines', 'products', 'order_lines']);
  });

  it('lists the member table an activity view reads', () => {
    const out = compiled({ group_by: 'product', properties: ['name'], measures: ['sales', 'lines'], options: { activity: 'all', total_row: true }, path: [{ dimension: 'branch', selected: ['1'] }] });
    expect(out.tables).toEqual(['products', 'sales_lines']);
  });

  it('does not take a table from text a person typed', () => {
    const out = compiled({ group_by: 'product', properties: ['name'], keyword: 'x FROM "departments" y' });
    expect(out.sql).toContain('FROM "departments"');
    expect(out.tables).toEqual(['sales_lines', 'products']);
  });

  it('lists the rollup in place of the fact table', () => {
    const out = compileRollupView(fixtureModel(), { ...base, group_by: 'department', properties: ['name'] } as ViewState, { today: TODAY });
    expect(out.ok ? out.tables : out.reason).toEqual(['sales_month_product_branch', 'products', 'departments']);
  });

  it('reads quoted names after FROM and JOIN, outside string literals', () => {
    expect(tablesIn('SELECT * FROM "t1" AS f LEFT JOIN "t2" AS "d" ON "d"."code" = f."k" JOIN "t1" AS x ON true')).toEqual(['t1', 't2']);
    expect(tablesIn('WITH g AS (SELECT * FROM "t1" WHERE n = \'it\'\'s FROM "t2"\' AND m IS NOT DISTINCT FROM g."code") SELECT * FROM g')).toEqual(['t1']);
  });

  it('gives its stages only names a model table cannot have', () => {
    const views = [
      {}, { options: { average_row: true, sum_row: true } }, { mode: 'variance' },
      { mode: 'period', period: { preset: 'rolling_3' }, options: { average_column: true } },
      { mode: 'stream', group_by: 'product', measures: ['sales', 'ordered'] }, { mode: 'matrix', across: { dimension: 'product' } },
      { mode: 'matrix', group_by: 'product', across: { dimension: 'department' }, measures: ['sales', 'ordered'] },
    ];
    const names = views.flatMap((view) => [...compiled(view).sql.matchAll(/(?:WITH|\),) (\w+) AS \(/g)].map((m) => m[1] ?? ''));
    expect(names).toEqual(expect.arrayContaining(['g', 'r', 'a', 'sm', 's1', 's2']));
    expect(names.filter((name) => !isStageName(name))).toEqual([]);
    expect(['sales_lines', 'groups', 's', 'sm_2', 'ar'].filter(isStageName)).toEqual([]);
    expect(['S1', 's12', 'G', 'rw'].filter(isStageName)).toEqual(['S1', 's12', 'G', 'rw']);
  });

  it('is read by the route as naming the model tables and nothing else, in every mode', () => {
    // The route's table scan, cut down: a stage is `name AS (`, and any other name after FROM or JOIN is a table the role must hold.
    const routeTables = (sql: string): string[] => {
      const code = sql.replace(/'(?:[^']|'')*'/g, "''");
      const stages = new Set([...code.matchAll(/(?:^|[\s,(])("?[a-z_][a-z0-9_]*"?)\s*(?:\([^)]*\))?\s+as\s*\(/gi)].map((m) => (m[1] ?? '').replace(/"/g, '').toLowerCase()));
      const names = [...code.matchAll(/\b(?:from|join)\s+("?[a-z_][a-z0-9_.]*"?)/gi)]
        .filter((m) => !/\bis\s+(?:not\s+)?distinct\s*$/i.test(code.slice(0, m.index ?? 0)))
        .map((m) => (m[1] ?? '').replace(/"/g, '').toLowerCase().split('.').pop() ?? '');
      return [...new Set(names.filter((name) => !stages.has(name)))].sort();
    };
    const rolling = { preset: 'rolling_3' };
    const cases: Array<[Record<string, unknown>, { periodShape?: 'wide' | 'long' }]> = [
      [{ options: { average_row: true, sum_row: true, total_row: true } }, {}],
      [{ group_by: 'department', properties: ['name'] }, {}],
      [{ group_by: 'product', options: { activity: 'all' } }, {}],
      [{ group_by: 'product', path: [{ dimension: 'product', selected: ['P1'] }], options: { others_row: true } }, {}],
      [{ mode: 'variance', options: { sum_row: true } }, {}],
      [{ mode: 'period', period: rolling, options: { average_column: true } }, {}],
      [{ mode: 'period', period: rolling }, { periodShape: 'long' }],
      [{ mode: 'period_variance', period: rolling, options: { average_column: true } }, {}],
      [{ mode: 'stream', group_by: 'product', measures: ['sales', 'ordered'] }, {}],
      [{ mode: 'matrix', across: { dimension: 'product' } }, {}],
      [{ mode: 'transaction', measures: ['sales', 'lines'] }, {}],
      [{ mode: 'custom', custom_columns: [{ key: 'now', point: { measure: 'sales' } }] }, {}],
    ];
    for (const [view, ctx] of cases) {
      const out = compiled(view, ctx);
      expect(routeTables(out.sql), JSON.stringify(view)).toEqual([...out.tables].sort());
    }
  });
});

describe('compileView, custom mode', () => {
  const LAST_YEAR = { custom: { from: '2025-11-01', to: '2025-11-30' } };
  const now = { key: 'now', point: { measure: 'sales' } };
  const custom = (columns: unknown[], more: Record<string, unknown> = {}) => ({ mode: 'custom', custom_columns: columns, ...more });

  it('gives each column its own measure, dates and rule, and reads each data point once', () => {
    const out = compiled(custom([
      now,
      { key: 'ly', point: { measure: 'sales', period: LAST_YEAR } },
      { key: 'diff', point: { measure: 'sales' }, against: { measure: 'sales', period: LAST_YEAR } },
      { key: 'pct', label: 'Growth', point: { measure: 'sales' }, against: { measure: 'sales', period: LAST_YEAR }, show: 'percent' },
      {
        key: 'share', expression: 'a / b * 100', format: 'percent',
        points: { a: { measure: 'sales', where: { dimension: 'product', cmp: 'in', values: ['P1'] } }, b: { measure: 'sales' } },
      },
    ]));
    const thisMonth = '"sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\'';
    const lastYear = '"sale_date" >= DATE \'2025-11-01\' AND "sale_date" < DATE \'2025-12-01\'';
    expect(out.sql).toBe([
      'WITH g AS (',
      'SELECT f."branch_code" AS "code", CAST(SUM(f."amount") FILTER (WHERE f."__w1") AS DOUBLE) AS "p1", '
        + 'CAST(SUM(f."amount") FILTER (WHERE f."__w2") AS DOUBLE) AS "p2", '
        + 'CAST(SUM(f."amount") FILTER (WHERE f."__w1" AND CAST(f."product_code" AS VARCHAR) IN (\'P1\')) AS DOUBLE) AS "p3", 0 AS "__total"',
      `FROM (SELECT *, (${thisMonth}) AS "__w1", (${lastYear}) AS "__w2" FROM "sales_lines" WHERE (${thisMonth}) OR (${lastYear})) AS f`,
      'GROUP BY f."branch_code"',
      '), v AS (',
      'SELECT g.*, CAST("p1" AS DOUBLE) AS "c__now", CAST("p2" AS DOUBLE) AS "c__ly", '
        + 'CAST(COALESCE("p1", 0) - COALESCE("p2", 0) AS DOUBLE) AS "c__diff", '
        + 'CAST((COALESCE("p1", 0) - "p2") / NULLIF(abs("p2"), 0) AS DOUBLE) AS "c__pct", '
        + 'CAST(((("p3") / NULLIF(("p1"), 0)) * 100) AS DOUBLE) AS "c__share"',
      'FROM g',
      '), r AS (',
      'SELECT v.*, row_number() OVER (PARTITION BY "__total" ORDER BY round(COALESCE("c__now", 0), 6) DESC, "code" ASC) AS "__rn",',
      'CAST(sum(CASE WHEN "__total" = 0 THEN 1 ELSE 0 END) OVER () AS INTEGER) AS "__rows"',
      'FROM v',
      ')',
      'SELECT * EXCLUDE ("__rn", "p1", "p2", "p3") FROM r',
      'WHERE "__total" = 1 OR ("__rn" > 0 AND "__rn" <= 200)',
      'ORDER BY "__total" DESC, "__rn" ASC',
    ].join('\n'));
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'c__now', 'c__ly', 'c__diff', 'c__pct', 'c__share', '__total', '__rows']);
    expect(out.columns[1]).toMatchObject({ kind: 'measure', custom: 'now', label: 'Sales', measure: 'sales', format: 'currency', period: { from: '2026-11-01', to: '2026-12-01', days: 30, label: '2026-11-01 to 2026-11-30' } });
    expect(out.columns[3]).toMatchObject({ custom: 'diff', label: 'Sales Variance', format: 'currency', period: null });
    expect(out.columns[4]).toMatchObject({ custom: 'pct', label: 'Growth', format: 'percent' });
    expect(out.columns[5]).toEqual({ name: 'c__share', kind: 'measure', custom: 'share', label: 'share', format: 'percent', period: null });
    expect(out.window).toEqual({ from: '2025-11-01', to: '2026-12-01' });
    expect(out.windows).toEqual([{ from: '2026-11-01', to: '2026-12-01' }, { from: '2025-11-01', to: '2025-12-01' }]);
    expect(out.months).toEqual({ from: '2025-11', to: '2026-11' });
    expect(out.buckets).toEqual([]);
  });

  it('leaves a hidden column out of the result and still sorts by it', () => {
    const out = compiled(custom(
      [{ key: 'a', point: { measure: 'sales' }, hidden: true }, { key: 'b', point: { measure: 'qty' } }],
      { sort: { by: 'column.a', dir: 'asc' } },
    ));
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'c__b', '__total', '__rows']);
    expect(out.sql).toContain('ORDER BY round(COALESCE("c__a", 0), 6) ASC, "code" ASC');
    expect(out.sql).toContain('SELECT * EXCLUDE ("__rn", "c__a", "p1", "p2") FROM r');
    const unsorted = compiled(custom([{ key: 'a', point: { measure: 'sales' }, hidden: true }, { key: 'b', point: { measure: 'qty' } }]));
    expect(unsorted.sql).toContain('ORDER BY round(COALESCE("c__b", 0), 6) DESC');
  });

  it('works a formula measure and a snapshot measure out over the point\'s own dates', () => {
    const gp = compiled(custom([{ key: 'gp_ly', point: { measure: 'gp', period: LAST_YEAR } }]));
    expect(gp.sql).toContain('/ NULLIF((SUM(f."amount") FILTER (WHERE f."__w1")), 0)) AS DOUBLE) AS "p1"');
    expect(gp.sql).toContain('(SUM(f."cost") FILTER (WHERE f."__w1"))');
    expect(gp.columns[1]).toMatchObject({ measure: 'gp', format: 'percent' });
    const soh = compiled(custom([{ key: 'stock', point: { measure: 'soh' } }, now]));
    expect(soh.sql).toContain('CAST(SUM(f."qty") FILTER (WHERE f."__l1") AS DOUBLE) AS "p1"');
    const within = '"sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\'';
    expect(soh.sql).toContain(`FROM (SELECT *, (${within}) AS "__w1", ("sale_date" = (SELECT MAX("sale_date") FROM "sales_lines" WHERE ${within})) AS "__l1" FROM "sales_lines" WHERE (${within})) AS f`);
    expect(compiled(custom([now])).sql).not.toContain('"__l1"');
  });

  it('takes the drill path, properties, a rule through a parent dimension and the total row', () => {
    const out = compiled(custom(
      [{ key: 'kept', point: { measure: 'sales', where: { dimension: 'department', cmp: 'not_in', values: ['D1'] } } }],
      { group_by: 'product', properties: ['name'], path: [{ dimension: 'branch', selected: ['4'] }], options: { total_row: true } },
    ));
    expect(out.sql).toContain('FILTER (WHERE f."__w1" AND ("d_product"."dept" IS NULL OR CAST("d_product"."dept" AS VARCHAR) NOT IN (\'D1\')))');
    expect(out.sql).toContain('CASE WHEN GROUPING(f."product_code") = 0 THEN any_value("d_product"."name") END AS "prop__name"');
    expect(out.sql).toContain('WHERE CAST(f."branch_code" AS VARCHAR) IN (\'4\')');
    expect(out.sql).toContain('GROUP BY GROUPING SETS ((f."product_code"), ())');
    expect(out.sql).toContain('CAST(GROUPING(f."product_code") AS INTEGER) AS "__total"');
    expect(out.tables).toEqual(['sales_lines', 'products']);
  });

  it('adds sum and average rows and hides zero rows over the shown columns', () => {
    const out = compiled(custom([now, { key: 'h', point: { measure: 'qty' }, hidden: true }], { options: { sum_row: true, average_row: true, hide_zero_rows: true } }));
    expect(out.sql).toContain('SELECT avg("c__now") AS "c__now", 3 AS "__total"');
    expect(out.sql).toContain('SELECT sum("c__now") AS "c__now", 4 AS "__total"');
    expect(out.sql).toContain('WHERE "__total" = 1 OR (COALESCE("c__now", 0) <> 0)');
  });

  it.each([
    [custom([]), 'bad_custom_column'],
    [{ mode: 'custom' }, 'bad_custom_column'],
    [custom([now, now]), 'bad_custom_column'],
    [custom([{ key: 'two words', point: { measure: 'sales' } }]), 'bad_custom_column'],
    [custom([{ key: 'x' }]), 'bad_custom_column'],
    [custom([{ key: 'x', point: { measure: 'sales' }, expression: 'a', points: { a: { measure: 'sales' } } }]), 'bad_custom_column'],
    [custom([{ key: 'x', point: { measure: 'sales' }, show: 'percent' }]), 'bad_custom_column'],
    [custom([{ key: 'x', point: { measure: 'sales' }, against: { measure: 'qty' }, show: 'ratio' }]), 'bad_custom_column'],
    [custom([{ key: 'x', expression: 'a / b', points: { a: { measure: 'sales' } } }]), 'bad_custom_column'],
    [custom([{ key: 'x', expression: 'a', points: { a: { measure: 'sales' } }, format: 'money' }]), 'bad_custom_column'],
    [custom([{ key: 'x', expression: '1 + 1' }]), 'bad_custom_column'],
    [custom([{ key: 'x', point: { measure: 'sales' }, hidden: true }]), 'bad_custom_column'],
    [custom([{ key: 'x', point: { measure: 'sales', where: 'branch 4' } }]), 'bad_custom_column'],
    [custom([{ key: 'x', expression: 'a +', points: { a: { measure: 'sales' } } }]), 'formula_syntax'],
    [custom([{ key: 'x', point: { measure: 'nope' } }]), 'unknown_measure'],
    [custom([{ key: 'x', point: { measure: 'ordered' } }]), 'dimension_not_on_stream'],
    [custom([{ key: 'x', point: { measure: 'fill' } }]), 'dimension_not_on_stream'],
    [custom([{ key: 'x', point: { measure: 'sales', period: { named: 'nope' } } }]), 'unknown_period'],
    [custom([{ key: 'x', point: { measure: 'sales', where: { dimension: 'customer', cmp: 'in', values: ['C1'] } } }]), 'dimension_not_on_stream'],
    [custom([now], { filters: { op: 'and', rules: [{ measure: 'sales', cmp: '>', value: 0 }] } }), 'measure_filter_unsupported'],
    [custom([now], { options: { activity: 'all' } }), 'option_unsupported'],
    [custom([now], { options: { others_row: true } }), 'option_unsupported'],
    [custom([now], { sort: { by: 'total.sales', dir: 'desc' } }), 'bad_sort'],
    [custom([now], { sort: { by: 'column.nope', dir: 'desc' } }), 'bad_sort'],
  ])('refuses %j with %s', (change, reason) => {
    expect(refusal(change as Record<string, unknown>)).toBe(reason);
  });

  it('is answered from a rollup when every window is whole months', () => {
    const roll = (columns: unknown[]) => compileRollupView(fixtureModel(), { ...base, ...custom(columns) } as ViewState, { today: TODAY });
    const small = roll([now, { key: 'n', point: { measure: 'lines', period: LAST_YEAR } }]);
    expect(small.ok && small.rollups).toEqual([{ stream: 'sales', rollup: 'by_branch', table: 'sales_month_branch' }]);
    expect(small.ok && small.sql).toContain('CAST(COALESCE(SUM(f."line_count") FILTER (WHERE f."__w2"), 0) AS DOUBLE) AS "p2"');
    expect(small.ok && small.sql).toContain('FROM "sales_month_branch" WHERE ("month" >= DATE \'2026-11-01\'');
    const wide = roll([{ key: 'p', point: { measure: 'sales', where: { dimension: 'product', cmp: 'in', values: ['P1'] } } }]);
    expect(wide.ok && wide.rollups).toEqual([{ stream: 'sales', rollup: 'by_product_branch', table: 'sales_month_product_branch' }]);
    const week = roll([now, { key: 'w', point: { measure: 'sales', period: { custom: { from: '2026-11-02', to: '2026-11-08' } } } }]);
    expect(week.ok ? 'did not refuse' : week.reason).toBe('no_rollup');
  });
});

describe('compileView, a custom view with points of another stream', () => {
  const LAST_YEAR = { custom: { from: '2025-11-01', to: '2025-11-30' } };
  const custom = (columns: unknown[], more: Record<string, unknown> = {}) => ({ mode: 'custom', group_by: 'product', custom_columns: columns, ...more });
  const now = { key: 'now', point: { measure: 'sales' } };
  const ord = { key: 'ord', point: { measure: 'ordered' } };
  const salesNow = '"sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\'';
  const ordNow = '"order_date" >= DATE \'2026-11-01\' AND "order_date" < DATE \'2026-12-01\'';
  const ordLy = '"order_date" >= DATE \'2025-11-01\' AND "order_date" < DATE \'2025-12-01\'';

  it('reads each stream in its own stage, over only the windows its points use, and folds them to one row per member', () => {
    const out = compiled(custom([
      now,
      ord,
      { key: 'ord_ly', point: { measure: 'ordered', period: LAST_YEAR } },
      { key: 'share', expression: 'a / b', format: 'percent', points: { a: { measure: 'sales' }, b: { measure: 'ordered' } } },
    ], { properties: ['name'], options: { total_row: true } }));
    const stage = (points: string) => 'SELECT f."product_code" AS "code", CASE WHEN GROUPING(f."product_code") = 0 THEN any_value("d_product"."name") END AS "prop__name", '
      + `${points}, CAST(GROUPING(f."product_code") AS INTEGER) AS "__total"`;
    expect(out.sql).toBe([
      'WITH s1 AS (',
      stage('CAST(SUM(f."amount") FILTER (WHERE f."__w1") AS DOUBLE) AS "p1"'),
      `FROM (SELECT *, (${salesNow}) AS "__w1" FROM "sales_lines" WHERE (${salesNow})) AS f`,
      'LEFT JOIN "products" AS "d_product" ON "d_product"."code" = f."product_code"',
      'GROUP BY GROUPING SETS ((f."product_code"), ())',
      '), s2 AS (',
      stage('CAST(SUM(f."amount") FILTER (WHERE f."__w1") AS DOUBLE) AS "p2", CAST(SUM(f."amount") FILTER (WHERE f."__w2") AS DOUBLE) AS "p3"'),
      `FROM (SELECT *, (${ordNow}) AS "__w1", (${ordLy}) AS "__w2" FROM "order_lines" WHERE (${ordNow}) OR (${ordLy})) AS f`,
      'LEFT JOIN "products" AS "d_product" ON "d_product"."code" = f."product_code"',
      'GROUP BY GROUPING SETS ((f."product_code"), ())',
      '), g AS (',
      'SELECT "code", any_value("prop__name") AS "prop__name", any_value("p1") AS "p1", any_value("p2") AS "p2", any_value("p3") AS "p3", "__total"',
      'FROM (SELECT * FROM s1 UNION ALL BY NAME SELECT * FROM s2) AS u',
      'GROUP BY "code", "__total"',
      '), v AS (',
      'SELECT g.*, CAST("p1" AS DOUBLE) AS "c__now", CAST("p2" AS DOUBLE) AS "c__ord", CAST("p3" AS DOUBLE) AS "c__ord_ly", '
        + 'CAST((("p1") / NULLIF(("p2"), 0)) AS DOUBLE) AS "c__share"',
      'FROM g',
      '), r AS (',
      'SELECT v.*, row_number() OVER (PARTITION BY "__total" ORDER BY round(COALESCE("c__now", 0), 6) DESC, "code" ASC) AS "__rn",',
      'CAST(sum(CASE WHEN "__total" = 0 THEN 1 ELSE 0 END) OVER () AS INTEGER) AS "__rows"',
      'FROM v',
      ')',
      'SELECT * EXCLUDE ("__rn", "p1", "p2", "p3") FROM r',
      'WHERE "__total" = 1 OR ("__rn" > 0 AND "__rn" <= 200)',
      'ORDER BY "__total" DESC, "__rn" ASC',
    ].join('\n'));
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'prop__name', 'c__now', 'c__ord', 'c__ord_ly', 'c__share', '__total', '__rows']);
    expect(out.columns[3]).toMatchObject({ kind: 'measure', custom: 'ord', label: 'Ordered', measure: 'ordered' });
    expect(out.streams).toEqual(['sales', 'orders']);
    expect(out.windows).toEqual([{ from: '2026-11-01', to: '2026-12-01' }, { from: '2025-11-01', to: '2025-12-01' }]);
    expect(out.window).toEqual({ from: '2025-11-01', to: '2026-12-01' });
    expect(out.tables).toEqual(['sales_lines', 'products', 'order_lines']);
  });

  it('always reads the view\'s own stream, so its members are listed even when no point reads it', () => {
    const out = compiled(custom([ord]));
    expect(out.sql).toContain(`WITH s1 AS (\nSELECT f."product_code" AS "code", 0 AS "__total"\nFROM (SELECT * FROM "sales_lines" WHERE ${salesNow}) AS f\nGROUP BY f."product_code"\n), s2 AS (`);
    expect(out.sql).toContain('FROM (SELECT * FROM s1 UNION ALL BY NAME SELECT * FROM s2) AS u');
    expect(out.streams).toEqual(['sales', 'orders']);
  });

  it('applies the drill path to every stream, and a point\'s rule to its own stream', () => {
    const { sql } = compiled(custom([now, { key: 'p2o', point: { measure: 'ordered', where: { dimension: 'product', cmp: 'in', values: ['P2'] } } }], {
      path: [{ dimension: 'product', selected: ['P1'] }],
    }));
    expect(sql.split('WHERE CAST(f."product_code" AS VARCHAR) IN (\'P1\')\nGROUP BY f."product_code"')).toHaveLength(3);
    expect(sql).toContain('CAST(SUM(f."amount") FILTER (WHERE f."__w1" AND CAST(f."product_code" AS VARCHAR) IN (\'P2\')) AS DOUBLE) AS "p2"');
  });

  it('leaves a custom view of one stream with no stage per stream', () => {
    const { sql, streams } = compiled(custom([now]));
    expect(sql.startsWith('WITH g AS (\n')).toBe(true);
    expect(sql).not.toContain('UNION ALL BY NAME');
    expect(streams).toBeUndefined();
  });

  it('is answered from a rollup of each stream', () => {
    const out = compileRollupView(fixtureModel(), { ...base, ...custom([now, ord]) } as ViewState, { today: TODAY });
    expect(out.ok && out.rollups).toEqual([
      { stream: 'sales', rollup: 'by_product_branch', table: 'sales_month_product_branch' },
      { stream: 'orders', rollup: 'by_product', table: 'orders_month_product' },
    ]);
  });

  it('reads a formula point that mixes streams as one point per stream, and works the formula out from them', () => {
    const out = compiled(custom([now, { key: 'f', point: { measure: 'fill' } }]));
    // The formula's sales is the same data point as the "now" column, so it is read once.
    expect(out.sql).toContain('CAST(SUM(f."amount") FILTER (WHERE f."__w1") AS DOUBLE) AS "p1", 0 AS "__total"\nFROM (SELECT *, ("sale_date"');
    expect(out.sql).toContain('CAST(SUM(f."amount") FILTER (WHERE f."__w1") AS DOUBLE) AS "p2", 0 AS "__total"\nFROM (SELECT *, ("order_date"');
    expect(out.sql).toContain('SELECT g.*, CAST("p1" AS DOUBLE) AS "c__now", CAST((("p1") / NULLIF(("p2"), 0)) AS DOUBLE) AS "c__f"');
    expect(out.columns[2]).toMatchObject({ name: 'c__f', kind: 'measure', custom: 'f', label: 'Fill rate', measure: 'fill', format: 'percent' });
    expect(out.streams).toEqual(['sales', 'orders']);
  });

  it('compares a formula that mixes streams across two periods, each period from its own points', () => {
    const { sql } = compiled(custom([{ key: 'fd', point: { measure: 'fill' }, against: { measure: 'fill', period: LAST_YEAR } }]));
    expect(sql).toContain('CAST(COALESCE((("p1") / NULLIF(("p2"), 0)), 0) - COALESCE((("p3") / NULLIF(("p4"), 0)), 0) AS DOUBLE) AS "c__fd"');
    expect(sql).toContain(`FROM (SELECT *, (${ordNow}) AS "__w1", (${ordLy}) AS "__w2" FROM "order_lines" WHERE (${ordNow}) OR (${ordLy})) AS f`);
  });

  it('puts the rule of a formula point that mixes streams on each stream\'s point', () => {
    const { sql } = compiled(custom([{ key: 'f', point: { measure: 'fill', where: { dimension: 'product', cmp: 'in', values: ['P2'] } } }]));
    expect(sql.split('CAST(SUM(f."amount") FILTER (WHERE f."__w1" AND CAST(f."product_code" AS VARCHAR) IN (\'P2\')) AS DOUBLE)')).toHaveLength(3);
  });

  it('nests a custom view of two streams, each level grouped in each stream\'s stage', () => {
    const out = compiled(custom([now, ord], { levels: ['department'], options: { total_row: true } }));
    const head = (point: string) => 'SELECT CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END AS "lv1", '
      + 'CASE WHEN GROUPING(CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END) = 0 THEN any_value("d_department"."name") END AS "lvn1", f."product_code" AS "code", '
      + `CAST(SUM(f."amount") FILTER (WHERE f."__w1") AS DOUBLE) AS "${point}", CAST(GROUPING(CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> '' THEN "d_product"."dept" END) AS INTEGER) AS "__total", `
      + 'CAST(2 - (GROUPING(CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END) + GROUPING(f."product_code")) AS INTEGER) AS "__level"';
    expect(out.sql).toContain(`WITH s1 AS (\n${head('p1')}\nFROM (SELECT *, (${salesNow})`);
    expect(out.sql).toContain(`), s2 AS (\n${head('p2')}\nFROM (SELECT *, (${ordNow})`);
    expect(out.sql.split('GROUP BY GROUPING SETS ((CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END), (CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END, f."product_code"), ())')).toHaveLength(3);
    expect(out.sql).toContain([
      '), g AS (',
      'SELECT "lv1", any_value("lvn1") AS "lvn1", "code", any_value("p1") AS "p1", any_value("p2") AS "p2", "__total", "__level"',
      'FROM (SELECT * FROM s1 UNION ALL BY NAME SELECT * FROM s2) AS u',
      'GROUP BY "lv1", "code", "__total", "__level"',
    ].join('\n'));
    expect(out.sql).toContain('FROM (SELECT v.*, max(CASE WHEN "__level" = 1 THEN "c__now" END) OVER (PARTITION BY "lv1") AS "__k1" FROM v) AS k');
    expect(out.columns.map((c) => c.name)).toEqual(['lv1', 'lvn1', 'code', 'c__now', 'c__ord', '__total', '__level', '__rows']);
    expect(out.streams).toEqual(['sales', 'orders']);
  });

  it('blanks a property on a level\'s row of a nested custom view of two streams, with no total row', () => {
    const { sql } = compiled(custom([now, ord], { levels: ['department'], properties: ['name'] }));
    expect(sql.split('CASE WHEN GROUPING(f."product_code") = 0 THEN any_value("d_product"."name") END AS "prop__name"')).toHaveLength(3);
    expect(sql).toContain('0 AS "__total", CAST(2 - ');
  });

  it.each([
    [custom([now, ord], { levels: ['branch'] }), 'dimension_not_on_stream'],
    [custom([now, ord], { levels: ['department'], options: { sum_row: true } }), 'option_unsupported'],
    [custom([now, ord], { group_by: 'branch' }), 'dimension_not_on_stream'],
    [custom([now, { key: 'o', point: { measure: 'ordered', where: { dimension: 'branch', cmp: 'in', values: ['4'] } } }]), 'dimension_not_on_stream'],
    [custom([now, { key: 'f', point: { measure: 'fill', where: { dimension: 'branch', cmp: 'in', values: ['4'] } } }]), 'dimension_not_on_stream'],
  ])('refuses %j with %s', (change, reason) => {
    expect(refusal(change as Record<string, unknown>)).toBe(reason);
  });
});

describe('compileView, period variance mode', () => {
  const view = { mode: 'period_variance', measures: ['sales'], period: { preset: 'rolling_3' } };
  const cur = '"sale_date" >= DATE \'2026-09-01\' AND "sale_date" < DATE \'2026-12-01\'';
  const prev = '"sale_date" >= DATE \'2025-09-01\' AND "sale_date" < DATE \'2025-12-01\'';

  it('sets each period beside the period at the same place in the comparison window', () => {
    const out = compiled(view);
    expect(out.columns.map((c) => c.name)).toEqual([
      'code',
      'b1__sales', 'pb1__sales', 'bv1__sales', 'bvp1__sales',
      'b2__sales', 'pb2__sales', 'bv2__sales', 'bvp2__sales',
      'b3__sales', 'pb3__sales', 'bv3__sales', 'bvp3__sales',
      'm__sales', 'prev__sales', 'var__sales', 'varp__sales', '__total', '__rows',
    ]);
    expect(out.sql).toContain(
      `FROM (SELECT *, CASE WHEN ${cur} THEN CASE WHEN "sale_date" < DATE '2026-10-01' THEN 1 WHEN "sale_date" < DATE '2026-11-01' THEN 2 WHEN "sale_date" < DATE '2026-12-01' THEN 3 END END AS "__b", `
        + `CASE WHEN ${prev} THEN CASE WHEN "sale_date" < DATE '2025-10-01' THEN 1 WHEN "sale_date" < DATE '2025-11-01' THEN 2 WHEN "sale_date" < DATE '2025-12-01' THEN 3 END END AS "__pb", `
        + `(${cur}) AS "__cur", (${prev}) AS "__prev" FROM "sales_lines" WHERE (${cur}) OR (${prev})) AS f`,
    );
    expect(out.sql).toContain('GROUP BY f."branch_code", f."__b", f."__pb", f."__cur", f."__prev") AS f');
    expect(out.sql).toContain('CAST(SUM(f."__v0") FILTER (WHERE f."__b" = 2) AS DOUBLE) AS "b2__sales", CAST(SUM(f."__v0") FILTER (WHERE f."__pb" = 2) AS DOUBLE) AS "pb2__sales"');
    expect(out.sql).toContain('CAST(SUM(f."__v0") FILTER (WHERE f."__cur") AS DOUBLE) AS "m__sales", CAST(SUM(f."__v0") FILTER (WHERE f."__prev") AS DOUBLE) AS "prev__sales"');
    expect(out.sql).toContain('COALESCE("b3__sales", 0) - COALESCE("pb3__sales", 0) AS "bv3__sales", (COALESCE("b3__sales", 0) - "pb3__sales") / NULLIF(abs("pb3__sales"), 0) AS "bvp3__sales"');
    expect(out.sql).toContain('ORDER BY round(COALESCE("m__sales", 0), 6) DESC, "code" ASC');
    expect(out.columns[1]).toMatchObject({ label: 'Sales Sep 2026', part: 'current', bucket: 1, period: { from: '2026-09-01', to: '2026-10-01' } });
    expect(out.columns[2]).toMatchObject({ label: 'Sales Sep 2025', part: 'previous', bucket: 1, period: { from: '2025-09-01', to: '2025-10-01' } });
    expect(out.columns[4]).toMatchObject({ label: 'Sales Sep 2026 Variance %', format: 'percent', part: 'variance_pct', bucket: 1, period: { from: '2026-09-01' } });
    expect(out.columns[13]).toMatchObject({ name: 'm__sales', label: 'Sales Total', part: 'current' });
    expect(out.columns[13]?.bucket).toBeUndefined();
    expect(out.comparison).toEqual({ from: '2025-09-01', to: '2025-12-01' });
    expect(out.buckets.map((b) => b.label)).toEqual(['Sep 2026', 'Oct 2026', 'Nov 2026']);
    expect(out.months).toEqual({ from: '2025-09', to: '2026-11' });
  });

  it('pairs periods by their place, and lists the newest first when reversed', () => {
    const out = compiled({ ...view, compare: 'previous_period', options: { reverse_periods: true } });
    expect(out.comparison).toEqual({ from: '2026-06-01', to: '2026-09-01' });
    expect(out.columns.slice(1, 3).map((c) => [c.name, c.label])).toEqual([['b3__sales', 'Sales Nov 2026'], ['pb3__sales', 'Sales Aug 2026']]);
  });

  it('sorts by one period and filters on the variance of the whole period', () => {
    const { sql } = compiled({
      ...view,
      sort: { by: 'period.2.sales', dir: 'asc' },
      filters: { op: 'and', rules: [{ measure: 'sales', of: 'variance', cmp: '<', value: 0 }] },
    });
    expect(sql).toContain('ORDER BY round(COALESCE("b2__sales", 0), 6) ASC, "code" ASC');
    expect(sql).toContain('FROM v\nWHERE "__total" = 1 OR ("var__sales" < 0)\n)');
  });

  it('reads a snapshot measure on the latest day of each period of both windows', () => {
    const { sql } = compiled({ ...view, measures: ['soh'] });
    expect(sql).toContain('CAST(SUM(f."qty") FILTER (WHERE f."__b" = 1 AND f."__last") AS DOUBLE) AS "b1__soh", CAST(SUM(f."qty") FILTER (WHERE f."__pb" = 1 AND f."__plast") AS DOUBLE) AS "pb1__soh"');
    const months = (year: number): string => `CASE WHEN "sale_date" < DATE '${year}-10-01' THEN 1 WHEN "sale_date" < DATE '${year}-11-01' THEN 2 WHEN "sale_date" < DATE '${year}-12-01' THEN 3 END`;
    const day = (within: string): string => `SELECT MAX("sale_date") FROM "sales_lines" WHERE ${within}`;
    expect(sql).toContain(
      `("sale_date" IN (${day(cur)} GROUP BY ${months(2026)})) AS "__last", ("sale_date" = (${day(cur)})) AS "__lastc", `
        + `("sale_date" IN (${day(prev)} GROUP BY ${months(2025)})) AS "__plast", ("sale_date" = (${day(prev)})) AS "__lastp" FROM "sales_lines" WHERE (${cur}) OR (${prev})) AS f`,
    );
  });

  it('refuses a comparison window that cuts into a different number of periods', () => {
    expect(refusal({ ...view, compare: { period: { custom: { from: '2025-01-01', to: '2025-02-28' } } } })).toBe('option_unsupported');
    expect(refusal({ ...view, compare: 'last_decade' })).toBe('option_unsupported');
  });

  it('is answered from a rollup when the periods are whole months', () => {
    const out = compileRollupView(fixtureModel(), { ...base, ...view } as ViewState, { today: TODAY });
    expect(out.ok && out.rollups).toEqual([{ stream: 'sales', rollup: 'by_branch', table: 'sales_month_branch' }]);
    expect(out.ok && out.sql).toContain('FROM "sales_month_branch" WHERE');
  });
});

describe('compileView, nested rows', () => {
  const nested = { group_by: 'product', levels: ['branch'] };

  it('groups every level in the same pass and returns each row under the row above it', () => {
    const out = compiled({ ...nested, limit: 50, options: { total_row: true } });
    expect(out.sql).toBe([
      'WITH g AS (',
      'SELECT f."branch_code" AS "lv1", f."product_code" AS "code", CAST(SUM(f."amount") AS DOUBLE) AS "m__sales", '
        + 'CAST(GROUPING(f."branch_code") AS INTEGER) AS "__total", '
        + 'CAST(2 - (GROUPING(f."branch_code") + GROUPING(f."product_code")) AS INTEGER) AS "__level"',
      'FROM (SELECT * FROM "sales_lines" WHERE "sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\') AS f',
      'GROUP BY GROUPING SETS ((f."branch_code"), (f."branch_code", f."product_code"), ())',
      '), r AS (',
      'SELECT k.*, row_number() OVER (PARTITION BY "__total" ORDER BY round(COALESCE("__k1", 0), 6) DESC, "lv1" ASC NULLS LAST, ("__level" > 1) ASC, '
        + 'round(COALESCE("m__sales", 0), 6) DESC, "code" ASC) AS "__rn",',
      'CAST(sum(CASE WHEN "__total" = 0 THEN 1 ELSE 0 END) OVER () AS INTEGER) AS "__rows"',
      'FROM (SELECT g.*, max(CASE WHEN "__level" = 1 THEN "m__sales" END) OVER (PARTITION BY "lv1") AS "__k1" FROM g) AS k',
      ')',
      'SELECT * EXCLUDE ("__rn", "__k1") FROM r',
      'WHERE "__total" = 1 OR ("__rn" > 0 AND "__rn" <= 50)',
      'ORDER BY "__total" DESC, "__rn" ASC',
    ].join('\n'));
    expect(out.columns.map((c) => c.name)).toEqual(['lv1', 'code', 'm__sales', '__total', '__level', '__rows']);
    expect(out.columns[0]).toEqual({ name: 'lv1', kind: 'level', label: 'Branch', dimension: 'branch', level: 1 });
    expect(out.tables).toEqual(['sales_lines']);
  });

  it('takes a level from a parent dimension and names it where it has a name', () => {
    const out = compiled({ group_by: 'product', levels: ['branch', 'department'], properties: ['name'], sort: { by: 'code', dir: 'desc' } });
    expect(out.sql).toContain(
      'SELECT f."branch_code" AS "lv1", CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END AS "lv2", '
        + 'CASE WHEN GROUPING(CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END) = 0 THEN any_value("d_department"."name") END AS "lvn2", f."product_code" AS "code", '
        + 'CASE WHEN GROUPING(f."product_code") = 0 THEN any_value("d_product"."name") END AS "prop__name", '
        + 'CAST(SUM(f."amount") AS DOUBLE) AS "m__sales", 0 AS "__total", '
        + 'CAST(3 - (GROUPING(f."branch_code") + GROUPING(CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END) + GROUPING(f."product_code")) AS INTEGER) AS "__level"',
    );
    expect(out.sql).toContain('GROUP BY GROUPING SETS ((f."branch_code"), (f."branch_code", CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END), (f."branch_code", CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END, f."product_code"))');
    // Sorted by code, each level is in code order and no subtotal is looked up.
    expect(out.sql).toContain(
      'SELECT g.*, row_number() OVER (PARTITION BY "__total" ORDER BY "lv1" DESC NULLS LAST, ("__level" > 1) ASC, '
        + '"lv2" DESC NULLS LAST, ("__level" > 2) ASC, "code" DESC NULLS LAST, "code" ASC) AS "__rn",',
    );
    expect(out.sql).toContain('FROM g\n)\nSELECT * EXCLUDE ("__rn") FROM r');
    expect(out.columns.map((c) => c.name)).toEqual(['lv1', 'lv2', 'lvn2', 'code', 'prop__name', 'm__sales', '__total', '__level', '__rows']);
    expect(out.columns[2]).toEqual({ name: 'lvn2', kind: 'level', label: 'Department Name', dimension: 'department', level: 2, property: 'name' });
    expect(out.tables).toEqual(['sales_lines', 'products', 'departments']);
  });

  it('orders each level by its own figure in the column the view is sorted on', () => {
    const { sql } = compiled({ ...nested, mode: 'variance', levels: ['department', 'branch'], sort: { by: 'variance.sales', dir: 'asc' } });
    expect(sql).toContain(
      'FROM (SELECT v.*, max(CASE WHEN "__level" = 1 THEN "var__sales" END) OVER (PARTITION BY "lv1") AS "__k1", '
        + 'max(CASE WHEN "__level" = 2 THEN "var__sales" END) OVER (PARTITION BY "lv1", "lv2") AS "__k2" FROM v) AS k',
    );
    expect(sql).toContain(
      'ORDER BY round(COALESCE("__k1", 0), 6) ASC, "lv1" ASC NULLS LAST, ("__level" > 1) ASC, round(COALESCE("__k2", 0), 6) ASC, "lv2" ASC NULLS LAST, ("__level" > 2) ASC, '
        + 'round(COALESCE("var__sales", 0), 6) ASC, "code" ASC) AS "__rn",',
    );
    expect(sql).toContain('SELECT * EXCLUDE ("__rn", "__k1", "__k2") FROM r');
  });

  it('nests a custom view the same way', () => {
    const out = compiled({ ...nested, mode: 'custom', custom_columns: [{ key: 'now', point: { measure: 'sales' } }], options: { total_row: true } });
    expect(out.sql).toContain('GROUP BY GROUPING SETS ((f."branch_code"), (f."branch_code", f."product_code"), ())');
    expect(out.sql).toContain('FROM (SELECT v.*, max(CASE WHEN "__level" = 1 THEN "c__now" END) OVER (PARTITION BY "lv1") AS "__k1" FROM v) AS k');
    expect(out.sql).toContain('SELECT * EXCLUDE ("__rn", "p1", "__k1") FROM r');
    expect(out.columns.map((c) => c.name)).toEqual(['lv1', 'code', 'c__now', '__total', '__level', '__rows']);
  });

  it('is answered from a rollup that holds the level', () => {
    const out = compileRollupView(fixtureModel(), { ...base, levels: ['product'] } as ViewState, { today: TODAY });
    expect(out.ok && out.rollups).toEqual([{ stream: 'sales', rollup: 'by_product_branch', table: 'sales_month_product_branch' }]);
  });

  it.each([
    [{ levels: [] }, 'bad_levels'],
    [{ levels: 'branch' }, 'bad_levels'],
    [{ levels: [7] }, 'bad_levels'],
    [{ levels: ['branch'] }, 'bad_levels'],
    [{ ...nested, levels: ['branch', 'branch'] }, 'bad_levels'],
    [{ ...nested, levels: ['branch', 'department', 'customer', 'branch', 'department', 'customer'] }, 'bad_levels'],
    [{ ...nested, levels: ['nope'] }, 'unknown_dimension'],
    [{ ...nested, levels: ['customer'] }, 'dimension_not_on_stream'],
    [{ ...nested, options: { activity: 'all' } }, 'option_unsupported'],
    [{ ...nested, options: { others_row: true } }, 'option_unsupported'],
    [{ ...nested, options: { average_row: true } }, 'option_unsupported'],
    [{ ...nested, options: { sum_row: true } }, 'option_unsupported'],
    [{ ...nested, options: { hide_zero_rows: true } }, 'option_unsupported'],
    [{ ...nested, filters: { op: 'and', rules: [{ measure: 'sales', cmp: '>=', value: 1000 }] } }, 'measure_filter_unsupported'],
    [{ ...nested, mode: 'custom', custom_columns: [{ key: 'now', point: { measure: 'sales' } }], options: { sum_row: true } }, 'option_unsupported'],
    [{ ...nested, mode: 'transaction' }, 'option_unsupported'],
    [{ ...nested, mode: 'matrix', across: { dimension: 'department' } }, 'option_unsupported'],
  ])('refuses %j with %s', (change, reason) => {
    expect(refusal(change)).toBe(reason);
  });

  it('refuses the long shape of a period view', () => {
    expect(refusal({ ...nested, mode: 'period', period: { preset: 'rolling_3' } }, { periodShape: 'long' })).toBe('option_unsupported');
    expect(compiled({ ...nested, mode: 'period', period: { preset: 'rolling_3' } }, { periodShape: 'wide' }).sql).toContain('AS "__level"');
  });
});

describe('compileView, nested rows across two streams', () => {
  const nested = { mode: 'stream', group_by: 'product', measures: ['sales', 'ordered'], levels: ['department'], options: { total_row: true } };
  const LEVELS = 'GROUP BY GROUPING SETS ((CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END), (CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END, f."product_code"), ())';

  it('groups every level in each stream\'s stage, and folds each level\'s rows apart from its members', () => {
    const out = compiled(nested);
    const head = (sum: string) => 'SELECT CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END AS "lv1", '
      + 'CASE WHEN GROUPING(CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END) = 0 THEN any_value("d_department"."name") END AS "lvn1", f."product_code" AS "code", '
      + `SUM(f."amount") AS "${sum}", CAST(GROUPING(CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> '' THEN "d_product"."dept" END) AS INTEGER) AS "__total", `
      + 'CAST(2 - (GROUPING(CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END) + GROUPING(f."product_code")) AS INTEGER) AS "__level"';
    expect(out.sql).toContain(`WITH s1 AS (\n${head('a__sales')}\nFROM (SELECT * FROM "sales_lines"`);
    expect(out.sql).toContain(`), s2 AS (\n${head('a__ordered')}\nFROM (SELECT * FROM "order_lines"`);
    expect(out.sql.split(LEVELS)).toHaveLength(3);
    expect(out.sql).toContain([
      '), g AS (',
      'SELECT "lv1", any_value("lvn1") AS "lvn1", "code", CAST(any_value("a__sales") AS DOUBLE) AS "m__sales", '
        + 'CAST(any_value("a__ordered") AS DOUBLE) AS "m__ordered", "__total", "__level"',
      'FROM (SELECT * FROM s1 UNION ALL BY NAME SELECT * FROM s2) AS u',
      'GROUP BY "lv1", "code", "__total", "__level"',
    ].join('\n'));
    // Each level sorts by its own subtotal, read off its own folded row.
    expect(out.sql).toContain('FROM (SELECT g.*, max(CASE WHEN "__level" = 1 THEN "m__sales" END) OVER (PARTITION BY "lv1") AS "__k1" FROM g) AS k');
    expect(out.columns.map((c) => c.name)).toEqual(['lv1', 'lvn1', 'code', 'm__sales', 'm__ordered', '__total', '__level', '__rows']);
    expect(out.columns[0]).toEqual({ name: 'lv1', kind: 'level', label: 'Department', dimension: 'department', level: 1 });
    expect(out.streams).toEqual(['sales', 'orders']);
  });

  it('blanks a property on a level\'s row, with or without a total row', () => {
    const { sql } = compiled({ ...nested, properties: ['name'], options: {} });
    expect(sql).toContain('CASE WHEN GROUPING(f."product_code") = 0 THEN any_value("d_product"."name") END AS "prop__name"');
    expect(sql).toContain('0 AS "__total", CAST(2 - ');
    expect(sql).toContain('GROUP BY GROUPING SETS ((CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END), (CASE WHEN CAST("d_product"."dept" AS VARCHAR) <> \'\' THEN "d_product"."dept" END, f."product_code"))\n');
  });

  it('nests a variance view of two streams and orders each level by its own variance', () => {
    const { sql } = compiled({ ...nested, mode: 'variance', sort: { by: 'variance.sales', dir: 'asc' } });
    expect(sql).toContain('FROM (SELECT v.*, max(CASE WHEN "__level" = 1 THEN "var__sales" END) OVER (PARTITION BY "lv1") AS "__k1" FROM v) AS k');
    expect(sql).toContain('GROUP BY "lv1", "code", "__total", "__level"');
  });

  it('nests a period view of two streams', () => {
    const out = compiled({ ...nested, mode: 'period', period: { preset: 'rolling_3' } });
    expect(out.sql).toContain('SUM(f."amount") FILTER (WHERE f."__b" = 2) AS "a2__ordered"');
    expect(out.columns.map((c) => c.name).slice(0, 3)).toEqual(['lv1', 'lvn1', 'code']);
  });

  it.each([
    [{ levels: ['branch'] }, 'dimension_not_on_stream'],
    [{ options: { average_row: true } }, 'option_unsupported'],
    [{ options: { sum_row: true } }, 'option_unsupported'],
    [{ options: { hide_zero_rows: true } }, 'option_unsupported'],
    [{ filters: { op: 'and', rules: [{ measure: 'ordered', cmp: '>', value: 0 }] } }, 'measure_filter_unsupported'],
  ])('refuses %j with %s, as a nested view of one stream does', (change, reason) => {
    expect(refusal({ ...nested, ...change })).toBe(reason);
  });
});

describe('compileView, member rules', () => {
  const LAST_FISCAL_YEAR = { custom: { from: '2025-07-01', to: '2026-06-30' } };
  const sold = { dimension: 'product', measure: 'sales', cmp: '>', value: 100, period: LAST_FISCAL_YEAR };
  const only = (rule: unknown) => ({ filters: { op: 'and', rules: [rule] } });

  it('keeps the rows of the members that pass a test over dates of their own', () => {
    const out = compiled(only(sold));
    expect(out.sql).toContain(
      'WHERE (CAST(f."product_code" AS VARCHAR) IN (SELECT CAST(f."product_code" AS VARCHAR) '
        + 'FROM (SELECT * FROM "sales_lines" WHERE "sale_date" >= DATE \'2025-07-01\' AND "sale_date" < DATE \'2026-07-01\') AS f '
        + 'GROUP BY f."product_code" HAVING SUM(f."amount") > 100))',
    );
    // The view still groups by branch over its own month, and the months read cover the rule's dates.
    expect(out.sql).toContain('GROUP BY f."branch_code"\n');
    expect(out.window).toEqual({ from: '2026-11-01', to: '2026-12-01' });
    expect(out.ruleWindows).toEqual([{ from: '2025-07-01', to: '2026-07-01' }]);
    expect(out.months).toEqual({ from: '2025-07', to: '2026-11' });
    expect(out.params).toEqual([]);
  });

  it('reads the view\'s own period when the rule gives none, and joins for itself', () => {
    const out = compiled({ filters: { op: 'or', rules: [
      { dimension: 'branch', cmp: 'in', values: ['B1'] },
      { dimension: 'department', measure: 'gp', cmp: '<', value: 0.2 },
    ] } });
    expect(out.sql).toContain(
      'OR CAST("d_product"."dept" AS VARCHAR) IN (SELECT CAST("d_product"."dept" AS VARCHAR) '
        + 'FROM (SELECT * FROM "sales_lines" WHERE "sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\') AS f '
        + 'LEFT JOIN "products" AS "d_product" ON "d_product"."code" = f."product_code" GROUP BY "d_product"."dept" HAVING ',
    );
    expect(out.sql).toContain(' < 0.2))');
    expect(out.sql.split('LEFT JOIN "products" AS "d_product"')).toHaveLength(3);
    expect(out.ruleWindows).toEqual([{ from: '2026-11-01', to: '2026-12-01' }]);
    expect(out.months).toEqual({ from: '2026-11', to: '2026-11' });
    expect(out.tables).toEqual(['sales_lines', 'products']);
  });

  it('tests a snapshot measure on the latest day of the rule\'s dates', () => {
    const { sql } = compiled(only({ dimension: 'product', measure: 'soh', cmp: '>', value: 0 }));
    expect(sql).toContain(
      'FROM (SELECT *, ("sale_date" = (SELECT MAX("sale_date") FROM "sales_lines" '
        + 'WHERE "sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\')) AS "__lastw" FROM "sales_lines" '
        + 'WHERE "sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\') AS f '
        + 'GROUP BY f."product_code" HAVING SUM(f."qty") FILTER (WHERE f."__lastw") > 0)',
    );
  });

  it('works in every mode that filters fact rows, and beside a filter on a measure', () => {
    expect(compiled({ ...only(sold), mode: 'transaction' }).sql).toContain('HAVING SUM(f."amount") > 100)');
    expect(compiled({ ...only(sold), mode: 'custom', custom_columns: [{ key: 'now', point: { measure: 'sales' } }] }).sql).toContain('HAVING SUM(f."amount") > 100)');
    expect(compiled({ ...only(sold), mode: 'matrix', across: { dimension: 'product' } }).sql).toContain('HAVING SUM(f."amount") > 100)');
    const both = compiled({ filters: { op: 'and', rules: [sold, { measure: 'sales', cmp: '>=', value: 1000 }] } });
    expect(both.sql).toContain('HAVING SUM(f."amount") > 100)');
    expect(both.sql).toContain('WHERE "__total" = 1 OR ("m__sales" >= 1000)');
  });

  it('narrows the member list of the activity option when the rule is on the row dimension or one above it', () => {
    const { sql } = compiled({ ...only(sold), group_by: 'product', options: { activity: 'without' } });
    expect(sql).toContain('(CAST("mb"."code" AS VARCHAR) IN (SELECT CAST(f."product_code" AS VARCHAR) FROM (SELECT * FROM "sales_lines" WHERE "sale_date" >= DATE \'2025-07-01\'');
    const branch = compiled({ ...only({ ...sold, dimension: 'branch' }), group_by: 'product', options: { activity: 'without' } });
    expect(branch.sql).not.toContain('"mb"."code" AS VARCHAR) IN (SELECT');
  });

  it('is answered from a rollup only when the rule\'s dates are whole months too', () => {
    const roll = (rule: unknown) => compileRollupView(fixtureModel(), { ...base, ...only(rule) } as ViewState, { today: TODAY });
    const whole = roll(sold);
    expect(whole.ok && whole.rollups).toEqual([{ stream: 'sales', rollup: 'by_product_branch', table: 'sales_month_product_branch' }]);
    expect(whole.ok && whole.sql).toContain('FROM (SELECT * FROM "sales_month_product_branch" WHERE "month" >= DATE \'2025-07-01\' AND "month" < DATE \'2026-07-01\') AS f GROUP BY');
    const week = roll({ ...sold, period: { custom: { from: '2026-11-02', to: '2026-11-08' } } });
    expect(week.ok ? 'did not refuse' : week.reason).toBe('no_rollup');
  });

  it.each([
    [{ ...sold, cmp: 'like' }, 'measure_filter_unsupported'],
    [{ ...sold, measure: 'nope' }, 'unknown_measure'],
    // A formula over two streams has no one stream to test the members on.
    [{ ...sold, measure: 'fill' }, 'measure_not_on_stream'],
    // The measure's own stream cannot reach the rule's dimension.
    [{ ...sold, measure: 'ordered', dimension: 'branch' }, 'dimension_not_on_stream'],
    [{ ...sold, dimension: 'customer' }, 'dimension_not_on_stream'],
    [{ ...sold, dimension: 'nope' }, 'unknown_dimension'],
    [{ ...sold, value: 'x' }, 'bad_number'],
  ])('refuses the rule %j with %s', (rule, reason) => {
    expect(refusal(only(rule))).toBe(reason);
  });

  it('refuses a member rule on a data point', () => {
    expect(refusal({ mode: 'custom', custom_columns: [{ key: 'a', point: { measure: 'sales', where: sold } }] })).toBe('bad_custom_column');
  });

  it('tests the members on the stream of the rule\'s measure, not the view\'s', () => {
    const out = compiled(only({ ...sold, measure: 'ordered' }));
    expect(out.sql).toContain(
      'WHERE (CAST(f."product_code" AS VARCHAR) IN (SELECT CAST(f."product_code" AS VARCHAR) '
        + 'FROM (SELECT * FROM "order_lines" WHERE "order_date" >= DATE \'2025-07-01\' AND "order_date" < DATE \'2026-07-01\') AS f '
        + 'GROUP BY f."product_code" HAVING SUM(f."amount") > 100))',
    );
    // The view itself still reads its own stream, and both tables are named.
    expect(out.sql).toContain('GROUP BY f."branch_code"\n');
    expect(out.tables).toEqual(['sales_lines', 'order_lines']);
    expect(out.ruleWindows).toEqual([{ from: '2025-07-01', to: '2026-07-01' }]);
  });

  it('reads a snapshot measure of another stream on that stream\'s latest day', () => {
    const { sql } = compiled({
      stream: 'orders', measures: ['ordered'], group_by: 'product',
      ...only({ dimension: 'product', measure: 'soh', cmp: '>', value: 0 }),
    });
    expect(sql).toContain('CAST(f."product_code" AS VARCHAR) IN (SELECT CAST(f."product_code" AS VARCHAR) FROM (SELECT *, ("sale_date" = (SELECT MAX("sale_date") FROM "sales_lines" ');
    expect(sql).toContain(
      'FROM (SELECT *, ("sale_date" = (SELECT MAX("sale_date") FROM "sales_lines" '
        + 'WHERE "sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\')) AS "__lastw" FROM "sales_lines" '
        + 'WHERE "sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\') AS f '
        + 'GROUP BY f."product_code" HAVING SUM(f."qty") FILTER (WHERE f."__lastw") > 0)',
    );
  });

  it('works in a custom view of two streams, each stage testing the members on the rule\'s own stream', () => {
    const { sql } = compiled({
      ...only(sold), mode: 'custom', group_by: 'product',
      custom_columns: [{ key: 'now', point: { measure: 'sales' } }, { key: 'ord', point: { measure: 'ordered' } }],
    });
    // Once in the sales stage and once in the orders stage, and both read sales_lines.
    expect(sql.split(
      'IN (SELECT CAST(f."product_code" AS VARCHAR) FROM (SELECT * FROM "sales_lines" WHERE "sale_date" >= DATE \'2025-07-01\' AND "sale_date" < DATE \'2026-07-01\') AS f GROUP BY f."product_code" HAVING SUM(f."amount") > 100)',
    )).toHaveLength(3);
    expect(sql).toContain('FROM "order_lines"');
  });

  it('works in a custom view whose rule is on the other stream\'s measure', () => {
    const { sql } = compiled({
      ...only({ ...sold, measure: 'ordered' }), mode: 'custom', group_by: 'product',
      custom_columns: [{ key: 'now', point: { measure: 'sales' } }, { key: 'ord', point: { measure: 'ordered' } }],
    });
    expect(sql).toContain('FROM (SELECT * FROM "order_lines" WHERE "order_date" >= DATE \'2025-07-01\' AND "order_date" < DATE \'2026-07-01\') AS f GROUP BY f."product_code" HAVING SUM(f."amount") > 100)');
  });

  it('works in stream mode', () => {
    const { sql } = compiled({ ...only(sold), mode: 'stream', group_by: 'product', measures: ['sales', 'ordered'] });
    expect(sql.split('GROUP BY f."product_code" HAVING SUM(f."amount") > 100)').length).toBeGreaterThanOrEqual(3);
  });

  // A member with no rows for a sum or count has a figure of 0, as Phocas reads it.
  const FY_SALES = 'FROM (SELECT * FROM "sales_lines" WHERE "sale_date" >= DATE \'2025-07-01\' AND "sale_date" < DATE \'2026-07-01\') AS f';
  const zeroPasses = (cmp: string, value: number, from: string) =>
    `(f."product_code" IS NOT NULL AND CAST(f."product_code" AS VARCHAR) NOT IN (SELECT "__r"."__m" FROM (`
    + `SELECT CAST(f."product_code" AS VARCHAR) AS "__m", SUM(f."amount") AS "__v" ${from} GROUP BY f."product_code") AS "__r" `
    + `WHERE "__r"."__m" IS NOT NULL AND NOT (COALESCE("__r"."__v", 0) ${cmp} ${value})))`;

  it('counts a member with no rows as 0 when 0 passes, dropping only the members whose figure fails', () => {
    const out = compiled(only({ ...sold, cmp: '<', value: 100 }));
    expect(out.sql).toContain(`WHERE (${zeroPasses('<', 100, FY_SALES)})`);
    // The product table is not read, so a code with rows that is missing there still passes.
    expect(out.tables).toEqual(['sales_lines']);
  });

  it('keeps products with stock and no sales: stock over 0 and sales of 0', () => {
    const { sql } = compiled({
      stream: 'orders', measures: ['ordered'], group_by: 'product',
      filters: { op: 'and', rules: [
        { dimension: 'product', measure: 'soh', cmp: '>', value: 0 },
        { ...sold, cmp: '=', value: 0 },
      ] },
    });
    expect(sql).toContain(zeroPasses('=', 0, FY_SALES));
    // 0 does not pass "over 0", so the stock rule still needs rows on the latest day.
    expect(sql).toContain('GROUP BY f."product_code" HAVING SUM(f."qty") FILTER (WHERE f."__lastw") > 0)');
  });

  it('leaves a blank snapshot figure blank, so it passes nothing', () => {
    const { sql } = compiled(only({ dimension: 'product', measure: 'soh', cmp: '<', value: 5 }));
    expect(sql).toContain('GROUP BY f."product_code" HAVING SUM(f."qty") FILTER (WHERE f."__lastw") < 5)');
    expect(sql).not.toContain('NOT IN');
  });

  it('counts a member with no rows as a count of 0', () => {
    const { sql } = compiled(only({ ...sold, measure: 'lines', cmp: '<=', value: 2 }));
    expect(sql).toContain('COUNT(*) AS "__v"');
    expect(sql).toContain('AND NOT (COALESCE("__r"."__v", 0) <= 2)');
  });

  it('reads the member of a dimension that hangs off another through that dimension\'s table', () => {
    const json = structuredClone(MODEL_JSON);
    const checked = validateModel({ ...json, dimensions: [...json.dimensions, { key: 'brand', label: 'Brand', via: { dimension: 'product', column: 'brand' } }] });
    if (!checked.ok) throw new Error(JSON.stringify(checked.problems));
    const out = compileView(checked.model, { ...base, ...only({ ...sold, dimension: 'brand', cmp: '<', value: 100 }) } as ViewState, { today: TODAY });
    if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
    expect(out.sql).toContain(
      '("d_product"."brand" IS NOT NULL AND CAST("d_product"."brand" AS VARCHAR) NOT IN (SELECT "__r"."__m" FROM ('
        + 'SELECT CAST("d_product"."brand" AS VARCHAR) AS "__m", SUM(f."amount") AS "__v" ',
    );
    expect(out.sql).toContain('GROUP BY "d_product"."brand") AS "__r" WHERE "__r"."__m" IS NOT NULL AND NOT (COALESCE("__r"."__v", 0) < 100)))');
  });

  it('takes a rule 0 passes on a dimension with no table', () => {
    const { sql } = compiled(only({ ...sold, dimension: 'branch', cmp: '<', value: 100 }));
    expect(sql).toContain('(f."branch_code" IS NOT NULL AND CAST(f."branch_code" AS VARCHAR) NOT IN (SELECT "__r"."__m" FROM (');
    expect(compiled(only({ ...sold, dimension: 'branch' })).sql).toContain('HAVING SUM(f."amount") > 100)');
  });

  it('is answered from rollups of both streams when each holds what it reads', () => {
    const out = compileRollupView(fixtureModel(), { ...base, ...only({ ...sold, measure: 'ordered' }) } as ViewState, { today: TODAY });
    if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
    expect(out.rollups).toEqual([
      { stream: 'sales', rollup: 'by_product_branch', table: 'sales_month_product_branch' },
      { stream: 'orders', rollup: 'by_product', table: 'orders_month_product' },
    ]);
    expect(out.sql).toContain('FROM (SELECT * FROM "orders_month_product" WHERE "month" >= DATE \'2025-07-01\' AND "month" < DATE \'2026-07-01\') AS f GROUP BY');
    expect(out.sql).not.toContain('"order_lines"');
  });
});

describe('compileView, a measure of two columns', () => {
  /** The fixture with a value and a level that each multiply two columns of a row, and a rollup that carries the value. */
  function pricedModel(): ReportingModel {
    const model = structuredClone(MODEL_JSON);
    const rollups = [{ key: 'by_product', table: 'sales_month_product', date: 'month', dimension_keys: { product: 'product_code' }, measure_columns: { value: 'value' } }];
    const checked = validateModel({
      ...model,
      streams: [{ ...model.streams[0], rollups }, ...model.streams.slice(1)],
      measures: [
        ...model.measures,
        { key: 'value', label: 'Value', agg: 'sum', column: 'qty', times: 'unit_cost', format: 'currency' },
        { key: 'stock_value', label: 'Stock value', agg: 'sum', column: 'qty', times: 'unit_cost', snapshot: true },
        { key: 'dearest', label: 'Dearest line', agg: 'max', column: 'qty', times: 'unit_cost' },
        { key: 'left', label: 'Left after cost', formula: 'sales - value' },
      ],
    });
    if (!checked.ok) throw new Error(`the model is invalid: ${JSON.stringify(checked.problems)}`);
    return checked.model;
  }

  function priced(change: Record<string, unknown>): string {
    const out = compileView(pricedModel(), { ...base, ...change } as ViewState, { today: TODAY });
    if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
    return inlineParams(out.sql, out.params);
  }

  it('multiplies the two columns on each row, then aggregates', () => {
    const sql = priced({ measures: ['value', 'dearest', 'sales'] });
    expect(sql).toContain('CAST(SUM((f."qty" * f."unit_cost")) AS DOUBLE) AS "m__value"');
    expect(sql).toContain('CAST(MAX((f."qty" * f."unit_cost")) AS DOUBLE) AS "m__dearest"');
    expect(sql).toContain('CAST(SUM(f."amount") AS DOUBLE) AS "m__sales"');
  });

  it('multiplies row by row before a period filter, and keeps the snapshot filter outside the product', () => {
    const byPeriod = priced({ mode: 'period', measures: ['value'], period: { preset: 'rolling_3' } });
    expect(byPeriod).toContain('SUM((f."qty" * f."unit_cost")) AS "__v0"');
    expect(byPeriod).toContain('CAST(SUM(f."__v0") FILTER (WHERE f."__b" = 2) AS DOUBLE) AS "b2__value"');
    expect(priced({ measures: ['stock_value'] })).toContain('CAST(SUM((f."qty" * f."unit_cost")) FILTER (WHERE f."__lastw") AS DOUBLE) AS "m__stock_value"');
  });

  it('feeds a formula as any other sum does', () => {
    expect(priced({ measures: ['left'] })).toContain('(SUM(f."amount")) - (SUM((f."qty" * f."unit_cost")))');
  });

  it('lists the product on each row of a transaction list', () => {
    expect(priced({ mode: 'transaction', measures: ['value'] })).toContain('CAST((f."qty" * f."unit_cost") AS DOUBLE) AS "m__value"');
  });

  it('reads a rollup\'s one column, which already holds the product', () => {
    const out = compileRollupView(pricedModel(), { ...base, group_by: 'product', measures: ['value'] } as ViewState, { today: TODAY });
    if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
    expect(out.rollups).toEqual([{ stream: 'sales', rollup: 'by_product', table: 'sales_month_product' }]);
    expect(out.sql).toContain('CAST(SUM(f."value") AS DOUBLE) AS "m__value"');
    expect(out.sql).not.toContain('unit_cost');
  });
});
