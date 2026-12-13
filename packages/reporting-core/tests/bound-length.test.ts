import { describe, it, expect } from 'vitest';
import { compileView, type CompileContext, type ViewState } from '../src';
import { fixtureModel } from './fixture';

// #384: the route takes the statement and its values apart and limits each
// (24,000 characters of SQL, 24,000 of values), so a long selected-value list
// fits as values even when written in as literals it would not. Contexts are
// cast loosely so this file reads the same before and after the option exists.
const TODAY = '2026-11-21';
const asCtx = (c: Record<string, unknown>) => ({ today: TODAY, ...c }) as CompileContext;

/** A total view filtered to `count` branches, each code `width` characters long. */
function filtered(count: number, width: number, mode: 'total' | 'custom' = 'total'): ViewState {
  const values = Array.from({ length: count }, (_, i) => `B${String(i).padStart(width - 1, '0')}`);
  const view = {
    mode, stream: 'sales', measures: ['sales'], period: { preset: 'current_month' }, group_by: 'branch',
    filters: { op: 'and', rules: [{ dimension: 'branch', cmp: 'in', values }] },
    ...(mode === 'custom' ? { custom_columns: [{ key: 'now', point: { measure: 'sales' } }] } : {}),
  };
  return view as unknown as ViewState;
}

describe('#384: the statement and its values are limited apart, as the route limits them', () => {
  it('compiles 2,000 selected values whose statement fits once they are bound', () => {
    // 2,000 ten-character codes: about 6,000 characters of `?` in the statement,
    // 20,000 of values, and over 24,000 if each were written in as a literal.
    for (const mode of ['total', 'custom'] as const) {
      const out = compileView(fixtureModel(), filtered(2000, 10, mode), asCtx({}));
      expect(out.ok ? '' : `${out.reason}: ${out.detail}`).toBe('');
      if (!out.ok) continue;
      expect(out.params).toHaveLength(2000);
      expect(out.sql.length).toBeLessThan(24_000);
      expect(out.params.join('').length).toBe(20_000);
    }
  });

  it('still refuses values over the route limit, naming them', () => {
    // 2,000 thirteen-character codes: 26,000 characters of values.
    const out = compileView(fixtureModel(), filtered(2000, 13), asCtx({}));
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.reason).toBe('sql_too_long');
    // The detail counts the values themselves, not the statement with them written in.
    expect(out.detail).toMatch(/\b26000\b/);
  });

  it('a caller that writes the values into the statement keeps the written length', () => {
    const out = compileView(fixtureModel(), filtered(2000, 10), asCtx({ inlineValues: true }));
    expect(out.ok ? 'did not refuse' : out.reason).toBe('sql_too_long');
  });
});
