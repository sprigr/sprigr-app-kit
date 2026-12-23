import { describe, it, expect } from 'vitest';
import { compileView, inlineParams, type CompiledView, type ReportingReason, type ViewState } from '../src';
import { fixtureModel } from './fixture';

const base: ViewState = {
  mode: 'transaction', stream: 'sales', measures: ['sales', 'lines', 'gp'], period: { preset: 'current_month' }, group_by: 'branch',
  path: [{ dimension: 'department', selected: ['010'] }], options: { total_row: true },
};

function raw(change: Partial<ViewState> = {}): CompiledView {
  const out = compileView(fixtureModel(), { ...base, ...change }, { today: '2026-11-21' });
  if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
  return out;
}
const sqlOf = (change: Partial<ViewState> = {}): string => { const out = raw(change); return inlineParams(out.sql, out.params); };
function reason(change: Partial<ViewState>): ReportingReason | 'compiles' {
  const out = compileView(fixtureModel(), { ...base, ...change }, { today: '2026-11-21' });
  return out.ok ? 'compiles' : out.reason;
}

describe('a total row on a transaction list (#428)', () => {
  it('totals every line the view keeps, whatever page is asked for', () => {
    // Two lines a page: the third line is on the second page, and both pages carry the total of all three.
    const [first, second] = [sqlOf({ limit: 2 }), sqlOf({ limit: 2, offset: 2 })];
    expect(first).toBe([
      'WITH v AS (',
      'SELECT f.*',
      'FROM (SELECT * FROM "sales_lines" WHERE "sale_date" >= DATE \'2026-11-01\' AND "sale_date" < DATE \'2026-12-01\') AS f',
      'LEFT JOIN "products" AS "d_product" ON "d_product"."code" = f."product_code"',
      'WHERE CAST("d_product"."dept" AS VARCHAR) IN (\'010\')',
      '), g AS (',
      'SELECT CAST(CAST(f."sale_date" AS DATE) AS VARCHAR) AS "date", f."product_code" AS "dim__product", f."branch_code" AS "dim__branch", f."doc_no" AS "col__doc", '
        + 'CAST(f."amount" AS DOUBLE) AS "m__sales", CAST(1 AS DOUBLE) AS "m__lines", '
        + 'CAST(((((f."amount") - (f."cost"))) / NULLIF((f."amount"), 0)) AS DOUBLE) AS "m__gp", 0 AS "__total"',
      'FROM v AS f',
      '), r AS (',
      'SELECT g.*, row_number() OVER (ORDER BY "date" DESC NULLS LAST, "dim__product" ASC, "dim__branch" ASC, "col__doc" ASC, "m__sales" ASC, "m__lines" ASC, "m__gp" ASC) AS "__rn",',
      'CAST(count(*) OVER () AS INTEGER) AS "__rows"',
      'FROM g',
      '), sm AS (',
      'SELECT CAST(SUM(f."amount") AS DOUBLE) AS "m__sales", CAST(COUNT(*) AS DOUBLE) AS "m__lines", '
        + 'CAST(((((SUM(f."amount")) - (SUM(f."cost")))) / NULLIF((SUM(f."amount")), 0)) AS DOUBLE) AS "m__gp", 1 AS "__total", 0 AS "__rn", CAST(count(*) AS INTEGER) AS "__rows"',
      'FROM v AS f',
      ')',
      'SELECT * EXCLUDE ("__rn") FROM (',
      'SELECT * FROM r',
      'WHERE "__rn" > 0 AND "__rn" <= 2',
      'UNION ALL BY NAME',
      'SELECT * FROM sm',
      ') AS p',
      'ORDER BY "__total" DESC, "__rn" ASC',
    ].join('\n'));
    expect(second).toBe(first.replace('WHERE "__rn" > 0 AND "__rn" <= 2', 'WHERE "__rn" > 2 AND "__rn" <= 4'));
  });

  it('gives the total row no date, dimension or column, and marks it as a grouped total row is', () => {
    const out = raw();
    const total = out.sql.slice(out.sql.indexOf('), sm AS ('), out.sql.indexOf('FROM v AS f\n)\nSELECT'));
    for (const c of out.columns.filter((x) => ['date', 'dimension', 'column'].includes(x.kind))) expect(total).not.toContain(`"${c.name}"`);
    expect(out.columns.slice(-2).map((c) => `${c.kind}:${c.name}`)).toEqual(['meta:__total', 'meta:__rows']);
  });

  it('reads a selected value once, though lines and total are both cut by it', () => {
    expect(raw().params).toEqual(['010']);
  });

  it('counts against the row cap, and leaves a list without it as it was', () => {
    expect(reason({ limit: 2000 })).toBe('bad_paging');
    expect(reason({ limit: 1999 })).toBe('compiles');
    expect(reason({ limit: 2000, options: {} })).toBe('compiles');
    expect(raw({ options: {} }).columns.some((c) => c.name === '__total')).toBe(false);
  });

  it('still refuses the other summary rows', () => {
    for (const other of ['others_row', 'average_row', 'sum_row']) {
      expect(reason({ options: { total_row: true, [other]: true } })).toBe('option_unsupported');
    }
  });
});
