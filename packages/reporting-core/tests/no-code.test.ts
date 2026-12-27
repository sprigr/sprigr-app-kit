/** A member with no code is one member, whether the data holds an empty text for it or nothing at all. */
import { describe, it, expect } from 'vitest';
import { compileView, inlineParams, validateModel, type ViewState } from '../src';
import { MODEL_JSON } from './fixture';

const checked = validateModel(structuredClone(MODEL_JSON));
if (!checked.ok) throw new Error('the fixture model is not valid');
const { model } = checked;
const base = { mode: 'total', stream: 'sales', measures: ['sales'], period: { custom: { from: '2026-10-01', to: '2026-10-31' } }, group_by: 'department' };
const sqlOf = (more: object = {}): string => {
  const out = compileView(model, { ...base, ...more } as unknown as ViewState, { today: '2026-11-21' });
  if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
  return inlineParams(out.sql, out.params);
};
const RAW = '"d_product"."dept"';
const ONE = `CASE WHEN CAST(${RAW} AS VARCHAR) <> '' THEN ${RAW} END`;
const only = (cmp: string, values: string[], more: object = {}) => sqlOf({ group_by: 'branch', filters: { op: 'and', rules: [{ dimension: 'department', cmp, values, ...more }] } });

describe('grouping by a code read from another table', () => {
  it('puts an empty code with no code', () => {
    expect(sqlOf()).toContain(`GROUP BY ${ONE}`);
    expect(sqlOf()).toContain(`SELECT ${ONE} AS "code"`);
  });

  it('does so down the levels and across a matrix', () => {
    expect(sqlOf({ group_by: 'product', levels: ['department'] })).toContain(`${ONE} AS "lv1"`);
    expect(sqlOf({ mode: 'matrix', group_by: 'product', across: { dimension: 'department' } })).toContain(`${ONE} AS "across"`);
  });

  it('leaves a code of the stream\'s own as it is', () => {
    expect(sqlOf({ group_by: 'branch' })).toContain('GROUP BY f."branch_code"');
  });
});

describe('a filter that lists the empty code', () => {
  it('keeps the rows with no code either way, beside the others it lists', () => {
    expect(only('in', ['', '010'])).toContain(`(${RAW} IS NULL OR CAST(${RAW} AS VARCHAR) IN ('', '010'))`);
  });

  it('leaves both out when it leaves the empty code out', () => {
    expect(only('not_in', [''])).toContain(`(${RAW} IS NOT NULL AND CAST(${RAW} AS VARCHAR) NOT IN (''))`);
  });

  it('is as it was without the empty code, and on a property', () => {
    expect(only('in', ['010'])).toContain(`CAST(${RAW} AS VARCHAR) IN ('010')`);
    expect(only('not_in', ['010'])).toContain(`(${RAW} IS NULL OR CAST(${RAW} AS VARCHAR) NOT IN ('010'))`);
    expect(only('in', [''], { property: 'name' })).toContain(`CAST("d_department"."name" AS VARCHAR) IN ('')`);
  });
});
