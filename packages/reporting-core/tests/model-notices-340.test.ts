import { describe, it, expect } from 'vitest';
import { validateModel } from '../src';
import { MODEL_JSON } from './fixture';

// #340: a model with an unknown field or a missing label is still accepted, and the paths of both come back
// in `notices` beside the model. Read loosely so this file type-checks before the field exists.

type Json = Record<string, any>;
type Notice = { reason: string; path: string };
type Loose = { ok: boolean; model?: unknown; notices?: Notice[]; problems?: unknown };

/** The fixture model with every kind of entry a model can hold. */
function fullModel(): Json {
  const model = structuredClone(MODEL_JSON) as Json;
  model.streams[1].where = { op: 'and', rules: [{ dimension: 'product', cmp: 'not_in', values: ['X1'] }] };
  model.streams.push({
    key: 'stock', label: 'Stock', table: 'stock_daily', date: 'day', dimension_keys: { product: 'product_code' },
    history: { table: 'stock_month_end', date: 'month', dimension_keys: { product: 'item' }, columns: { qty: 'units' } },
  });
  model.measures.push({ key: 'on_hand', label: 'On hand', agg: 'sum', column: 'qty', stream: 'stock', snapshot: true });
  return model;
}
const check = (model: Json): Loose => validateModel(model) as Loose;
const noticed = (model: Json): Notice[] | undefined => {
  const out = check(model);
  expect(out.ok ? '' : JSON.stringify(out.problems)).toBe('');
  return out.notices;
};

const ENTRIES: Array<[path: string, at: (m: Json) => Json]> = [
  ['', (m) => m],
  ['streams[0].', (m) => m.streams[0]],
  ['streams[0].columns[0].', (m) => m.streams[0].columns[0]],
  ['streams[0].rollups[1].', (m) => m.streams[0].rollups[1]],
  ['streams[1].where.', (m) => m.streams[1].where],
  ['streams[1].where.rules[0].', (m) => m.streams[1].where.rules[0]],
  ['streams[2].history.', (m) => m.streams[2].history],
  ['dimensions[0].', (m) => m.dimensions[0]],
  ['dimensions[0].properties[0].', (m) => m.dimensions[0].properties[0]],
  ['dimensions[1].via.', (m) => m.dimensions[1].via],
  ['measures[0].', (m) => m.measures[0]],
  ['measures[4].', (m) => m.measures[4]],
  ['periods.', (m) => m.periods],
  ['periods.custom[0].', (m) => m.periods.custom[0]],
];
const LABELS: Array<[path: string, at: (m: Json) => Json]> = ENTRIES.filter(([path]) =>
  ['streams[0].', 'streams[0].columns[0].', 'dimensions[0].', 'dimensions[0].properties[0].', 'measures[0].', 'measures[4].', 'periods.custom[0].'].includes(path));

describe('#340: unknown fields and missing labels are listed beside the model', () => {
  it('a model with neither has an empty list', () => {
    expect(noticed(fullModel())).toEqual([]);
  });

  it.each(ENTRIES)('an unknown field on "%s" is listed, and the model is the one returned without it', (path, at) => {
    const model = fullModel();
    at(model).lable = 'a misspelt field';
    expect(noticed(model)).toEqual([{ reason: 'unknown_field', path: `${path}lable` }]);
    expect(check(model).model).toEqual(check(fullModel()).model);
  });

  it.each(LABELS)('a label on "%s" left out, blank or not text is listed, and its key still stands in', (path, at) => {
    for (const label of [undefined, null, '', '   ', 7]) {
      const model = fullModel();
      at(model).label = label;
      expect(noticed(model)).toEqual([{ reason: 'missing_label', path: `${path}label` }]);
      const named = fullModel();
      at(named).label = at(named).key;
      expect(check(model).model).toEqual(check(named).model);
    }
  });

  it('the keys of a map are names from the model, not fields, so none is listed', () => {
    const model = fullModel();
    model.streams[0].dimension_keys.customer = 'customer_code';
    model.streams[0].rollups[0].dimension_keys.customer = 'customer_code';
    expect(noticed(model)).toEqual([]);
  });

  it('a refused model lists its problems only', () => {
    const model = fullModel();
    model.extra = 1;
    model.streams = 'text';
    const out = check(model);
    expect(out.ok).toBe(false);
    expect(out).not.toHaveProperty('notices');
  });
});
