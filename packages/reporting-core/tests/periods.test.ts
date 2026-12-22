import { describe, it, expect } from 'vitest';
import { addMonths, comparisonWindow, monthsRange, resolvePeriod, type PeriodCalendar, type PeriodSpec } from '../src';
import { reasonOf } from './fixture';

const cal: PeriodCalendar = {
  fiscal_year_start_month: 7,
  week_start: 'monday',
  custom: [{ key: 'opening_week', label: 'Opening week', from: '2026-03-02', to: '2026-03-08' }],
};

describe('resolvePeriod presets', () => {
  it('rolling 12 ends with the current month', () => {
    const p = resolvePeriod({ preset: 'rolling_12' }, cal, '2026-11-21');
    expect(p.window).toEqual({ from: '2025-12-01', to: '2026-12-01' });
    expect(p.buckets).toHaveLength(12);
    expect(p.buckets[0]).toMatchObject({ key: 'p1', label: 'Dec 2025', from: '2025-12-01', to: '2026-01-01', days: 31 });
    expect(p.buckets[11]).toMatchObject({ key: 'p12', label: 'Nov 2026' });
  });

  it('financial year to date restarts on the first day of the financial year', () => {
    expect(resolvePeriod({ preset: 'financial_ytd' }, cal, '2026-06-30').window).toEqual({ from: '2025-07-01', to: '2026-07-01' });
    expect(resolvePeriod({ preset: 'financial_ytd' }, cal, '2026-07-01').window).toEqual({ from: '2026-07-01', to: '2026-08-01' });
  });

  it('calendar year to date ignores the financial year', () => {
    expect(resolvePeriod({ preset: 'calendar_ytd' }, cal, '2026-11-21').window).toEqual({ from: '2026-01-01', to: '2026-12-01' });
  });

  it('last 3 months and previous month cross a year end', () => {
    expect(resolvePeriod({ preset: 'last_3_months' }, cal, '2026-01-15').window).toEqual({ from: '2025-10-01', to: '2026-01-01' });
    expect(resolvePeriod({ preset: 'previous_month' }, cal, '2026-01-15').window).toEqual({ from: '2025-12-01', to: '2026-01-01' });
    expect(resolvePeriod({ preset: 'rolling_3' }, cal, '2026-01-15').window).toEqual({ from: '2025-11-01', to: '2026-02-01' });
  });

  it('month to date on a leap day covers 29 days', () => {
    const p = resolvePeriod({ preset: 'month_to_date' }, cal, '2024-02-29');
    expect(p.window).toEqual({ from: '2024-02-01', to: '2024-03-01' });
    expect(p.buckets[0]?.days).toBe(29);
  });

  it('period to date stops the window at today', () => {
    const p = resolvePeriod({ preset: 'rolling_12' }, cal, '2026-11-21', { periodToDate: true });
    expect(p.window.to).toBe('2026-11-22');
    expect(p.buckets[11]?.days).toBe(21);
  });
});

describe('resolvePeriod custom and named periods', () => {
  it('treats the end date as the last day', () => {
    expect(resolvePeriod({ named: 'opening_week' }, cal, '2026-11-21').window).toEqual({ from: '2026-03-02', to: '2026-03-09' });
  });

  it('cuts weeks on the calendar week start', () => {
    const monday = resolvePeriod({ custom: { from: '2026-11-18', to: '2026-11-30' }, grain: 'week' }, cal, '2026-11-21');
    expect(monday.buckets.map((b) => [b.label, b.from, b.days])).toEqual([
      ['w/c 2026-11-16', '2026-11-18', 5],
      ['w/c 2026-11-23', '2026-11-23', 7],
      ['w/c 2026-11-30', '2026-11-30', 1],
    ]);
    const sunday = resolvePeriod({ custom: { from: '2026-11-18', to: '2026-11-30' }, grain: 'week' }, { ...cal, week_start: 'sunday' }, '2026-11-21');
    expect(sunday.buckets[1]?.from).toBe('2026-11-22');
  });

  it('names a financial year for the year it ends in', () => {
    const p = resolvePeriod({ custom: { from: '2025-01-01', to: '2026-12-31' }, grain: 'fiscal_year' }, cal, '2026-11-21');
    expect(p.buckets.map((b) => [b.label, b.from])).toEqual([['FY2025', '2025-01-01'], ['FY2026', '2025-07-01'], ['FY2027', '2026-07-01']]);
  });

  it.each([
    [{ named: 'nope' }, '2026-11-21', 'unknown_period'],
    [{ custom: { from: '2026-02-01', to: '2026-01-01' } }, '2026-11-21', 'period_range_inverted'],
    [{ custom: { from: '2026-01-01', to: '2026-12-31' }, grain: 'day' as const }, '2026-11-21', 'too_many_periods'],
    [{ preset: 'rolling_12' as const }, '2026-02-30', 'bad_date'],
  ])('refuses %j', (spec, today, reason) => {
    expect(reasonOf(() => resolvePeriod(spec, cal, today))).toBe(reason);
  });
});

describe('resolvePeriod relative periods', () => {
  // 2026-11-21 is a Saturday; its Monday week starts 2026-11-16.
  it('counts days, weeks or months back from the current one, both ends inclusive', () => {
    const at = (unit: 'day' | 'week' | 'month', from: number, to: number, c: PeriodCalendar = cal) =>
      resolvePeriod({ relative: { unit, from, to } } as unknown as PeriodSpec, c, '2026-11-21').window;
    expect(at('day', -1, -1)).toEqual({ from: '2026-11-20', to: '2026-11-21' });
    expect(at('day', -365, -365)).toEqual({ from: '2025-11-21', to: '2025-11-22' });
    expect(at('week', -1, -1)).toEqual({ from: '2026-11-09', to: '2026-11-16' });
    expect(at('week', -1, -1, { ...cal, week_start: 'sunday' })).toEqual({ from: '2026-11-08', to: '2026-11-15' });
    expect(at('month', -3, 0)).toEqual({ from: '2026-08-01', to: '2026-12-01' });
    expect(at('month', -13, -1)).toEqual({ from: '2025-10-01', to: '2026-11-01' });
  });

  it('cuts a relative period into the grain asked for', () => {
    const p = resolvePeriod({ relative: { unit: 'month', from: -1, to: 0 }, grain: 'month' } as unknown as PeriodSpec, cal, '2026-11-21');
    expect(p.buckets.map((b) => [b.label, b.from, b.to])).toEqual([['Oct 2026', '2026-10-01', '2026-11-01'], ['Nov 2026', '2026-11-01', '2026-12-01']]);
  });

  it.each([
    [{ relative: { unit: 'month', from: 0, to: -1 } }, 'period_range_inverted'],
    [{ relative: { unit: 'decade', from: -1, to: -1 } }, 'unknown_period'],
    [{ relative: { unit: 'quarter', from: -401, to: 0 } }, 'unknown_period'],
    [{ relative: { unit: 'day', from: -1.5, to: 0 } }, 'unknown_period'],
    [{ relative: { unit: 'month', from: -100000, to: 0 } }, 'unknown_period'],
  ])('refuses %j', (spec, reason) => {
    expect(reasonOf(() => resolvePeriod(spec as unknown as PeriodSpec, cal, '2026-11-21'))).toBe(reason);
  });
});

describe('quarters', () => {
  const quarters = (from: string, to: string, startMonth: number) =>
    resolvePeriod({ custom: { from, to }, grain: 'quarter' }, { ...cal, fiscal_year_start_month: startMonth }, '2026-11-21').buckets.map((b) => [b.label, b.from, b.to]);

  it('are the calendar quarters when the financial year starts on one, named by their months', () => {
    const july = quarters('2026-02-10', '2026-07-15', 7);
    expect(july).toEqual([
      ['Jan to Mar 2026', '2026-02-10', '2026-04-01'],
      ['Apr to Jun 2026', '2026-04-01', '2026-07-01'],
      ['Jul to Sep 2026', '2026-07-01', '2026-07-16'],
    ]);
    for (const start of [1, 4, 10]) expect(quarters('2026-02-10', '2026-07-15', start)).toEqual(july);
  });

  it('follow a financial year that starts in another month, across a year end', () => {
    expect(quarters('2025-11-01', '2026-04-30', 2)).toEqual([
      ['Nov 2025 to Jan 2026', '2025-11-01', '2026-02-01'],
      ['Feb to Apr 2026', '2026-02-01', '2026-05-01'],
    ]);
  });
});

describe('resolvePeriod quarters and years counted from now', () => {
  const at = (unit: 'quarter' | 'year' | 'fiscal_year', from: number, to: number, today = '2026-11-21') =>
    resolvePeriod({ relative: { unit, from, to }, grain: 'year' }, cal, today).window;

  it('takes whole quarters, calendar years or financial years, both ends inclusive', () => {
    expect(at('quarter', 0, 0)).toEqual({ from: '2026-10-01', to: '2027-01-01' });
    expect(at('quarter', -4, -1)).toEqual({ from: '2025-10-01', to: '2026-10-01' });
    expect(at('year', -1, -1)).toEqual({ from: '2025-01-01', to: '2026-01-01' });
    expect(at('fiscal_year', -1, 0)).toEqual({ from: '2025-07-01', to: '2027-07-01' });
  });

  it('counts from the first and the last day of a unit alike', () => {
    expect(at('quarter', -1, -1, '2026-10-01')).toEqual(at('quarter', -1, -1, '2026-12-31'));
    expect(at('fiscal_year', 0, 0, '2026-06-30')).toEqual({ from: '2025-07-01', to: '2026-07-01' });
    expect(at('year', 0, 0, '2028-02-29')).toEqual({ from: '2028-01-01', to: '2029-01-01' });
  });
});

describe('resolvePeriod ranges with an end of each kind', () => {
  const at = (from: unknown, to: unknown, today = '2026-11-21') =>
    resolvePeriod({ range: { from, to }, grain: 'year' } as unknown as PeriodSpec, cal, today).window;

  it('starts on a set date and ends on a day that moves', () => {
    expect(at({ date: '2024-01-15' }, { unit: 'day', offset: 0 })).toEqual({ from: '2024-01-15', to: '2026-11-22' });
    expect(at({ date: '2024-01-15' }, { unit: 'day', offset: 0 }, '2026-11-22')).toEqual({ from: '2024-01-15', to: '2026-11-23' });
    expect(at({ date: '2024-01-15' }, { unit: 'month', offset: -1 })).toEqual({ from: '2024-01-15', to: '2026-11-01' });
  });

  it('starts on a day that moves and ends on a set date, inclusive', () => {
    expect(at({ unit: 'fiscal_year', offset: 0 }, { date: '2026-12-31' })).toEqual({ from: '2026-07-01', to: '2027-01-01' });
  });

  it('counts each end in its own unit', () => {
    expect(at({ unit: 'year', offset: -1 }, { unit: 'day', offset: -1 })).toEqual({ from: '2025-01-01', to: '2026-11-21' });
    expect(at({ unit: 'day', offset: 0 }, { unit: 'day', offset: 0 })).toEqual({ from: '2026-11-21', to: '2026-11-22' });
  });

  it.each([
    ['an end before its start', { date: '2027-01-01' }, { unit: 'day', offset: 0 }, 'period_range_inverted'],
    ['a date that does not exist', { date: '2026-02-30' }, { unit: 'day', offset: 0 }, 'bad_date'],
    ['a date that is not text', { date: 20260101 }, { unit: 'day', offset: 0 }, 'bad_date'],
    ['both kinds in one end', { date: '2026-01-01', unit: 'day', offset: 0 }, { unit: 'day', offset: 0 }, 'unknown_period'],
    ['neither kind in an end', {}, { unit: 'day', offset: 0 }, 'unknown_period'],
    ['no end', { date: '2026-01-01' }, undefined, 'unknown_period'],
    ['an end that is not an object', { date: '2026-01-01' }, 'today', 'unknown_period'],
    ['a unit it does not know', { date: '2026-01-01' }, { unit: 'decade', offset: 0 }, 'unknown_period'],
    ['a unit with no offset', { date: '2026-01-01' }, { unit: 'day' }, 'unknown_period'],
    ['part of a unit', { date: '2026-01-01' }, { unit: 'day', offset: 0.5 }, 'unknown_period'],
  ])('refuses %s', (_, from, to, reason) => {
    expect(reasonOf(() => at(from, to))).toBe(reason);
  });

  it('refuses no range at all', () => {
    expect(reasonOf(() => resolvePeriod({ range: undefined } as unknown as PeriodSpec, cal, '2026-11-21'))).toBe('unknown_period');
  });
});

describe('date helpers', () => {
  it('keeps month ends when adding months', () => {
    expect(addMonths('2024-01-31', 1)).toBe('2024-02-29');
    expect(addMonths('2024-02-29', 12)).toBe('2025-02-28');
    expect(addMonths('2026-01-15', -3)).toBe('2025-10-15');
  });

  it('compares with the same dates a year earlier, or the period just before', () => {
    expect(comparisonWindow({ from: '2024-02-01', to: '2024-03-01' }, 'previous_year')).toEqual({ from: '2023-02-01', to: '2023-03-01' });
    expect(comparisonWindow({ from: '2026-11-01', to: '2026-12-01' }, 'previous_period')).toEqual({ from: '2026-10-01', to: '2026-11-01' });
    expect(comparisonWindow({ from: '2026-11-01', to: '2026-11-22' }, 'previous_period')).toEqual({ from: '2026-10-11', to: '2026-11-01' });
  });

  it('gives the inclusive month range a window touches', () => {
    expect(monthsRange({ from: '2025-12-01', to: '2026-12-01' })).toEqual({ from: '2025-12', to: '2026-11' });
  });
});
