/**
 * What a view adds on top of the model: calculations of its own, columns it hides and the number
 * format of a column. Each is optional, and a view without them compiles exactly as it would anyway.
 */
import type { CompiledColumn, ViewState } from './compile';
import { formulaRefs, parseFormula } from './formula';
import { MEASURE_FORMATS, type MeasureFormat, type ModelFormulaMeasure, type ReportingModel } from './model';
import { ReportingError } from './reasons';

/** A calculated measure the view defines for itself. It is listed in `measures` like a measure of the model. */
export interface ViewCalculation {
  /** A key no measure of the model holds. The result names its column `m__<key>` as for any measure. */
  key: string;
  label?: string;
  /** A formula over measures of the model and the calculations listed before this one. */
  formula: string;
  /** `number` when absent. */
  format?: string;
}

/** How one result column shows its figures. A field left out keeps what the model gives. */
export interface ViewNumberFormat {
  /** A measure format, as in the model and on a custom column: `number`, `integer`, `currency` or `percent`. */
  format?: string;
  /** Digits after the point, 0 to 6. */
  decimals?: number;
  /** Separate thousands. */
  thousands?: boolean;
}

const KEY_RX = /^[a-z][a-z0-9_]{0,62}$/;
const MAX_DECIMALS = 6;

function fail(reason: 'bad_calculation' | 'bad_format' | 'unknown_column' | 'no_measures', detail: string): never {
  throw new ReportingError(reason, detail);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The model with the view's calculations added as formula measures, or the model itself when it has none. */
export function withCalculations(model: ReportingModel, view: ViewState): ReportingModel {
  const listed = view.calculations;
  if (listed === undefined) return model;
  if (!Array.isArray(listed)) fail('bad_calculation', 'calculations must be a list');
  if (listed.length === 0) return model;
  const known = new Set(model.measures.map((m) => m.key));
  const added: ModelFormulaMeasure[] = listed.map((raw: unknown, i) => {
    if (!isRecord(raw)) fail('bad_calculation', `calculation ${i + 1} is not an object`);
    const { key, label, formula, format } = raw;
    if (typeof key !== 'string' || !KEY_RX.test(key)) fail('bad_calculation', `calculation ${i + 1} needs a key of lower case letters, digits and _`);
    if (known.has(key)) fail('bad_calculation', `"${key}" is already a measure`);
    if (typeof formula !== 'string') fail('bad_calculation', `calculation "${key}" needs a formula`);
    if (label !== undefined && typeof label !== 'string') fail('bad_calculation', `the label of calculation "${key}" must be text`);
    if (format !== undefined && !(MEASURE_FORMATS as readonly unknown[]).includes(format)) fail('bad_calculation', `"${String(format)}" is not a format`);
    // Only what the model holds and the calculations before this one: a calculation never reads itself or a later one.
    for (const ref of formulaRefs(parseFormula(formula))) {
      if (!known.has(ref)) throw new ReportingError('formula_unknown_measure', `calculation "${key}" reads "${ref}", which is not a measure or an earlier calculation`);
    }
    known.add(key);
    return { key, label: label === undefined || label === '' ? key : label, formula, format: (format ?? 'number') as MeasureFormat };
  });
  return { ...model, measures: [...model.measures, ...added] };
}

/** The columns as the view shows them: hidden ones left out and formats applied. The statement is not changed. */
export function shownColumns(view: ViewState, columns: CompiledColumn[]): CompiledColumn[] {
  const { hidden_columns: hidden, formats } = view;
  if (hidden === undefined && formats === undefined) return columns;
  const measureNames = new Set(columns.filter((c) => c.kind === 'measure').map((c) => c.name));

  if (hidden !== undefined && !Array.isArray(hidden)) fail('unknown_column', 'hidden_columns must be a list of result columns');
  const hide = new Set<string>();
  for (const name of hidden ?? []) {
    if (typeof name !== 'string' || !measureNames.has(name)) fail('unknown_column', `"${String(name)}" is not a measure column of this view`);
    hide.add(name);
  }
  if (hide.size > 0 && [...measureNames].every((name) => hide.has(name))) fail('no_measures', 'every measure column of the view is hidden');

  if (formats !== undefined && !isRecord(formats)) fail('bad_format', 'formats must map result columns to a format');
  const shape = new Map<string, Partial<CompiledColumn>>();
  for (const [name, raw] of Object.entries(formats ?? {})) {
    if (!measureNames.has(name)) fail('unknown_column', `"${name}" is not a measure column of this view`);
    if (!isRecord(raw)) fail('bad_format', `the format of "${name}" must be an object`);
    const { format, decimals, thousands } = raw;
    if (format !== undefined && !(MEASURE_FORMATS as readonly unknown[]).includes(format)) fail('bad_format', `"${String(format)}" is not a format`);
    if (decimals !== undefined && (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS)) {
      fail('bad_format', `decimals of "${name}" must be a whole number from 0 to ${MAX_DECIMALS}`);
    }
    if (thousands !== undefined && typeof thousands !== 'boolean') fail('bad_format', `thousands of "${name}" must be true or false`);
    shape.set(name, {
      ...(format !== undefined ? { format: format as string } : {}),
      ...(decimals !== undefined ? { decimals: decimals as number } : {}),
      ...(thousands !== undefined ? { thousands: thousands as boolean } : {}),
    });
  }

  return columns.filter((c) => !hide.has(c.name)).map((c) => (shape.has(c.name) ? { ...c, ...shape.get(c.name) } : c));
}
