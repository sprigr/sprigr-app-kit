import { describe, expect, it } from 'vitest';
import { APP_FIGURE_FORMATS, FIGURE_FORMATS, LEDGER_FIGURE_FORMATS, formatFigure, type FigureShown, type FigureValue } from '../src/index';

/**
 * Every expected string here is what today's callers print for the same
 * input: sprigr-apps `apps/sprigr-analytics/src/lib/reporting/figure-format.ts`
 * (`figureText`) for the app formats, and sprigr-team
 * `packages/agent-core/src/figures-ledger.ts` (`formatFigureValue`) for the
 * ledger formats. A change here changes what users read.
 */
type Row = [value: FigureValue, shown: FigureShown, expected: string];

function table(rows: Row[]) {
  it.each(rows)('%j with %j prints %j', (value, shown, expected) => {
    expect(formatFigure(value, shown)).toBe(expected);
  });
}

describe('format names', () => {
  it('lists the app names, then the ledger names, each once', () => {
    expect(FIGURE_FORMATS).toEqual([
      'number', 'integer', 'currency', 'percent_fraction',
      'number_ledger', 'aud', 'percent', 'date', 'duration', 'text',
    ]);
    expect([...APP_FIGURE_FORMATS, ...LEDGER_FIGURE_FORMATS]).toEqual([...FIGURE_FORMATS]);
  });
});

describe('number (app): Intl en-AU, 0 to 2 decimals', () => {
  table([
    [0, { format: 'number' }, '0'],
    [-0, { format: 'number' }, '-0'],
    [12.5, { format: 'number' }, '12.5'],
    [1234.5, { format: 'number' }, '1,234.5'],
    [1234.567, { format: 'number' }, '1,234.57'],
    [-1234.5, { format: 'number' }, '-1,234.5'],
    [0.125, { format: 'number' }, '0.13'],
    [-0.4, { format: 'number' }, '-0.4'],
    [1234.5, { format: 'number', decimals: 0 }, '1,235'],
    [2.5, { format: 'number', decimals: 0 }, '3'],
    [-2.5, { format: 'number', decimals: 0 }, '-3'],
    [-0.4, { format: 'number', decimals: 0 }, '-0'],
    [1234.567, { format: 'number', decimals: 3 }, '1,234.567'],
    [12.5, { format: 'number', decimals: 3 }, '12.500'],
    [1234.5, { format: 'number', thousands: false }, '1234.5'],
    [-1234.5, { format: 'number', decimals: 3, thousands: false }, '-1234.500'],
    [1234.5, { format: 'number', decimals: null, thousands: null }, '1,234.5'],
  ]);
});

describe('integer (app): 0 decimals', () => {
  table([
    [0, { format: 'integer' }, '0'],
    [12.5, { format: 'integer' }, '13'],
    [1234.5, { format: 'integer' }, '1,235'],
    [-1234.5, { format: 'integer' }, '-1,235'],
    [2.5, { format: 'integer' }, '3'],
    [-2.5, { format: 'integer' }, '-3'],
    [-0.4, { format: 'integer' }, '-0'],
    [1234.5, { format: 'integer', thousands: false }, '1235'],
    [1234.5, { format: 'integer', decimals: 3 }, '1,234.500'],
  ]);
});

describe('currency (app): 2 decimals, no symbol', () => {
  table([
    [0, { format: 'currency' }, '0.00'],
    [-0, { format: 'currency' }, '-0.00'],
    [12.5, { format: 'currency' }, '12.50'],
    [1234.5, { format: 'currency' }, '1,234.50'],
    [-1234.5, { format: 'currency' }, '-1,234.50'],
    [-0.4, { format: 'currency' }, '-0.40'],
    [1234.5, { format: 'currency', decimals: 0 }, '1,235'],
    [1234.5, { format: 'currency', thousands: false }, '1234.50'],
    [-2.5, { format: 'currency', decimals: 3 }, '-2.500'],
  ]);
});

describe('percent_fraction (app): a fraction, Intl style percent, 0 to 1 decimals', () => {
  table([
    [0, { format: 'percent_fraction' }, '0%'],
    [-0, { format: 'percent_fraction' }, '-0%'],
    [0.125, { format: 'percent_fraction' }, '12.5%'],
    [12.5, { format: 'percent_fraction' }, '1,250%'],
    [1234.567, { format: 'percent_fraction' }, '123,456.7%'],
    [-2.5, { format: 'percent_fraction' }, '-250%'],
    [-0.4, { format: 'percent_fraction' }, '-40%'],
    [0.125, { format: 'percent_fraction', decimals: 0 }, '13%'],
    [0.125, { format: 'percent_fraction', decimals: 3 }, '12.500%'],
    [12.5, { format: 'percent_fraction', thousands: false }, '1250%'],
    [-1234.5, { format: 'percent_fraction', decimals: 3, thousands: false }, '-123450.000%'],
  ]);
});

describe('a missing or unknown format is the app number', () => {
  table([
    [1234.567, {}, '1,234.57'],
    [1234.567, { format: null }, '1,234.57'],
    [1234.567, { format: 'bogus' }, '1,234.57'],
    [1234.567, { format: 'toString' }, '1,234.57'],
    [1234.5, { format: 'bogus', thousands: false }, '1234.5'],
  ]);
  it('defaults the options object', () => {
    expect(formatFigure(1234.567)).toBe('1,234.57');
  });
});

describe('number_ledger: grouped, up to 2 decimals, trailing zeros stripped', () => {
  table([
    [0, { format: 'number_ledger' }, '0'],
    [-0, { format: 'number_ledger' }, '0'],
    [12, { format: 'number_ledger' }, '12'],
    [100, { format: 'number_ledger' }, '100'],
    [1234, { format: 'number_ledger' }, '1,234'],
    [1234.5, { format: 'number_ledger' }, '1,234.5'],
    [1234.567, { format: 'number_ledger' }, '1,234.57'],
    [-1234.5, { format: 'number_ledger' }, '-1,234.5'],
    [0.125, { format: 'number_ledger' }, '0.13'],
    [12.5, { format: 'number_ledger', decimals: 0 }, '13'],
    [-2.5, { format: 'number_ledger', decimals: 0 }, '-3'],
    [100, { format: 'number_ledger', decimals: 3 }, '100.000'],
    [-1234.5, { format: 'number_ledger', decimals: 3 }, '-1,234.500'],
    [1234.5, { format: 'number_ledger', decimals: null }, '1,234.5'],
    [1234.5, { format: 'number_ledger', thousands: false }, '1,234.5'],
  ]);
});

describe('aud: "$" and 2 decimals, sign before the symbol', () => {
  table([
    [0, { format: 'aud' }, '$0.00'],
    [-0, { format: 'aud' }, '$0.00'],
    [12.5, { format: 'aud' }, '$12.50'],
    [1234, { format: 'aud' }, '$1,234.00'],
    [1234.567, { format: 'aud' }, '$1,234.57'],
    [-1234.5, { format: 'aud' }, '-$1,234.50'],
    [-65, { format: 'aud' }, '-$65.00'],
    [1234.5, { format: 'aud', decimals: 0 }, '$1,235'],
    [-2.5, { format: 'aud', decimals: 3 }, '-$2.500'],
  ]);
});

describe('percent (ledger): the value AS a percentage, 1 decimal default', () => {
  table([
    [0, { format: 'percent' }, '0.0%'],
    [12, { format: 'percent' }, '12.0%'],
    [12.5, { format: 'percent' }, '12.5%'],
    [0.125, { format: 'percent' }, '0.1%'],
    [1234.567, { format: 'percent' }, '1,234.6%'],
    [-1234.5, { format: 'percent' }, '-1,234.5%'],
    [12.5, { format: 'percent', decimals: 0 }, '13%'],
    [-2.5, { format: 'percent', decimals: 3 }, '-2.500%'],
  ]);
});

describe('date: YYYY-MM-DD or epoch ms, printed in UTC', () => {
  table([
    ['2026-12-13', { format: 'date' }, '13 Dec 2026'],
    [' 2026-01-05T10:00:00Z', { format: 'date' }, '5 Jan 2026'],
    [1765584000000, { format: 'date' }, '13 Dec 2025'],
    [0, { format: 'date' }, '1 Jan 1970'],
    [-65, { format: 'date' }, '31 Dec 1969'],
    ['2026-13-01', { format: 'date' }, '2026-13-01'],
    ['2026-02-32', { format: 'date' }, '2026-02-32'],
    ['not a date', { format: 'date' }, 'not a date'],
    [Number.NaN, { format: 'date' }, 'NaN'],
  ]);
});

describe('duration: seconds, the two largest units', () => {
  table([
    [0, { format: 'duration' }, '0s'],
    [0.125, { format: 'duration' }, '0s'],
    [12.5, { format: 'duration' }, '13s'],
    [59.6, { format: 'duration' }, '1m'],
    [100, { format: 'duration' }, '1m 40s'],
    [3599, { format: 'duration' }, '59m 59s'],
    [7500, { format: 'duration' }, '2h 5m'],
    [86400, { format: 'duration' }, '1d'],
    [90061, { format: 'duration' }, '1d 1h'],
    [-65, { format: 'duration' }, '-1m 5s'],
    [-2.5, { format: 'duration' }, '-3s'],
    [7500, { format: 'duration', decimals: 3 }, '2h 5m'],
    [Number.NaN, { format: 'duration' }, '0s'],
  ]);
});

describe('text: the value as written', () => {
  table([
    [1234.567, { format: 'text' }, '1234.567'],
    [-1234.5, { format: 'text', decimals: 0 }, '-1234.5'],
    [Number.NaN, { format: 'text' }, 'NaN'],
    ['as is', { format: 'text' }, 'as is'],
  ]);
});

describe('null, booleans and strings print the same under every format', () => {
  for (const format of FIGURE_FORMATS) {
    it(format, () => {
      expect(formatFigure(null, { format })).toBe('');
      expect(formatFigure(true, { format })).toBe('yes');
      expect(formatFigure(false, { format })).toBe('no');
      if (format !== 'date') expect(formatFigure('2026-12-13', { format })).toBe('2026-12-13');
      expect(formatFigure('12.5', { format })).toBe('12.5');
    });
  }
});

/**
 * The two number behaviours disagree; both are kept, each under its own name.
 * These pin the disagreement on BOTH names so neither drifts into the other.
 */
describe('where number and number_ledger differ', () => {
  table([
    // 1.005 is stored as 1.00499...; Intl rounds its shortest decimal and the
    // ledger adds EPSILON before scaling, so here they agree.
    [1.005, { format: 'number' }, '1.01'],
    [1.005, { format: 'number_ledger' }, '1.01'],
    [1.005, { format: 'currency' }, '1.01'],
    [1.005, { format: 'aud' }, '$1.01'],
    // At this magnitude EPSILON is below the double's spacing: the ledger
    // rounds the stored 10000.00499... down, Intl rounds "10000.005" up.
    [10000.005, { format: 'number' }, '10,000.01'],
    [10000.005, { format: 'number_ledger' }, '10,000'],
    [10000.005, { format: 'number', decimals: 2 }, '10,000.01'],
    [10000.005, { format: 'number_ledger', decimals: 2 }, '10,000.00'],
    [1e15 + 0.125, { format: 'number' }, '1,000,000,000,000,000.1'],
    [1e15 + 0.125, { format: 'number_ledger' }, '1,000,000,000,000,000.13'],
    // Negative zero after rounding: Intl keeps the sign, the ledger drops it.
    [-0.001, { format: 'number' }, '-0'],
    [-0.001, { format: 'number_ledger' }, '0'],
    [-0.001, { format: 'currency' }, '-0.00'],
    [-0.001, { format: 'aud' }, '$0.00'],
    [-0.001, { format: 'number', decimals: 1 }, '-0.0'],
    [-0.001, { format: 'number_ledger', decimals: 1 }, '0.0'],
    [-0.001, { format: 'number', decimals: 3 }, '-0.001'],
    [-0.001, { format: 'number_ledger', decimals: 3 }, '-0.001'],
    // 1e21 and above: toFixed switches to exponent form, Intl never does.
    [1e21, { format: 'number' }, '1,000,000,000,000,000,000,000'],
    [1e21, { format: 'number_ledger' }, '999,999,999,999,999,868,928'],
    [1e21, { format: 'number', decimals: 0 }, '1,000,000,000,000,000,000,000'],
    [1e21, { format: 'number_ledger', decimals: 0 }, '1e+21'],
    [1.5e21, { format: 'number' }, '1,500,000,000,000,000,000,000'],
    [1.5e21, { format: 'number_ledger' }, '1.5e+21'],
    [-1e21, { format: 'number' }, '-1,000,000,000,000,000,000,000'],
    [-1e21, { format: 'number_ledger' }, '-999,999,999,999,999,868,928'],
    [1e21, { format: 'currency' }, '1,000,000,000,000,000,000,000.00'],
    [1e21, { format: 'aud' }, '$999,999,999,999,999,868,928.00'],
    [1e21, { format: 'aud', decimals: 3 }, '$1e+21'],
    // Past 2^53 at 2 decimals: Intl prints the shortest decimal, toFixed the
    // exact binary value.
    [2 ** 60, { format: 'number', decimals: 2 }, '1,152,921,504,606,847,000.00'],
    [2 ** 60, { format: 'number_ledger', decimals: 2 }, '1,152,921,504,606,846,976.00'],
    [2 ** 60, { format: 'number' }, '1,152,921,504,606,847,000'],
    [2 ** 60, { format: 'number_ledger' }, '1,152,921,504,606,846,976'],
    [2 ** 53 + 2, { format: 'number', decimals: 2 }, '9,007,199,254,740,994.00'],
    [2 ** 53 + 2, { format: 'number_ledger', decimals: 2 }, '9,007,199,254,740,994.00'],
    [2 ** 53 + 2, { format: 'currency' }, '9,007,199,254,740,994.00'],
    [2 ** 53 + 2, { format: 'aud' }, '$9,007,199,254,740,994.00'],
    // Infinity and NaN.
    [Infinity, { format: 'number' }, '∞'],
    [Infinity, { format: 'number_ledger' }, 'Infinity'],
    [-Infinity, { format: 'number' }, '-∞'],
    [-Infinity, { format: 'number_ledger' }, '-Infinity'],
    [Infinity, { format: 'currency' }, '∞'],
    [-Infinity, { format: 'aud' }, '-$Infinity'],
    [NaN, { format: 'number' }, 'NaN'],
    [NaN, { format: 'number_ledger' }, 'NaN'],
    [NaN, { format: 'aud' }, '$NaN'],
    [NaN, { format: 'percent' }, 'NaN%'],
    [NaN, { format: 'percent_fraction' }, 'NaN%'],
  ]);
});

describe('Intl writers are cached per format, digits and grouping', () => {
  it('does not let one call\'s options leak into the next', () => {
    expect(formatFigure(1234.5, { format: 'number', thousands: false })).toBe('1234.5');
    expect(formatFigure(1234.5, { format: 'number' })).toBe('1,234.5');
    expect(formatFigure(1234.5, { format: 'number', decimals: 0 })).toBe('1,235');
    expect(formatFigure(1234.5, { format: 'integer', decimals: 2 })).toBe('1,234.50');
    expect(formatFigure(1234.5, { format: 'number' })).toBe('1,234.5');
  });
});
