import { describe, it, expect } from 'vitest';
import { compileView, type ViewState } from '../src';
import { fixtureModel } from './fixture';

// A view comes from a caller (an agent or a saved report), so a wrong shape is refused with the field named,
// never thrown as a TypeError (#341).
const TODAY = '2026-11-21';
const base = { mode: 'total', stream: 'sales', measures: ['sales'], period: { preset: 'current_month' }, group_by: 'branch' };

const memberRule = { dimension: 'product', measure: 'sales', cmp: '>', value: 1 };
const expressionRule = { dimension: 'product', cmp: '>', value: 1, expression: 'a / 2', points: { a: { measure: 'sales', where: null } } };

function compile(view: unknown) {
  return compileView(fixtureModel(), view as ViewState, { today: TODAY });
}

function withoutField(key: string): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...base };
  delete rest[key];
  return rest;
}

describe('compileView: a view of the wrong shape is refused, naming the field', () => {
  const rows: Array<[string, unknown, RegExp]> = [
    ['no period', withoutField('period'), /period/],
    ['a null period', { ...base, period: null }, /period/],
    ['a period that is text', { ...base, period: 'current_month' }, /period/],
    ['a null view', null, /view/],
    ['a path that is not a list', { ...base, path: { dimension: 'branch' } }, /path/],
    ['properties that are not a list', { ...base, properties: 'name' }, /properties/],
    ['a null filter rule', { ...base, filters: { op: 'and', rules: [null] } }, /filters\.rules\[0\]/],
    ['a filter rule that is text, in a group', { ...base, filters: { op: 'and', rules: [{ op: 'or', rules: ['x'] }] } }, /filters\.rules\[0\]\.rules\[0\]/],
    ['a custom column whose period is null', { ...base, mode: 'custom', custom_columns: [{ key: 'a', point: { measure: 'sales', period: null } }] }, /period/],
    ['a member rule whose period is text', { ...base, filters: { op: 'and', rules: [{ ...memberRule, period: 'today' }] } }, /period/],
    ['a member rule whose where is null', { ...base, filters: { op: 'and', rules: [{ ...memberRule, where: null }] } }, /where/],
    ['a point of a member expression whose where is null', { ...base, filters: { op: 'and', rules: [expressionRule] } }, /where/],
  ];

  it.each(rows)('%s', (_name, view, field) => {
    const out = compile(view);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.reason).toBe('bad_view');
    expect(out.detail).toMatch(field);
  });

  it('a well-formed view still compiles', () => {
    expect(compile(base).ok).toBe(true);
  });
});
