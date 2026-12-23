import { describe, it, expect } from 'vitest';
import { validateModel } from '../src';
import { MODEL_JSON } from './fixture';

// #340: a list or an object sent as another type was read as empty, and a `snapshot` that was not
// exactly true as no, so a model saved without what was sent and no problem was listed.

type Rec = Record<string, unknown>;
const at = (holder: unknown, path: string): Rec => path.split('.').filter(Boolean).reduce((h, k) => (h as Rec)[k] as Rec, holder as Rec);

/** The fixture model with `value` set on `field` of the entry at `holder`. */
function changed(holder: string, field: string, value: unknown): Rec {
  const model = structuredClone(MODEL_JSON) as unknown as Rec;
  at(model, holder)[field] = value;
  return model;
}

const LISTS: Array<[holder: string, field: string, path: string]> = [
  ['', 'streams', 'streams'],
  ['streams.0', 'columns', 'streams[0].columns'],
  ['streams.0', 'rollups', 'streams[0].rollups'],
  ['', 'dimensions', 'dimensions'],
  ['dimensions.0', 'properties', 'dimensions[0].properties'],
  ['', 'measures', 'measures'],
  ['periods', 'custom', 'periods.custom'],
];
const OBJECTS: typeof LISTS = [
  ['streams.0', 'dimension_keys', 'streams[0].dimension_keys'],
  ['streams.0.rollups.0', 'dimension_keys', 'streams[0].rollups[0].dimension_keys'],
  ['streams.0.rollups.0', 'measure_columns', 'streams[0].rollups[0].measure_columns'],
  ['', 'periods', 'periods'],
];

const wrongTypes = (model: unknown): string[] => {
  const out = validateModel(model);
  return out.ok ? [] : out.problems.filter((p) => (p.reason as string) === 'wrong_type').map((p) => p.path);
};

describe('#340: a field of the wrong type is a problem, never read as empty', () => {
  it.each(LISTS)('a list on "%s" "%s" sent as an object or text', (holder, field, path) => {
    expect(wrongTypes(changed(holder, field, { a: 1 }))).toEqual([path]);
    expect(wrongTypes(changed(holder, field, 'text'))).toEqual([path]);
  });

  it.each(OBJECTS)('an object on "%s" "%s" sent as a list or text', (holder, field, path) => {
    expect(wrongTypes(changed(holder, field, []))).toEqual([path]);
    expect(wrongTypes(changed(holder, field, 'text'))).toEqual([path]);
  });

  it("a history's dimension_keys", () => {
    const history = { table: 'stock_month_end', date: 'month', dimension_keys: ['branch'], columns: { on_hand: 'on_hand' } };
    expect(wrongTypes(changed('streams.0', 'history', history))).toEqual(['streams[0].history.dimension_keys']);
  });

  it('a snapshot that is not true or false', () => {
    expect(wrongTypes(changed('measures.0', 'snapshot', 'true'))).toEqual(['measures[0].snapshot']);
    expect(wrongTypes(changed('measures.0', 'snapshot', 1))).toEqual(['measures[0].snapshot']);
  });

  it('a field left out or null still reads as empty, and an unknown field is still accepted', () => {
    expect(validateModel(changed('', 'periods', null)).ok).toBe(true);
    expect(validateModel(changed('streams.0', 'columns', null)).ok).toBe(true);
    expect(validateModel(changed('streams.0', 'rollups', undefined)).ok).toBe(true);
    expect(validateModel(changed('measures.0', 'snapshot', null)).ok).toBe(true);
    // The analytics app stores fields of its own beside the package's and checks the stored model again.
    expect(validateModel(changed('', 'app_field', { a: 1 })).ok).toBe(true);
  });
});
