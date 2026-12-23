import { describe, it, expect } from 'vitest';
import { compileView, validateModel, type ViewState } from '../src';
import { MODEL_JSON, fixtureModel } from './fixture';

// #429: a dimension names the heading a host lists it under. The result is read
// through a loose record so this file type-checks before the field exists.
type Json = Record<string, any>;

function withGroups(groups: Record<string, unknown>): Json {
  const model = structuredClone(MODEL_JSON) as Json;
  for (const dim of model.dimensions as Json[]) {
    if (dim.key in groups) dim.group = groups[dim.key];
  }
  return model;
}

function groupsOf(input: Json): Record<string, unknown> {
  const checked = validateModel(input);
  if (!checked.ok) throw new Error(JSON.stringify(checked.problems));
  return Object.fromEntries((checked.model.dimensions as unknown as Json[]).filter((d) => 'group' in d).map((d) => [d.key, d.group]));
}

function problemsOf(input: Json): Array<[string, string]> {
  const checked = validateModel(input);
  return checked.ok ? [] : checked.problems.map((p) => [p.reason, p.path]);
}

describe('#429: a dimension keeps the group it is listed under', () => {
  it('keeps the group, trimmed, on the dimensions that have one', () => {
    expect(groupsOf(withGroups({ product: '  Product family ', branch: 'Branch' }))).toEqual({ product: 'Product family', branch: 'Branch' });
  });

  it('joins dimensions that are not attributes of one another', () => {
    expect(groupsOf(withGroups({ product: 'Stock', branch: 'Stock' }))).toEqual({ product: 'Stock', branch: 'Stock' });
  });

  it('a model without it, or with a blank or null one, validates as before', () => {
    expect(groupsOf(structuredClone(MODEL_JSON) as Json)).toEqual({});
    expect(groupsOf(withGroups({ product: '   ', branch: null }))).toEqual({});
  });

  it('80 characters are kept whole; one more is a problem at its path, not a cut group', () => {
    expect(groupsOf(withGroups({ product: ` ${'g'.repeat(80)} ` }))).toEqual({ product: 'g'.repeat(80) });
    const at = (MODEL_JSON as unknown as Json).dimensions.findIndex((d: Json) => d.key === 'product');
    expect(problemsOf(withGroups({ product: 'g'.repeat(81) }))).toEqual([['label_too_long', `dimensions[${at}].group`]]);
  });

  it('a group that is not text is a problem', () => {
    const at = (MODEL_JSON as unknown as Json).dimensions.findIndex((d: Json) => d.key === 'product');
    expect(problemsOf(withGroups({ product: 7 }))).toEqual([['wrong_type', `dimensions[${at}].group`]]);
  });

  it('changes no statement', () => {
    const view = { stream: 'sales', group_by: 'product', mode: 'total', measures: ['sales'], period: { preset: 'current_month' } } as unknown as ViewState;
    const checked = validateModel(withGroups({ product: 'Product family' }));
    if (!checked.ok) throw new Error('model refused');
    const today = { today: '2026-11-21' };
    expect(compileView(checked.model, view, today)).toEqual(compileView(fixtureModel(), view, today));
  });
});
