/**
 * The reporting model: what a tenant's tables mean in the words its people use.
 *
 * A model is data, written per install. Nothing here names a tenant, a source
 * system or a column of theirs. `validateModel` takes untrusted JSON and either
 * returns a model the compiler can rely on, or every problem it found.
 */
import { formulaRefs, parseFormula } from './formula';
import { isIsoDate, type NamedPeriod, type PeriodCalendar } from './periods';
import { ReportingError } from './reasons';
import { isIdentifier, isRouteWord, isStageName } from './sql';

export const MODEL_VERSION = 1;
export const MEASURE_AGGS = ['sum', 'count', 'count_distinct', 'min', 'max', 'avg'] as const;
export type MeasureAgg = (typeof MEASURE_AGGS)[number];
export const MEASURE_FORMATS = ['number', 'integer', 'currency', 'percent'] as const;
export type MeasureFormat = (typeof MEASURE_FORMATS)[number];

export interface ModelStream {
  key: string;
  label: string;
  /** The conformed fact table. */
  table: string;
  /** Its date column. */
  date: string;
  /** Dimension key to the fact column that holds that dimension's code. */
  dimension_keys: Record<string, string>;
  /** Other columns of the fact table a transaction list can show: a document number, a reference. */
  columns: ModelStreamColumn[];
  /** Tables that hold this stream already added up by month. A view one of them covers can be answered from it. */
  rollups: ModelRollup[];
  /**
   * Rows of the table the stream leaves out, in the shape a view's dimension filter takes. Every read of
   * the stream keeps only the rows that pass, so the figures leave out those rows wherever they are read.
   */
  where?: StreamFilter;
  /** An older month-end table, read for the months that end before the stream's table starts. */
  history?: StreamHistory;
}

/**
 * Month-end rows of a snapshot stream, kept in a separate table. Each row reads as the last day of its month,
 * and only months that end before the stream table's first day are read, so the two never overlap.
 */
export interface StreamHistory {
  table: string;
  /** Its date column: the first day of the month a row covers. */
  date: string;
  /** The stream's dimensions the history keeps: dimension key to the history column that holds the code. */
  dimension_keys: Record<string, string>;
  /** Stream column to the history column that holds it. A stream column with none reads blank on those months. */
  columns: Record<string, string>;
}

/** Keeps the rows whose code, or `property`, of a dimension passes, as a view's dimension rule does. */
export interface StreamFilterRule { dimension: string; property?: string; cmp: StreamFilterCmp; values: string[] }
export interface StreamFilterGroup { op: 'and' | 'or'; rules: StreamFilter[] }
export type StreamFilter = StreamFilterRule | StreamFilterGroup;
export const STREAM_FILTER_CMPS = ['in', 'not_in', 'contains', 'not_contains'] as const;
export type StreamFilterCmp = (typeof STREAM_FILTER_CMPS)[number];
/** How deep a stream filter's groups may nest, as a view's filters may. */
export const MAX_STREAM_FILTER_DEPTH = 3;

/**
 * One rollup of a stream: its figures added up by month and by some of the stream's dimensions.
 * It is small enough to hand to a browser, where the fact table is not.
 */
export interface ModelRollup {
  key: string;
  table: string;
  /** Its date column: the first day of the month a row covers. */
  date: string;
  /** The stream's dimensions the rollup keeps: dimension key to the rollup column that holds the code. */
  dimension_keys: Record<string, string>;
  /**
   * The stream's measures the rollup carries: measure key to the rollup column that holds it for the row's
   * month. A sum or a count is added up again, a least or greatest value is taken again. A snapshot, a
   * distinct count and an average cannot be rebuilt from months, so a rollup never carries one.
   */
  measure_columns: Record<string, string>;
}

export interface ModelProperty {
  key: string;
  label: string;
  column: string;
  /** The dimension whose code `column` holds: the property then reads that member's name, off that dimension's table. */
  of?: string;
}
export interface ModelStreamColumn { key: string; label: string; column: string }

export interface ModelDimension {
  key: string;
  label: string;
  /** Lookup table with one row per code. Without it the code is all there is. */
  table?: string;
  code?: string;
  name?: string;
  properties: ModelProperty[];
  /** This dimension is an attribute of another: that dimension's table holds this one's code in `column`. */
  via?: { dimension: string; column: string };
  /** The heading a host lists this dimension under. The compiler does not read it. */
  group?: string;
}

export interface ModelBaseMeasure {
  key: string;
  label: string;
  agg: MeasureAgg;
  /** Absent only for `count`. */
  column?: string;
  /** A second column of the same row: the measure reads `column` times this one, row by row (units times a unit cost). */
  times?: string;
  /**
   * `count_distinct` only, in place of `column`: how many different members of this dimension the rows hold. The
   * stream may reach it only through another dimension, such as suppliers through the product on a sales line.
   */
  dimension?: string;
  stream: string;
  format: MeasureFormat;
  /** A level, not a flow (stock on hand): the latest value in a period, never a sum over time. */
  snapshot: boolean;
  /** Set by the compiler when it reads a rollup, never read from a model: `column` already holds this count for each row. */
  rolled?: boolean;
}

export interface ModelFormulaMeasure {
  key: string;
  label: string;
  formula: string;
  format: MeasureFormat;
}

export type ModelMeasure = ModelBaseMeasure | ModelFormulaMeasure;

export interface ReportingModel {
  model_version: typeof MODEL_VERSION;
  streams: ModelStream[];
  dimensions: ModelDimension[];
  measures: ModelMeasure[];
  periods: PeriodCalendar;
}

export const MODEL_PROBLEMS = [
  'not_an_object', 'unsupported_model_version', 'no_streams', 'missing_field', 'bad_key', 'bad_identifier',
  'duplicate_key', 'unknown_stream', 'unknown_dimension', 'dimension_table_incomplete', 'via_parent_has_no_table',
  'dimension_cycle', 'measure_shape', 'unknown_agg', 'unknown_format', 'formula_invalid', 'formula_unknown_measure',
  'formula_cycle', 'bad_fiscal_month', 'bad_week_start', 'bad_date', 'period_range_inverted',
  'measure_dimension_not_on_stream', 'rollup_dimension_not_on_stream', 'rollup_measure_unknown', 'rollup_measure_not_additive',
  'reserved_table_name', 'reserved_name', 'stream_filter_invalid', 'stream_filter_not_on_stream',
  'history_invalid', 'history_dimension_not_on_stream', 'history_on_flow_stream', 'label_too_long',
  'wrong_type',
] as const;
/** The longest label a model holds, counted after trimming. A longer one is a problem, never cut (#340). */
export const MAX_LABEL_LENGTH = 120;
/** The longest `group` of a dimension, counted and refused the same way (#429). */
export const MAX_GROUP_LENGTH = 80;
export type ModelProblemReason = (typeof MODEL_PROBLEMS)[number];

export interface ModelProblem { reason: ModelProblemReason; path: string; detail: string }
export const MODEL_NOTICES = ['unknown_field', 'missing_label'] as const;
/** Something in an accepted model that the returned one does not hold as sent: a field left out, or a label its key stands in for (#340). */
export interface ModelNotice { reason: (typeof MODEL_NOTICES)[number]; path: string }
export type ModelValidation = { ok: true; model: ReportingModel; notices: ModelNotice[] } | { ok: false; problems: ModelProblem[] };

/** The fields each kind of entry can have. One that another entry of its kind takes is not unknown. */
const FIELDS = {
  model: ['model_version', 'streams', 'dimensions', 'measures', 'periods'],
  stream: ['key', 'label', 'table', 'date', 'dimension_keys', 'columns', 'rollups', 'where', 'history'],
  column: ['key', 'label', 'column'],
  rollup: ['key', 'table', 'date', 'dimension_keys', 'measure_columns'],
  filter: ['op', 'rules', 'dimension', 'property', 'cmp', 'values'],
  history: ['table', 'date', 'dimension_keys', 'columns'],
  dimension: ['key', 'label', 'table', 'code', 'name', 'properties', 'via', 'group'],
  property: ['key', 'label', 'column', 'of'],
  via: ['dimension', 'column'],
  measure: ['key', 'label', 'agg', 'column', 'times', 'dimension', 'stream', 'format', 'snapshot', 'formula'],
  periods: ['fiscal_year_start_month', 'week_start', 'custom'],
  period: ['key', 'label', 'from', 'to'],
} as const;

const KEY_RX = /^[a-z][a-z0-9_]{0,62}$/;

type Rec = Record<string, unknown>;
function isRec(v: unknown): v is Rec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
/** True when `record` has `k` as its own entry, so a key such as "constructor" finds nothing. */
function has(record: Record<string, unknown>, k: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, k);
}

export function isFormulaMeasure(m: ModelMeasure): m is ModelFormulaMeasure {
  return 'formula' in m;
}

export function validateModel(input: unknown): ModelValidation {
  const problems: ModelProblem[] = [];
  const bad = (reason: ModelProblemReason, path: string, detail: string): void => { problems.push({ reason, path, detail }); };

  if (!isRec(input)) return { ok: false, problems: [{ reason: 'not_an_object', path: '', detail: 'the model must be a JSON object' }] };
  if (input.model_version !== MODEL_VERSION) {
    return { ok: false, problems: [{ reason: 'unsupported_model_version', path: 'model_version', detail: `this package reads model_version ${MODEL_VERSION}` }] };
  }

  const notices: ModelNotice[] = [];
  /** Lists the fields of `raw` that its kind of entry does not have. `prefix` is its path and a dot, or empty for the model. */
  const fields = (raw: Rec, prefix: string, kind: keyof typeof FIELDS): void => {
    const known: readonly string[] = FIELDS[kind];
    Object.keys(raw).forEach((name) => { if (raw[name] !== undefined && !known.includes(name)) notices.push({ reason: 'unknown_field', path: `${prefix}${name}` }); });
  };
  fields(input, '', 'model');

  // A field left out or null is empty. One of another type is a problem, or the save would drop what was sent (#340).
  const listAt = (v: unknown, path: string): unknown[] => {
    if (v !== undefined && v !== null && !Array.isArray(v)) bad('wrong_type', path, 'this must be a list');
    return list(v);
  };
  const recAt = (v: unknown, path: string): Rec => {
    if (isRec(v)) return v;
    if (v !== undefined && v !== null) bad('wrong_type', path, 'this must be an object');
    return {};
  };
  const key = (v: unknown, path: string): string | null => {
    if (typeof v === 'string' && KEY_RX.test(v)) return v;
    bad('bad_key', path, 'a key is lower case letters, digits and underscores, starting with a letter');
    return null;
  };
  const ident = (v: unknown, path: string): string | null => {
    if (isIdentifier(v)) {
      if (!isRouteWord(v)) return v;
      bad('reserved_name', path, `"${v}" is a word the query route refuses anywhere in a statement, in quotes or not`);
      return null;
    }
    bad(v === undefined ? 'missing_field' : 'bad_identifier', path, 'a table or column must be a plain name');
    return null;
  };
  /** A table: a plain name that is not one the compiler gives a stage of its own statement. */
  const tableName = (v: unknown, path: string): string | null => {
    const name = ident(v, path);
    if (name === null || !isStageName(name)) return name;
    bad('reserved_table_name', path, `"${name}" is a name the compiler gives a stage of its statement, so the table would not be read`);
    return null;
  };
  const label = (v: unknown, fallback: string, path: string): string => {
    if (typeof v !== 'string' || v.trim() === '') { notices.push({ reason: 'missing_label', path: `${path}.label` }); return fallback; }
    const text = v.trim();
    if (text.length > MAX_LABEL_LENGTH) bad('label_too_long', `${path}.label`, `a label is at most ${MAX_LABEL_LENGTH} characters and this one is ${text.length}`);
    return text;
  };
  const unique = (seen: Set<string>, k: string, path: string): boolean => {
    if (seen.has(k)) { bad('duplicate_key', path, `"${k}" is used twice`); return false; }
    seen.add(k);
    return true;
  };

  // Dimensions first, since streams and each other refer to them.
  const dimensions: ModelDimension[] = [];
  const dimKeys = new Set<string>();
  listAt(input.dimensions, 'dimensions').forEach((raw, i) => {
    const path = `dimensions[${i}]`;
    if (!isRec(raw)) { bad('missing_field', path, 'a dimension must be an object'); return; }
    fields(raw, `${path}.`, 'dimension');
    const k = key(raw.key, `${path}.key`);
    if (k === null || !unique(dimKeys, k, `${path}.key`)) return;
    const dim: ModelDimension = { key: k, label: label(raw.label, k, path), properties: [] };
    if (raw.table !== undefined) {
      const table = tableName(raw.table, `${path}.table`);
      const code = ident(raw.code, `${path}.code`);
      if (table !== null && code !== null) { dim.table = table; dim.code = code; }
      if (raw.name !== undefined) { const name = ident(raw.name, `${path}.name`); if (name !== null) dim.name = name; }
    } else if (raw.code !== undefined || raw.name !== undefined || list(raw.properties).length > 0) {
      bad('dimension_table_incomplete', path, 'code, name and properties need a table');
    }
    const propKeys = new Set<string>(['code', 'name']);
    listAt(raw.properties, `${path}.properties`).forEach((rawProp, j) => {
      const propPath = `${path}.properties[${j}]`;
      if (!isRec(rawProp)) { bad('missing_field', propPath, 'a property must be an object'); return; }
      fields(rawProp, `${propPath}.`, 'property');
      const pk = key(rawProp.key, `${propPath}.key`);
      const column = ident(rawProp.column, `${propPath}.column`);
      if (pk === null || column === null || !unique(propKeys, pk, `${propPath}.key`)) return;
      const property: ModelProperty = { key: pk, label: label(rawProp.label, pk, propPath), column };
      if (rawProp.of !== undefined && rawProp.of !== null) {
        const of = key(rawProp.of, `${propPath}.of`);
        if (of === null) return;
        property.of = of;
      }
      dim.properties.push(property);
    });
    if (raw.via !== undefined && raw.via !== null) {
      if (!isRec(raw.via)) { bad('missing_field', `${path}.via`, 'via must be an object'); } else {
        fields(raw.via, `${path}.via.`, 'via');
        const parent = key(raw.via.dimension, `${path}.via.dimension`);
        const column = ident(raw.via.column, `${path}.via.column`);
        if (parent !== null && column !== null) dim.via = { dimension: parent, column };
      }
    }
    if (typeof raw.group === 'string') {
      const group = raw.group.trim();
      if (group.length > MAX_GROUP_LENGTH) bad('label_too_long', `${path}.group`, `a group is at most ${MAX_GROUP_LENGTH} characters and this one is ${group.length}`);
      if (group !== '') dim.group = group;
    } else if (raw.group !== undefined && raw.group !== null) {
      bad('wrong_type', `${path}.group`, 'a group must be text');
    }
    dimensions.push(dim);
  });
  const dimByKey = new Map(dimensions.map((d) => [d.key, d]));
  dimensions.forEach((dim) => {
    dim.properties.forEach((p) => {
      if (p.of === undefined) return;
      const path = `dimensions.${dim.key}.properties.${p.key}.of`;
      const named = dimByKey.get(p.of);
      if (!named) bad('unknown_dimension', path, `no dimension "${p.of}"`);
      else if (named.table === undefined || named.name === undefined) bad('dimension_table_incomplete', path, `"${named.key}" has no table with a name to read`);
    });
    if (!dim.via) return;
    const parent = dimByKey.get(dim.via.dimension);
    if (!parent) { bad('unknown_dimension', `dimensions.${dim.key}.via`, `no dimension "${dim.via.dimension}"`); return; }
    if (!parent.table) bad('via_parent_has_no_table', `dimensions.${dim.key}.via`, `"${parent.key}" has no table to hold "${dim.via.column}"`);
    const seen = new Set<string>([dim.key]);
    let cursor: ModelDimension | undefined = parent;
    while (cursor) {
      if (seen.has(cursor.key)) { bad('dimension_cycle', `dimensions.${dim.key}.via`, 'the via chain loops back on itself'); break; }
      seen.add(cursor.key);
      cursor = cursor.via ? dimByKey.get(cursor.via.dimension) : undefined;
    }
  });

  /** True when a stream with these keys reads `dimKey`: it holds the code, or a dimension it holds is the parent of one that does. */
  const onStream = (dimKey: string, keys: Record<string, string>, depth = 0): boolean => {
    if (has(keys, dimKey)) return true;
    const via = dimByKey.get(dimKey)?.via;
    return via !== undefined && depth < 20 && onStream(via.dimension, keys, depth + 1);
  };
  /** A stream's filter, checked as a view's dimension filter is when it runs; null when it is refused. */
  const streamFilter = (raw: unknown, path: string, depth: number, keys: Record<string, string>): StreamFilter | null => {
    const invalid = (detail: string): null => { bad('stream_filter_invalid', path, detail); return null; };
    if (!isRec(raw)) return invalid('a stream filter is a rule or a group of rules');
    fields(raw, `${path}.`, 'filter');
    if (raw.rules !== undefined || raw.op !== undefined) {
      if (depth > MAX_STREAM_FILTER_DEPTH) return invalid(`groups nest deeper than ${MAX_STREAM_FILTER_DEPTH} levels`);
      const op = raw.op;
      if (op !== 'and' && op !== 'or') return invalid('a group needs op "and" or "or"');
      const rules = list(raw.rules);
      if (rules.length === 0) return invalid('a group has no rules');
      const kept = rules.map((rule, i) => streamFilter(rule, `${path}.rules[${i}]`, depth + 1, keys));
      return kept.every((r): r is StreamFilter => r !== null) ? { op, rules: kept } : null;
    }
    if (raw.measure !== undefined) return invalid('a stream filter tests dimensions, not measures');
    if (typeof raw.dimension !== 'string') return invalid('a rule names a dimension');
    const dim = dimByKey.get(raw.dimension);
    if (!dim) { bad('unknown_dimension', path, `no dimension "${raw.dimension}"`); return null; }
    if (!onStream(dim.key, keys)) { bad('stream_filter_not_on_stream', path, `the stream has no "${dim.key}", directly or through a parent`); return null; }
    const property = raw.property === undefined || raw.property === 'code' ? undefined : raw.property;
    if (property !== undefined) {
      const known = (property === 'name' && dim.name !== undefined) || dim.properties.some((p) => p.key === property);
      if (!known) return invalid(`"${dim.key}" has no property "${String(property)}"`);
    }
    if (!(STREAM_FILTER_CMPS as readonly unknown[]).includes(raw.cmp)) return invalid(`cmp must be one of ${STREAM_FILTER_CMPS.join(', ')}`);
    const cmp = raw.cmp as StreamFilterCmp;
    const values = list(raw.values);
    if (values.length === 0) return invalid('a rule needs at least one value');
    if (!values.every((v) => typeof v === 'string' || typeof v === 'number')) return invalid('a value is text or a number');
    const texts = values.map(String);
    if ((cmp === 'contains' || cmp === 'not_contains') && texts.some((t) => t === '' || t.length > 200)) {
      return invalid('a text to look for is 1 to 200 characters');
    }
    return { dimension: dim.key, ...(typeof property === 'string' ? { property } : {}), cmp, values: texts };
  };

  const streamHistory = (raw: unknown, path: string, keys: Record<string, string>): StreamHistory | null => {
    if (!isRec(raw)) { bad('history_invalid', path, 'a history must be an object'); return null; }
    fields(raw, `${path}.`, 'history');
    const table = tableName(raw.table, `${path}.table`);
    const date = ident(raw.date, `${path}.date`);
    let ok = table !== null && date !== null;
    const dims: Record<string, string> = {};
    Object.entries(recAt(raw.dimension_keys, `${path}.dimension_keys`)).forEach(([dimKey, column]) => {
      const colPath = `${path}.dimension_keys.${dimKey}`;
      if (!has(keys, dimKey)) { bad('history_dimension_not_on_stream', colPath, `the stream has no dimension "${dimKey}"`); ok = false; return; }
      const col = ident(column, colPath);
      if (col === null) { ok = false; return; }
      dims[dimKey] = col;
    });
    const columns: Record<string, string> = {};
    Object.entries(isRec(raw.columns) ? raw.columns : {}).forEach(([streamCol, column]) => {
      const from = ident(streamCol, `${path}.columns`);
      const col = ident(column, `${path}.columns.${streamCol}`);
      if (from === null || col === null) { ok = false; return; }
      columns[from] = col;
    });
    if (Object.keys(columns).length === 0) { bad('history_invalid', `${path}.columns`, 'a history needs at least one column'); ok = false; }
    return ok ? { table: table!, date: date!, dimension_keys: dims, columns } : null;
  };

  const streams: ModelStream[] = [];
  const streamKeys = new Set<string>();
  const historyPaths = new Map<string, string>();
  listAt(input.streams, 'streams').forEach((raw, i) => {
    const path = `streams[${i}]`;
    if (!isRec(raw)) { bad('missing_field', path, 'a stream must be an object'); return; }
    fields(raw, `${path}.`, 'stream');
    const k = key(raw.key, `${path}.key`);
    const table = tableName(raw.table, `${path}.table`);
    const date = ident(raw.date, `${path}.date`);
    if (k === null || table === null || date === null || !unique(streamKeys, k, `${path}.key`)) return;
    const dimension_keys: Record<string, string> = {};
    Object.entries(recAt(raw.dimension_keys, `${path}.dimension_keys`)).forEach(([dimKey, column]) => {
      const colPath = `${path}.dimension_keys.${dimKey}`;
      if (!dimByKey.has(dimKey)) { bad('unknown_dimension', colPath, `no dimension "${dimKey}"`); return; }
      const col = ident(column, colPath);
      if (col !== null) dimension_keys[dimKey] = col;
    });
    const columns: ModelStreamColumn[] = [];
    const columnKeys = new Set<string>();
    listAt(raw.columns, `${path}.columns`).forEach((rawCol, j) => {
      const colPath = `${path}.columns[${j}]`;
      if (!isRec(rawCol)) { bad('missing_field', colPath, 'a stream column must be an object'); return; }
      fields(rawCol, `${colPath}.`, 'column');
      const ck = key(rawCol.key, `${colPath}.key`);
      const col = ident(rawCol.column, `${colPath}.column`);
      if (ck === null || col === null || !unique(columnKeys, ck, `${colPath}.key`)) return;
      columns.push({ key: ck, label: label(rawCol.label, ck, colPath), column: col });
    });
    const rollups: ModelRollup[] = [];
    const rollupKeys = new Set<string>();
    listAt(raw.rollups, `${path}.rollups`).forEach((rawRollup, j) => {
      const rollupPath = `${path}.rollups[${j}]`;
      if (!isRec(rawRollup)) { bad('missing_field', rollupPath, 'a rollup must be an object'); return; }
      fields(rawRollup, `${rollupPath}.`, 'rollup');
      const rk = key(rawRollup.key, `${rollupPath}.key`);
      const rollupTable = tableName(rawRollup.table, `${rollupPath}.table`);
      const rollupDate = ident(rawRollup.date, `${rollupPath}.date`);
      if (rk === null || rollupTable === null || rollupDate === null || !unique(rollupKeys, rk, `${rollupPath}.key`)) return;
      const kept: Record<string, string> = {};
      Object.entries(recAt(rawRollup.dimension_keys, `${rollupPath}.dimension_keys`)).forEach(([dimKey, column]) => {
        const colPath = `${rollupPath}.dimension_keys.${dimKey}`;
        if (!has(dimension_keys, dimKey)) { bad('rollup_dimension_not_on_stream', colPath, `the stream has no dimension "${dimKey}"`); return; }
        const col = ident(column, colPath);
        if (col !== null) kept[dimKey] = col;
      });
      // Which measures these may be is checked once the measures are read, below.
      const measure_columns: Record<string, string> = {};
      Object.entries(recAt(rawRollup.measure_columns, `${rollupPath}.measure_columns`)).forEach(([measureKey, column]) => {
        const col = ident(column, `${rollupPath}.measure_columns.${measureKey}`);
        if (col !== null) measure_columns[measureKey] = col;
      });
      rollups.push({ key: rk, table: rollupTable, date: rollupDate, dimension_keys: kept, measure_columns });
    });
    const stream: ModelStream = { key: k, label: label(raw.label, k, path), table, date, dimension_keys, columns, rollups };
    if (raw.where !== undefined && raw.where !== null) {
      const where = streamFilter(raw.where, `${path}.where`, 0, dimension_keys);
      if (where !== null) stream.where = where;
    }
    if (raw.history !== undefined && raw.history !== null) {
      const history = streamHistory(raw.history, `${path}.history`, dimension_keys);
      if (history !== null) { stream.history = history; historyPaths.set(k, `${path}.history`); }
    }
    streams.push(stream);
  });
  if (streams.length === 0 && problems.length === 0) bad('no_streams', 'streams', 'a model needs at least one stream');
  const defaultStream = streams[0]?.key;

  const measures: ModelMeasure[] = [];
  const measureKeys = new Set<string>();
  listAt(input.measures, 'measures').forEach((raw, i) => {
    const path = `measures[${i}]`;
    if (!isRec(raw)) { bad('missing_field', path, 'a measure must be an object'); return; }
    fields(raw, `${path}.`, 'measure');
    if (raw.snapshot !== undefined && raw.snapshot !== null && typeof raw.snapshot !== 'boolean') bad('wrong_type', `${path}.snapshot`, 'this must be true or false');
    const k = key(raw.key, `${path}.key`);
    if (k === null || !unique(measureKeys, k, `${path}.key`)) return;
    let format: MeasureFormat = 'number';
    if (raw.format !== undefined) {
      if ((MEASURE_FORMATS as readonly unknown[]).includes(raw.format)) format = raw.format as MeasureFormat;
      else bad('unknown_format', `${path}.format`, `format must be one of ${MEASURE_FORMATS.join(', ')}`);
    }
    const hasFormula = raw.formula !== undefined;
    const hasAgg = raw.agg !== undefined || raw.column !== undefined || raw.times !== undefined;
    if (hasFormula === hasAgg) { bad('measure_shape', path, 'a measure is either an agg over a column or a formula, not both and not neither'); return; }
    if (hasFormula) {
      if (typeof raw.formula !== 'string') { bad('formula_invalid', `${path}.formula`, 'a formula must be text'); return; }
      measures.push({ key: k, label: label(raw.label, k, path), formula: raw.formula, format });
      return;
    }
    if (!(MEASURE_AGGS as readonly unknown[]).includes(raw.agg)) { bad('unknown_agg', `${path}.agg`, `agg must be one of ${MEASURE_AGGS.join(', ')}`); return; }
    const agg = raw.agg as MeasureAgg;
    const stream = raw.stream === undefined ? defaultStream : raw.stream;
    if (typeof stream !== 'string' || !streamKeys.has(stream)) { bad('unknown_stream', `${path}.stream`, `no stream "${String(stream)}"`); return; }
    const measure: ModelBaseMeasure = { key: k, label: label(raw.label, k, path), agg, stream, format, snapshot: raw.snapshot === true };
    if (raw.dimension !== undefined) {
      if (agg !== 'count_distinct' || raw.column !== undefined) { bad('measure_shape', `${path}.dimension`, 'only a count_distinct counts a dimension, and it takes no column beside it'); return; }
      const counted = dimensions.find((d) => d.key === raw.dimension);
      if (!counted) { bad('unknown_dimension', `${path}.dimension`, `no dimension "${String(raw.dimension)}"`); return; }
      const on = streams.find((s) => s.key === stream);
      if (on && !wayTo(dimensions, on, counted.key)) { bad('measure_dimension_not_on_stream', `${path}.dimension`, `the stream has no way to "${counted.key}"`); return; }
      measure.dimension = counted.key;
    } else if (raw.column !== undefined || agg !== 'count') {
      const column = ident(raw.column, `${path}.column`);
      if (column === null) return;
      measure.column = column;
    }
    if (raw.times !== undefined) {
      // A count of a product is the count of its rows, so the second column would be read for nothing.
      if (agg === 'count' || agg === 'count_distinct') { bad('measure_shape', `${path}.times`, 'a count cannot multiply two columns'); return; }
      const times = ident(raw.times, `${path}.times`);
      if (times === null) return;
      measure.times = times;
    }
    measures.push(measure);
  });

  // Formulas: each must parse, name only measures, and not loop.
  const measureByKey = new Map(measures.map((m) => [m.key, m]));

  // Rollups: each measure one carries must be its stream's own, and one that months can be added up to.
  streams.forEach((stream) => {
    stream.rollups.forEach((rollup) => {
      Object.keys(rollup.measure_columns).forEach((measureKey) => {
        const path = `streams.${stream.key}.rollups.${rollup.key}.measure_columns.${measureKey}`;
        const m = measureByKey.get(measureKey);
        if (!m || isFormulaMeasure(m) || m.stream !== stream.key) { bad('rollup_measure_unknown', path, `"${measureKey}" is not a base measure of this stream`); return; }
        if (m.snapshot || m.agg === 'count_distinct' || m.agg === 'avg') bad('rollup_measure_not_additive', path, 'a snapshot, a distinct count or an average cannot be rebuilt from months');
      });
    });
  });

  // History: month-end rows stand in for days, so a measure that adds rows up would count them as extra days.
  streams.forEach((stream) => {
    if (!stream.history) return;
    const flow = measures.find((m) => !isFormulaMeasure(m) && m.stream === stream.key && !m.snapshot);
    if (flow) bad('history_on_flow_stream', historyPaths.get(stream.key) ?? `streams.${stream.key}.history`, `"${flow.key}" adds up rows, and month-end rows would add to it`);
  });

  const refsOf = new Map<string, string[]>();
  measures.forEach((m) => {
    if (!isFormulaMeasure(m)) return;
    try {
      const refs = formulaRefs(parseFormula(m.formula));
      refsOf.set(m.key, refs);
      refs.forEach((ref) => {
        if (!measureByKey.has(ref)) bad('formula_unknown_measure', `measures.${m.key}.formula`, `"${ref}" is not a measure`);
      });
    } catch (err) {
      if (!(err instanceof ReportingError)) throw err;
      bad('formula_invalid', `measures.${m.key}.formula`, err.message);
    }
  });
  const state = new Map<string, 'open' | 'done'>();
  const visit = (k: string): boolean => {
    if (state.get(k) === 'done') return true;
    if (state.get(k) === 'open') return false;
    state.set(k, 'open');
    const fine = (refsOf.get(k) ?? []).every(visit);
    state.set(k, 'done');
    return fine;
  };
  measures.forEach((m) => {
    if (isFormulaMeasure(m) && !visit(m.key)) bad('formula_cycle', `measures.${m.key}.formula`, 'the formula refers back to itself');
  });

  const rawPeriods = recAt(input.periods, 'periods');
  fields(rawPeriods, 'periods.', 'periods');
  const fiscal = rawPeriods.fiscal_year_start_month === undefined ? 1 : rawPeriods.fiscal_year_start_month;
  if (typeof fiscal !== 'number' || !Number.isInteger(fiscal) || fiscal < 1 || fiscal > 12) bad('bad_fiscal_month', 'periods.fiscal_year_start_month', 'must be a whole number from 1 to 12');
  const weekStart = rawPeriods.week_start === undefined ? 'monday' : rawPeriods.week_start;
  if (weekStart !== 'monday' && weekStart !== 'sunday') bad('bad_week_start', 'periods.week_start', 'must be monday or sunday');
  const custom: NamedPeriod[] = [];
  const periodKeys = new Set<string>();
  listAt(rawPeriods.custom, 'periods.custom').forEach((raw, i) => {
    const path = `periods.custom[${i}]`;
    if (!isRec(raw)) { bad('missing_field', path, 'a named period must be an object'); return; }
    fields(raw, `${path}.`, 'period');
    const k = key(raw.key, `${path}.key`);
    if (k === null || !unique(periodKeys, k, `${path}.key`)) return;
    const { from, to } = raw;
    if (!isIsoDate(from) || !isIsoDate(to)) { bad('bad_date', path, 'from and to must be YYYY-MM-DD'); return; }
    if (to < from) { bad('period_range_inverted', path, 'to is before from'); return; }
    custom.push({ key: k, label: label(raw.label, k, path), from, to });
  });

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    model: {
      model_version: MODEL_VERSION,
      streams,
      dimensions,
      measures,
      periods: { fiscal_year_start_month: fiscal as number, week_start: weekStart as 'monday' | 'sunday', custom },
    },
    notices,
  };
}

/**
 * How a stream reaches a dimension: every table and column it reads on the way to the dimension's code, or null
 * when neither the stream nor a dimension it reaches holds it.
 */
function wayTo(dimensions: readonly ModelDimension[], stream: ModelStream, key: string, depth = 0): Array<{ table: string; column: string }> | null {
  if (has(stream.dimension_keys, key)) return [{ table: stream.table, column: stream.dimension_keys[key]! }];
  const via = dimensions.find((d) => d.key === key)?.via;
  if (!via || depth > 20) return null;
  const parent = dimensions.find((d) => d.key === via.dimension);
  const before = wayTo(dimensions, stream, via.dimension, depth + 1);
  if (!before || !parent?.table || !parent.code) return null;
  return [...before, { table: parent.table, column: parent.code }, { table: parent.table, column: via.column }];
}

/**
 * Which measures a role can use, given the tables and columns its build holds.
 * A measure built on a column the role lacks is hidden, not shown as zero.
 */
export function measureAvailability(model: ReportingModel, schema: Record<string, readonly string[]>): Record<string, boolean> {
  const columns = new Map(Object.entries(schema).map(([table, cols]) => [table.toLowerCase(), new Set(cols.map((c) => c.toLowerCase()))]));
  const streamByKey = new Map(model.streams.map((s) => [s.key, s]));
  const measureByKey = new Map(model.measures.map((m) => [m.key, m]));
  const memo = new Map<string, boolean>();
  const available = (k: string, depth: number): boolean => {
    const known = memo.get(k);
    if (known !== undefined) return known;
    const m = measureByKey.get(k);
    let result = false;
    if (m && depth < 30) {
      if (isFormulaMeasure(m)) {
        try { result = formulaRefs(parseFormula(m.formula)).every((ref) => available(ref, depth + 1)); } catch { result = false; }
      } else {
        const stream = streamByKey.get(m.stream);
        const cols = stream ? columns.get(stream.table.toLowerCase()) : undefined;
        result = !!stream && !!cols && cols.has(stream.date.toLowerCase()) && (m.column === undefined || cols.has(m.column.toLowerCase()))
          && (m.times === undefined || cols.has(m.times.toLowerCase()))
          && (m.dimension === undefined || (wayTo(model.dimensions, stream, m.dimension)?.every((step) => columns.get(step.table.toLowerCase())?.has(step.column.toLowerCase())) ?? false));
      }
    }
    memo.set(k, result);
    return result;
  };
  return Object.fromEntries(model.measures.map((m) => [m.key, available(m.key, 0)]));
}

/** What one stream can answer on its own: keys only, in the model's order. */
export interface StreamCatalogue { measures: string[]; dimensions: string[] }

/**
 * By stream key, the measures and dimensions a view of that stream alone can take: the stream's own measures and
 * the formulas that read no other stream, and the dimensions it holds or reaches through `via`. It takes a checked
 * model and knows nothing of roles; `measureAvailability` cuts the measures by those.
 */
export function streamCatalogue(model: ReportingModel): Record<string, StreamCatalogue> {
  const measureByKey = new Map(model.measures.map((m) => [m.key, m]));
  const readsOnly = (stream: string, key: string): boolean => {
    const m = measureByKey.get(key);
    if (!m) return false;
    return isFormulaMeasure(m) ? formulaRefs(parseFormula(m.formula)).every((ref) => readsOnly(stream, ref)) : m.stream === stream;
  };
  return Object.fromEntries(model.streams.map((stream) => [stream.key, {
    measures: model.measures.filter((m) => readsOnly(stream.key, m.key)).map((m) => m.key),
    dimensions: model.dimensions.filter((d) => wayTo(model.dimensions, stream, d.key) !== null).map((d) => d.key),
  }]));
}
