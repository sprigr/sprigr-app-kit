/**
 * One figure as text. Two families of format names live here, each name with
 * one meaning, because the two callers this replaces disagree on numbers and
 * both outputs are already in front of users:
 *
 * - App formats (`number`, `integer`, `currency`, `percent_fraction`) are the
 *   sprigr-analytics grid's `figureText`: Intl en-AU, rounded by the engine from
 *   the shortest decimal (10000.005 is "10,000.01"), "-0" kept as Intl prints it.
 * - Ledger formats (`number_ledger`, `aud`, `percent`, `date`, `duration`,
 *   `text`) are sprigr-team's figures-ledger `formatFigureValue`: its own
 *   EPSILON half-up rounding, and "-" only when the rounded value is not zero.
 */

export const APP_FIGURE_FORMATS = ['number', 'integer', 'currency', 'percent_fraction'] as const;
export const LEDGER_FIGURE_FORMATS = ['number_ledger', 'aud', 'percent', 'date', 'duration', 'text'] as const;
export const FIGURE_FORMATS = [...APP_FIGURE_FORMATS, ...LEDGER_FIGURE_FORMATS] as const;

export type AppFigureFormat = (typeof APP_FIGURE_FORMATS)[number];
export type LedgerFigureFormat = (typeof LEDGER_FIGURE_FORMATS)[number];
export type FigureFormat = (typeof FIGURE_FORMATS)[number];
export type FigureValue = number | string | boolean | null;

export interface FigureShown {
  /** A name from FIGURE_FORMATS. Missing or unknown falls back to `number`. */
  format?: string | null;
  /** Digits after the point. Unset (or null) uses the format's default. */
  decimals?: number | null;
  /** App formats only: false turns thousands grouping off. Ledger formats always group. */
  thousands?: boolean | null;
}

/**
 * `value` as text by `shown.format`. null prints "" and a boolean "yes" or
 * "no" under every format. A string prints unchanged, except under `date`,
 * which reads YYYY-MM-DD.
 */
export function formatFigure(value: FigureValue, shown: FigureShown = {}): string {
  if (value === null) return '';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  const format = shown.format ?? undefined;
  const decimals = typeof shown.decimals === 'number' ? shown.decimals : undefined;
  if (format !== undefined && isLedgerFormat(format)) return ledgerText(value, format, decimals);
  if (typeof value === 'string') return value;
  const app: AppFigureFormat = format !== undefined && isAppFormat(format) ? format : 'number';
  return appText(value, app, decimals, shown.thousands !== false);
}

function isAppFormat(f: string): f is AppFigureFormat {
  return (APP_FIGURE_FORMATS as readonly string[]).includes(f);
}

function isLedgerFormat(f: string): f is LedgerFigureFormat {
  return (LEDGER_FIGURE_FORMATS as readonly string[]).includes(f);
}

// ── App formats: sprigr-analytics figureText ──────────────────────────────

const APP_DEFAULT_DIGITS: Record<AppFigureFormat, { min: number; max: number }> = {
  currency: { min: 2, max: 2 },
  percent_fraction: { min: 0, max: 1 },
  integer: { min: 0, max: 0 },
  number: { min: 0, max: 2 },
};

const writers = new Map<string, Intl.NumberFormat>();

function appText(n: number, format: AppFigureFormat, decimals: number | undefined, grouping: boolean): string {
  const digits = decimals !== undefined ? { min: decimals, max: decimals } : APP_DEFAULT_DIGITS[format];
  const id = `${format}:${digits.min}:${digits.max}:${grouping}`;
  let writer = writers.get(id);
  if (!writer) {
    writer = new Intl.NumberFormat('en-AU', {
      ...(format === 'percent_fraction' ? { style: 'percent' as const } : {}),
      minimumFractionDigits: digits.min,
      maximumFractionDigits: digits.max,
      useGrouping: grouping,
    });
    writers.set(id, writer);
  }
  return writer.format(n);
}

// ── Ledger formats: sprigr-team figures-ledger formatFigureValue ─────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function roundTo(v: number, d: number): string {
  const f = 10 ** d;
  const rounded = Math.round((Math.abs(v) + Number.EPSILON) * f) / f;
  return rounded.toFixed(d);
}

function grouped(v: number, d: number): string {
  const [int = '', frac] = roundTo(v, d).split('.');
  const withCommas = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const sign = v < 0 && Number(roundTo(v, d)) !== 0 ? '-' : '';
  return `${sign}${withCommas}${frac ? `.${frac}` : ''}`;
}

function dateParts(v: number | string): { y: number; m: number; d: number } | null {
  if (typeof v === 'number') {
    const dt = new Date(v);
    return Number.isNaN(dt.getTime()) ? null : { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v.trim());
  if (!m) return null;
  const parts = { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
  return parts.m >= 1 && parts.m <= 12 && parts.d >= 1 && parts.d <= 31 ? parts : null;
}

function ledgerText(v: number | string, fmt: LedgerFigureFormat, decimals: number | undefined): string {
  if (fmt === 'text' || (typeof v === 'string' && fmt !== 'date')) return String(v);
  if (fmt === 'date') {
    const p = dateParts(v);
    return p ? `${p.d} ${MONTHS[p.m - 1]} ${p.y}` : String(v);
  }
  const n = v as number;
  if (fmt === 'aud') {
    const body = grouped(Math.abs(n), decimals ?? 2);
    return `${n < 0 && Number(roundTo(n, decimals ?? 2)) !== 0 ? '-' : ''}$${body}`;
  }
  if (fmt === 'percent') return `${grouped(n, decimals ?? 1)}%`;
  if (fmt === 'duration') {
    const total = Math.round(Math.abs(n));
    const parts: string[] = [];
    const units: Array<[string, number]> = [['d', 86_400], ['h', 3_600], ['m', 60], ['s', 1]];
    let rest = total;
    for (const [u, s] of units) {
      const q = Math.floor(rest / s);
      rest -= q * s;
      if (q > 0) parts.push(`${q}${u}`);
      if (parts.length === 2) break;
    }
    return `${n < 0 ? '-' : ''}${parts.length ? parts.join(' ') : '0s'}`;
  }
  if (decimals !== undefined) return grouped(n, decimals);
  const two = grouped(n, 2);
  return two.includes('.') ? two.replace(/\.?0+$/, '') : two;
}
