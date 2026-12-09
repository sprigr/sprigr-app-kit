import { describe, it, expect } from 'vitest';
import { compileView, type ViewState } from '../src';
import { fixtureModel } from './fixture';

// A view comes from a caller (an agent or a saved report), so a wrong shape is refused with the field named,
// never thrown as a TypeError (#341).
const TODAY = '2026-11-21';
const base = { mode: 'total', stream: 'sales', measures: ['sales'], period: { preset: 'current_month' }, group_by: 'branch' };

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
