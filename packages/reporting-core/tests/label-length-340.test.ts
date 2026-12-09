import { describe, it, expect } from 'vitest';
import * as reportingCore from '../src';
import { validateModel } from '../src';
import { MODEL_JSON } from './fixture';

// #340: a label over the limit is a problem with its path, not a cut label on
// an accepted model. The limit is read through the namespace so this file
// type-checks before the export exists.
const LIMIT = (reportingCore as unknown as { MAX_LABEL_LENGTH?: number }).MAX_LABEL_LENGTH;

type Json = Record<string, any>;
const PLACES: Array<[string, (m: Json) => Json]> = [
  ['streams[0].label', (m) => m.streams[0]],
  ['streams[0].columns[0].label', (m) => m.streams[0].columns[0]],
  ['dimensions[0].label', (m) => m.dimensions[0]],
  ['dimensions[0].properties[0].label', (m) => m.dimensions[0].properties[0]],
  ['measures[0].label', (m) => m.measures[0]],
  ['periods.custom[0].label', (m) => m.periods.custom[0]],
];

function withLabel(at: (m: Json) => Json, label: string): Json {
  const model = structuredClone(MODEL_JSON) as Json;
  at(model).label = label;
  return model;
}

describe('#340: a label over the limit is reported, not cut', () => {
  it.each(PLACES)('%s over 120 characters: a label_too_long problem at that path, and no model', (path, at) => {
    const checked = validateModel(withLabel(at, 'x'.repeat(121)));
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(checked.problems.map((p) => [p.reason as string, p.path])).toContainEqual(['label_too_long', path]);
  });

  it('a label of exactly the exported limit is kept whole, and one character more is refused', () => {
    expect(LIMIT).toBe(120);
    const at = PLACES[4][1];
    const kept = validateModel(withLabel(at, 'y'.repeat(LIMIT ?? 0)));
    expect(kept.ok && kept.model.measures[0].label).toBe('y'.repeat(LIMIT ?? 0));
    expect(validateModel(withLabel(at, 'y'.repeat((LIMIT ?? 0) + 1))).ok).toBe(false);
  });

  it('a 120-character label is kept whole on every place', () => {
    for (const [path, at] of PLACES) {
      const checked = validateModel(withLabel(at, 'z'.repeat(120)));
      expect(checked.ok ? '' : `${path}: ${JSON.stringify(checked.problems)}`).toBe('');
      if (checked.ok) expect(JSON.stringify(checked.model)).toContain('z'.repeat(120));
    }
  });

  it('surrounding spaces do not count: 120 characters inside spaces are kept, trimmed', () => {
    const checked = validateModel(withLabel(PLACES[4][1], `   ${'w'.repeat(120)}   `));
    expect(checked.ok && checked.model.measures[0].label).toBe('w'.repeat(120));
  });
});
