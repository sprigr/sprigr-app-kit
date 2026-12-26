import { describe, it, expect } from 'vitest';
import { compileRollupView, compileView, pivotLong, type CompiledView, type ReportingModel, type ViewState } from '../src';
import { MODEL_JSON, fixtureModel } from './fixture';

const TODAY = '2026-11-21';
const base: ViewState = { mode: 'total', stream: 'sales', measures: ['sales'], period: { preset: 'current_month' }, group_by: 'branch' };

function run(change: Record<string, unknown> = {}, model: ReportingModel = fixtureModel(), ctx: { periodShape?: 'wide' | 'long' } = {}): CompiledView {
  const out = compileView(model, { ...base, ...change } as ViewState, { today: TODAY, ...ctx });
  if (!out.ok) throw new Error(`refused: ${out.reason}: ${out.detail}`);
  return out;
}

function refusal(change: Record<string, unknown>): string {
  const out = compileView(fixtureModel(), { ...base, ...change } as ViewState, { today: TODAY });
  return out.ok ? 'did not refuse' : out.reason;
}

/** The fixture model with more measures, to compare a view's own calculation with the same measure in the model. */
function modelWith(...measures: Array<Record<string, unknown>>): ReportingModel {
  return { ...fixtureModel(), measures: [...fixtureModel().measures, ...measures] } as ReportingModel;
}

const margin = { key: 'margin', label: 'Margin', formula: '(sales - cost) / sales', format: 'percent' };

describe('a view without the new fields', () => {
  it.each([
    [{}],
    [{ mode: 'period', measures: ['sales', 'gp'], period: { preset: 'rolling_3' } }],
    [{ mode: 'variance', measures: ['sales', 'gp'], group_by: 'product' }],
    [{ mode: 'matrix', group_by: 'product', across: { dimension: 'branch' } }],
  ])('compiles the same with them empty (%#)', (change) => {
    expect(run({ ...change, calculations: [], hidden_columns: [], formats: {} })).toEqual(run(change));
  });
});

describe('calculations on the view', () => {
  it.each([
    [{}],
    [{ mode: 'period', period: { preset: 'rolling_3' } }],
    [{ mode: 'variance', group_by: 'product' }],
    [{ mode: 'matrix', group_by: 'product', across: { dimension: 'branch' } }],
  ])('compile as the same measure in the model would (%#)', (change) => {
    const own = run({ ...change, measures: ['sales', 'margin'], calculations: [margin] });
    const inModel = run({ ...change, measures: ['sales', 'margin'] }, modelWith(margin));
    expect(own.sql).toBe(inModel.sql);
    expect(own.params).toEqual(inModel.params);
    expect(own.columns).toEqual(inModel.columns);
  });

  it('names and formats the column from the calculation', () => {
    const column = run({ measures: ['margin'], calculations: [margin] }).columns.find((c) => c.name === 'm__margin');
    expect(column).toMatchObject({ kind: 'measure', measure: 'margin', label: 'Margin', format: 'percent' });
  });

  it('takes the key as the label and number as the format when absent', () => {
    const column = run({ measures: ['net'], calculations: [{ key: 'net', formula: 'sales - cost' }] }).columns.find((c) => c.name === 'm__net');
    expect(column).toMatchObject({ label: 'net', format: 'number' });
  });

  it('reads an earlier calculation and sorts by one', () => {
    const out = run({
      measures: ['sales', 'twice'],
      calculations: [{ key: 'net', formula: 'sales - cost' }, { key: 'twice', formula: 'net * 2' }],
      sort: { by: 'total.twice', dir: 'desc' },
    });
    expect(out.sql).toContain('ORDER BY round(COALESCE("m__twice", 0), 6) DESC');
  });

  it('is read by a custom column', () => {
    const out = run({ mode: 'custom', measures: [], calculations: [margin], custom_columns: [{ key: 'a', point: { measure: 'margin' } }] });
    expect(out.columns.map((c) => c.name)).toContain('c__a');
  });

  it('is answered from a rollup when its measures are', () => {
    const out = compileRollupView(fixtureModel(), { ...base, measures: ['margin'], calculations: [margin] } as ViewState, { today: TODAY });
    expect(out.ok && out.rollups?.[0]?.rollup).toBe('by_product_branch');
  });

  it.each([
    [{ calculations: [{ key: 'sales', formula: 'cost * 2' }] }, 'bad_calculation'],
    [{ calculations: [{ key: 'Bad Key', formula: 'cost * 2' }] }, 'bad_calculation'],
    [{ calculations: [{ key: 'a', formula: 'cost' }, { key: 'a', formula: 'qty' }] }, 'bad_calculation'],
    [{ calculations: [{ key: 'a', formula: 'cost', format: 'roman' }] }, 'bad_calculation'],
    [{ calculations: [{ key: 'a' }] }, 'bad_calculation'],
    [{ calculations: 'margin' }, 'bad_calculation'],
    [{ calculations: [{ key: 'a', formula: 'cost +' }] }, 'formula_syntax'],
    [{ calculations: [{ key: 'a', formula: 'nothing * 2' }] }, 'formula_unknown_measure'],
    [{ calculations: [{ key: 'a', formula: 'b * 2' }, { key: 'b', formula: 'cost' }] }, 'formula_unknown_measure'],
    [{ calculations: [{ key: 'a', formula: 'a * 2' }] }, 'formula_unknown_measure'],
    [{ measures: ['nope'], calculations: [margin] }, 'unknown_measure'],
  ])('refuses %j', (change, reason) => {
    expect(refusal(change)).toBe(reason);
  });

  it('leaves the model as it was', () => {
    const model = fixtureModel();
    const before = JSON.stringify(model);
    run({ measures: ['margin'], calculations: [margin] }, model);
    expect(JSON.stringify(model)).toBe(before);
    expect(MODEL_JSON.measures.some((m) => m.key === 'margin')).toBe(false);
  });
});

describe('hidden columns', () => {
  it('leaves a column out of the result columns and keeps the statement, so the sort still reads it', () => {
    const shown = run({ measures: ['sales', 'qty'], sort: { by: 'total.qty', dir: 'desc' } });
    const out = run({ measures: ['sales', 'qty'], sort: { by: 'total.qty', dir: 'desc' }, hidden_columns: ['m__qty'] });
    expect(out.sql).toBe(shown.sql);
    expect(out.columns.map((c) => c.name)).toEqual(['code', 'm__sales', '__total', '__rows']);
  });

  it('hides one part of a variance view', () => {
    const out = run({ mode: 'variance', group_by: 'product', hidden_columns: ['prev__sales', 'varp__sales'] });
    expect(out.columns.filter((c) => c.kind === 'measure').map((c) => c.name)).toEqual(['m__sales', 'var__sales']);
  });

  it('hides a calculation', () => {
    const out = run({ measures: ['sales', 'margin'], calculations: [margin], hidden_columns: ['m__margin'] });
    expect(out.columns.map((c) => c.name)).not.toContain('m__margin');
  });

  it('drops the column from every cell of a long result', () => {
    const out = run({ mode: 'matrix', measures: ['sales', 'qty'], group_by: 'product', across: { dimension: 'branch' }, hidden_columns: ['m__qty'] });
    const row = { code: 'p1', across: 'b1', __row: 1, __col: 1, __total: 0, __across_total: 0, m__sales: 5, m__qty: 2, __rows: 1, __cols: 1 };
    const grid = pivotLong(out, [row]);
    expect(grid.measures.map((m) => m.name)).toEqual(['m__sales']);
    expect(grid.rows[0]?.cells[0]).toEqual({ m__sales: 5 });
  });

  it.each([
    [{ hidden_columns: ['m__nope'] }, 'unknown_column'],
    [{ hidden_columns: ['code'] }, 'unknown_column'],
    [{ hidden_columns: ['__total'] }, 'unknown_column'],
    [{ hidden_columns: 'm__sales' }, 'unknown_column'],
    [{ hidden_columns: ['m__sales'] }, 'no_measures'],
  ])('refuses %j', (change, reason) => {
    expect(refusal(change)).toBe(reason);
  });
});

describe('number formats', () => {
  it('sets the format, decimals and thousands of one column and keeps the statement', () => {
    const plain = run({ measures: ['sales', 'qty'] });
    const out = run({ measures: ['sales', 'qty'], formats: { m__sales: { format: 'number', decimals: 0, thousands: true } } });
    expect(out.sql).toBe(plain.sql);
    expect(out.columns.find((c) => c.name === 'm__sales')).toMatchObject({ format: 'number', decimals: 0, thousands: true });
    expect(out.columns.find((c) => c.name === 'm__qty')).toEqual(plain.columns.find((c) => c.name === 'm__qty'));
  });

  it('keeps the model format when only the decimals are set', () => {
    const column = run({ formats: { m__sales: { decimals: 2 } } }).columns.find((c) => c.name === 'm__sales');
    expect(column).toMatchObject({ format: 'currency', decimals: 2 });
    expect(column).not.toHaveProperty('thousands');
  });

  it('formats one period column of a period view', () => {
    const out = run({ mode: 'period', period: { preset: 'rolling_3' }, formats: { b1__sales: { format: 'integer' } } }, fixtureModel(), { periodShape: 'wide' });
    const formats = out.columns.filter((c) => c.measure === 'sales').map((c) => [c.name, c.format]);
    expect(formats).toContainEqual(['b1__sales', 'integer']);
    expect(formats).toContainEqual(['b2__sales', 'currency']);
  });

  it.each([
    [{ formats: { m__nope: { decimals: 1 } } }, 'unknown_column'],
    [{ formats: { code: { decimals: 1 } } }, 'unknown_column'],
    [{ formats: { m__sales: { format: 'roman' } } }, 'bad_format'],
    [{ formats: { m__sales: { decimals: 7 } } }, 'bad_format'],
    [{ formats: { m__sales: { decimals: 1.5 } } }, 'bad_format'],
    [{ formats: { m__sales: { thousands: 'yes' } } }, 'bad_format'],
    [{ formats: { m__sales: 'percent' } }, 'bad_format'],
    [{ formats: ['m__sales'] }, 'bad_format'],
  ])('refuses %j', (change, reason) => {
    expect(refusal(change)).toBe(reason);
  });
});
