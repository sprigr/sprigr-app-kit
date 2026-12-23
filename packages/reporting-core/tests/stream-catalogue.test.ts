import { describe, it, expect } from 'vitest';
import { compileView, streamCatalogue, validateModel, type ReportingModel, type ViewState } from '../src';
import { MODEL_JSON, fixtureModel } from './fixture';

function modelOf(json: unknown): ReportingModel {
  const checked = validateModel(json);
  if (!checked.ok) throw new Error(`the model is invalid: ${JSON.stringify(checked.problems)}`);
  return checked.model;
}

/** The fixture with a dimension two steps away, a count of a dimension reached through another, and a formula of no measure. */
const DEEP = modelOf({
  ...MODEL_JSON,
  dimensions: [
    ...MODEL_JSON.dimensions,
    { key: 'division', label: 'Division', table: 'divisions', code: 'code', via: { dimension: 'department', column: 'division' } },
  ],
  measures: [
    ...MODEL_JSON.measures,
    { key: 'departments_sold', label: 'Departments sold', agg: 'count_distinct', dimension: 'department', stream: 'sales' },
    { key: 'period_days', label: 'Days', formula: 'DAYS()' },
  ],
});

/**
 * One measure by one dimension on one stream, or the reason it is refused. A variance in the long shape never
 * sets streams side by side, so a measure of another stream is refused instead of read from its own.
 */
function onOneStream(model: ReportingModel, stream: string, measure: string, dimension: string): string {
  const view: ViewState = { mode: 'variance', stream, measures: [measure], period: { preset: 'current_month' }, group_by: dimension };
  const out = compileView(model, view, { today: '2026-11-21', periodShape: 'long' });
  return out.ok ? 'compiles' : out.reason;
}

describe('streamCatalogue', () => {
  it('lists each stream\'s own measures and the formulas over them, and the dimensions it holds or reaches', () => {
    expect(streamCatalogue(fixtureModel())).toEqual({
      sales: { measures: ['sales', 'cost', 'qty', 'lines', 'profit', 'gp', 'soh', 'daily'], dimensions: ['product', 'department', 'branch'] },
      orders: { measures: ['ordered'], dimensions: ['product', 'department'] },
    });
  });

  it('follows a chain of parents, and puts a formula that reads no measure on every stream', () => {
    const { sales, orders } = streamCatalogue(DEEP);
    expect(sales!.dimensions).toContain('division');
    expect(orders!.dimensions).toContain('division');
    expect(sales!.measures).toEqual(expect.arrayContaining(['departments_sold', 'period_days']));
    expect(orders!.measures).toEqual(['ordered', 'period_days']);
  });

  it.each([['the fixture', fixtureModel()], ['the deeper model', DEEP]])('agrees with compileView on every pair of %s, listed or left out', (_name, model) => {
    const catalogue = streamCatalogue(model);
    const wrong: string[] = [];
    let listed = 0;
    let leftOut = 0;
    for (const { key: stream } of model.streams) {
      const can = catalogue[stream]!;
      for (const { key: measure } of model.measures) {
        for (const { key: dimension } of model.dimensions) {
          const got = onOneStream(model, stream, measure, dimension);
          const expected = can.measures.includes(measure) && can.dimensions.includes(dimension);
          if (expected) listed += 1; else leftOut += 1;
          const agrees = expected ? got === 'compiles' : got === 'measure_not_on_stream' || got === 'dimension_not_on_stream';
          if (!agrees) wrong.push(`${stream}: ${measure} by ${dimension}: ${expected ? 'listed' : 'left out'}, ${got}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(listed).toBeGreaterThan(0);
    expect(leftOut).toBeGreaterThan(0);
  });
});
