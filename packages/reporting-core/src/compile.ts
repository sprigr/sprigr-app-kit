/**
 * The compiler: a view state in, one DuckDB statement out, plus the column map
 * a grid renders from. The same statement runs through the platform's query
 * route or in DuckDB in the browser.
 *
 * It never decides who may see a column or a row. It runs against whatever
 * tables the caller's role holds.
 *
 * Shape of a grouped statement (period mode, total row on):
 *
 *   WITH g AS (
 *     SELECT <code> AS "code", <properties>, <one column per measure and period>, <totals>
 *     FROM (SELECT *, CASE ... END AS "__b" FROM <fact> WHERE <date window>) AS f
 *     LEFT JOIN <dimension tables>
 *     WHERE <drill path, dimension filters, keyword>
 *     GROUP BY GROUPING SETS ((<code>), ())
 *   ), r AS (<measure filters, row number per sort, row count>)
 *   SELECT ... one page of rows, with the total row first
 *
 * Each period column is an aggregate with `FILTER (WHERE "__b" = n)`, so the
 * date is compared once per row, not once per column. Where every measure can be
 * added up twice, FROM holds the rows already grouped by code and period, so
 * those filters test one row per member and period. Variance mode reads two
 * windows the same way and adds a stage `v` that subtracts them. Transaction
 * mode lists the fact rows themselves and has no GROUP BY. Stream mode groups
 * each stream in its own stage and folds the stages into one row per member.
 * Matrix mode groups by two dimensions and returns one row per cell.
 */
import { emitFormulaSql, formulaRefs, parseFormula, type FormulaNode } from './formula';
import { MEASURE_FORMATS, isFormulaMeasure, type MeasureFormat, type ModelBaseMeasure, type ModelDimension, type ModelMeasure, type ModelRollup, type ModelStream, type ReportingModel, type StreamFilter, type StreamFilterRule } from './model';
import { addDays, comparisonWindow, daysBetween, monthsRange, resolvePeriod, splitWindow, type PeriodBucket, type PeriodSpec, type PeriodWindow } from './periods';
import { ReportingError, refusalOf, type Refusal, type ReportingReason } from './reasons';
import { bindValues, isIdentifier, likePattern, quoteIdent as q, sqlDate, sqlNumber, sqlValue, tablesIn, writtenLength } from './sql';
import { shownColumns, withCalculations, type ViewCalculation, type ViewNumberFormat } from './view-extras';

/** The query route refuses longer SQL (`ANALYTICS_QUERY_MAX_SQL_CHARS` in sprigr-team). */
export const ROUTE_MAX_SQL_CHARS = 24_000;
/** The query route's limit on the values sent beside the statement, summed (`ANALYTICS_QUERY_MAX_PARAMS_CHARS`). */
export const ROUTE_MAX_PARAMS_CHARS = 24_000;
/** The query route's row cap (`ANALYTICS_QUERY_MAX_ROWS` in sprigr-team). */
export const ROUTE_MAX_ROWS = 2_000;
export const DEFAULT_PAGE_ROWS = 200;
/** How many columns a matrix keeps when the view does not say. */
export const DEFAULT_ACROSS_MEMBERS = 12;
const MAX_KEYWORD_CHARS = 200;
const MAX_FILTER_DEPTH = 3;
/** How many dimensions a nested view can put above its row dimension. */
const MAX_LEVELS = 5;

export const VIEW_MODES = ['total', 'period', 'variance', 'period_variance', 'transaction', 'stream', 'matrix', 'custom'] as const;
export type ViewMode = (typeof VIEW_MODES)[number];
export const MEASURE_CMPS = ['=', '<>', '<', '<=', '>', '>='] as const;
/** The four columns a measure has in variance mode. */
export const VARIANCE_PARTS = ['current', 'previous', 'variance', 'variance_pct'] as const;
export type VariancePart = (typeof VARIANCE_PARTS)[number];
/**
 * The same dates a year earlier, the period just before, a period of its own, the period moved by `days`
 * and lasting `length_days` (the period's own length when left out), so it moves with the period, or the
 * same dates `years_back` calendar years earlier.
 */
export type ViewCompare =
  | 'previous_year' | 'previous_period' | { period: PeriodSpec } | { shift: { days: number; length_days?: number } } | { years_back: number };

/** How many years back a comparison may reach. */
const MAX_YEARS_BACK = 100;

/** How far, in days, a shifted comparison may move or last: a hundred years. */
const MAX_SHIFT_DAYS = 36600;

const PART_PREFIX: Record<VariancePart, string> = { current: 'm__', previous: 'prev__', variance: 'var__', variance_pct: 'varp__' };

export interface ViewPathStep { dimension: string; selected: string[] }
/**
 * Keeps the fact rows whose code, or `property`, passes. `in` and `not_in` match whole values.
 * `contains` and `not_contains` look for text anywhere in the value, whatever its case, and a rule
 * with several values passes when any one of them is found. A row with no value passes the two "not" rules.
 */
export interface ViewDimensionRule { dimension: string; property?: string; cmp: 'in' | 'not_in' | 'contains' | 'not_contains'; values: string[] }
/**
 * Keeps the rows whose measure passes. It compares the value over the whole
 * period; in variance mode `of` picks which of the four columns.
 */
export interface ViewMeasureRule { measure: string; cmp: string; value: number; of?: VariancePart }
/**
 * Keeps the fact rows whose member of `dimension` passes a test of its own: `measure`, worked out for
 * that member over `period` (the view's period when absent), compared with `value`. Such as the products
 * that sold more than 100 last year, whatever the view then groups by. The test reads every row of the
 * view's stream in those dates, whatever else the view filters on. It sits where a dimension rule can.
 * With `against` in place of `value`, the member's `measure` is compared with its figure of another measure,
 * each read on its own stream over the same dates. A blank sum or count reads as 0; any other blank passes nothing.
 * With `where`, the figure is read only from the rows of the measure's stream that pass it, such as one branch;
 * a member with no such rows has a blank figure, read as above. `where` goes with `value`, not with `against`.
 */
export interface ViewMemberRule { dimension: string; measure: string; cmp: string; value?: number; against?: string; period?: PeriodSpec; where?: ViewDimensionRule }
/**
 * Keeps the fact rows whose member of `dimension` passes a test on `expression`, an arithmetic formula
 * (`+ - * /`, numbers, parentheses) over the names in `points`. Each point is read for that member on its
 * own measure's stream, over its own period (the view's when absent), through its own `where`. A member
 * with no figure for some point, or a divide by zero, has no value and fails.
 */
export interface ViewMemberExpressionRule { dimension: string; cmp: string; value: number; expression: string; points: Record<string, ViewDataPoint> }
export interface ViewFilterGroup {
  op: 'and' | 'or';
  rules: Array<ViewDimensionRule | ViewMeasureRule | ViewMemberRule | ViewMemberExpressionRule | ViewFilterGroup>;
  /**
   * With op "and": the rules apply in the order they are listed. A rule on a member's own figure then works that
   * figure out over the rows the rules above it leave, not over every row. Without it each rule is worked out alone.
   */
  in_order?: boolean;
}
export interface ViewSort { by: string; dir: 'asc' | 'desc' }
/**
 * Matrix mode: the dimension whose members become columns. `limit` is how many to keep.
 * `order` picks them: `value` keeps those with the largest total of the first measure, `code` the first by code.
 */
export interface ViewAcross { dimension: string; limit?: number; order?: 'value' | 'code' }
/** Custom mode: one measure over its own dates and, when given, its own rule on one dimension. */
export interface ViewDataPoint {
  measure: string;
  /** The dates the point covers. The view's period when absent. */
  period?: PeriodSpec;
  /** Keeps only the fact rows that pass, such as the rows of one branch. */
  where?: ViewDimensionRule;
}
/**
 * Custom mode: one column of the view. It holds `point`, alone or with `against`, or it holds
 * `expression` with `points`.
 */
export interface ViewCustomColumn {
  /** Names the column in the result, as `c__<key>`. */
  key: string;
  label?: string;
  point?: ViewDataPoint;
  /**
   * A second point. The column then shows `point` less this one, or with `show: 'percent'`
   * that difference as a fraction of this one.
   */
  against?: ViewDataPoint;
  show?: 'difference' | 'percent';
  /** A formula over the names in `points`, such as `a / b * 100`. */
  expression?: string;
  points?: Record<string, ViewDataPoint>;
  /** An expression column's format. `number` when absent. */
  format?: string;
  /** Worked out, and usable in the sort, but left out of the result. */
  hidden?: boolean;
}
export interface ViewOptions {
  /**
   * Which members to list. `with`, the default: those with rows on the view's streams. `snapshot`: also those with
   * a figure that is not zero, on the latest day of the view's own dates, on a stream that has a snapshot measure,
   * such as a product with stock that sold nothing. `all`: also every other member of the dimension's own table.
   * `without`: only the members with no rows on the view's stream.
   */
  activity?: 'with' | 'snapshot' | 'without' | 'all';
  total_row?: boolean;
  /** One row for the members a drill step on the group-by dimension leaves out. `__total` is 2 on it. */
  others_row?: boolean;
  /** One row holding the mean of each measure column over the member rows. `__total` is 3 on it. */
  average_row?: boolean;
  /** One row holding the sum of each measure column over the member rows, a ratio included. `__total` is 4 on it. */
  sum_row?: boolean;
  period_to_date?: boolean;
  /** Newest period first. Changes column order only. */
  reverse_periods?: boolean;
  /** Period and period variance modes: the mean of a measure's period columns, one more column (four in a variance). Blank periods are skipped. */
  average_column?: boolean;
  /** Leaves out the rows whose every shown figure over the whole period is zero or blank. The total still counts them. */
  hide_zero_rows?: boolean;
  /**
   * A view of several streams: a stream other than the view's own that has no such dimension as the rows, a level,
   * the columns, a filter or the drill path reads that dimension as blank instead of refusing the view. Its figures
   * are then blank on every row it cannot place, and the total still holds them. `missing_dimensions` in the result
   * names what was missing. The view's own stream still needs every one.
   */
  blank_missing_dimensions?: boolean;
}

/** What a saved view stores. */
export interface ViewState {
  mode: string;
  /** The stream the view reads. Stream mode also reads every other stream its measures belong to. */
  stream: string;
  /** The measures shown. Custom mode reads `custom_columns` and ignores this. */
  measures: string[];
  /** Custom mode only: the columns, in display order. */
  custom_columns?: ViewCustomColumn[];
  period: PeriodSpec;
  /** Variance mode only: what the period is compared with. `previous_year` when absent. */
  compare?: ViewCompare;
  /** Drill path: each step keeps only the selected codes of one dimension. */
  path?: ViewPathStep[];
  group_by: string;
  /**
   * Nested rows: the dimensions above `group_by`, the outermost first. Each member of a level gets a row
   * of its own holding the subtotal of the rows beneath it, and a row comes right after the row it sits under.
   */
  levels?: string[];
  /** Matrix mode only: the second dimension. */
  across?: ViewAcross;
  /** Properties of the group-by dimension to show: `name` or a property key. The code is always returned. */
  properties?: string[];
  /** Transaction mode only: which of the stream's extra columns to list. All of them when absent. */
  columns?: string[];
  filters?: ViewFilterGroup;
  /** Keeps the members of the group-by dimension whose code or name holds this text. */
  keyword?: string;
  /**
   * `code`, `property.<key>`, `total.<measure>` or `period.<n>.<measure>` (n counts from the oldest period).
   * Variance mode adds `previous.<measure>`, `variance.<measure>` and `variance_pct.<measure>`.
   * Period and period variance modes with `average_column` add `average.<measure>`.
   * Transaction mode takes `date`, `dimension.<key>`, `column.<key>` or `total.<measure>`.
   * Custom mode takes `code`, `property.<key>` or `column.<key>`, a hidden column included.
   */
  sort?: ViewSort;
  limit?: number;
  offset?: number;
  options?: ViewOptions;
  /** Calculated measures of this view alone. Each is listed in `measures`, or read by a custom column, like a measure of the model. */
  calculations?: ViewCalculation[];
  /** Measure columns of the result, by name such as `prev__sales`, left out of `columns`. The statement still works them out, so a sort reads them. */
  hidden_columns?: string[];
  /** The number format of a measure column of the result, by name. */
  formats?: Record<string, ViewNumberFormat>;
}

export interface CompileContext {
  /** Today in the tenant's time zone, `YYYY-MM-DD`. */
  today: string;
  /**
   * Refuse SQL longer than this, and values longer than this in all. The route's limit by default;
   * pass `Infinity` for the browser engine. The statement is counted with a `?` per value.
   */
  maxSqlChars?: number;
  /** The caller writes the values into the statement (`inlineParams`), so its length counts them. */
  inlineValues?: boolean;
  /** The most rows a result may hold, total row included. */
  maxRows?: number;
  /**
   * Period mode: `wide` is one column per period, `long` one row per member and period.
   * When absent, the view goes long only if its wide statement is over `maxSqlChars`.
   */
  periodShape?: 'wide' | 'long';
}

export interface CompiledColumn {
  /** The column's name in the result. */
  name: string;
  kind: 'code' | 'property' | 'measure' | 'date' | 'dimension' | 'column' | 'across' | 'level' | 'meta';
  label: string;
  /** For a property column: its key. */
  property?: string;
  /** For a measure column: the measure key and its format. */
  measure?: string;
  format?: string;
  /** For a measure column the view formats (`formats`): digits after the point. */
  decimals?: number;
  /** For a measure column the view formats (`formats`): whether thousands are separated. */
  thousands?: boolean;
  /** For a measure column: the period it covers, or null for the whole window. */
  period?: PeriodBucket | null;
  /** For a measure column in period or period variance mode: true on the mean of the measure's period columns. */
  average?: boolean;
  /** For a measure column in variance mode: which of the four it is. */
  part?: VariancePart;
  /** For a dimension column in a transaction list, or the column dimension of a matrix: the dimension key. */
  dimension?: string;
  /** For an extra column in a transaction list: its key on the stream. */
  column?: string;
  /** For a column of a custom view: its key. */
  custom?: string;
  /** For a column of one period in period variance mode: the period's number, from the oldest. */
  bucket?: number;
  /** For a level column of a nested view: which level it is, 1 the outermost. `dimension` names it, and `property` is `name` on its name column. */
  level?: number;
}

export interface CompiledView {
  ok: true;
  /** The statement, with a `?` wherever it reads a value a person typed. */
  sql: string;
  /** The typed values (selections, the keyword pattern), one for each `?`, in the order the statement reads them. */
  params: string[];
  columns: CompiledColumn[];
  window: PeriodWindow;
  /** Variance mode: the window the period is compared with. */
  comparison?: PeriodWindow;
  /** Custom mode: each window its columns read, once each. `window` then runs from the earliest to the latest. */
  windows?: PeriodWindow[];
  buckets: PeriodBucket[];
  /** Inclusive `YYYY-MM` range the statement reads, for the query route's `months` argument. */
  months: { from: string; to: string };
  /** The dates each member rule in the view's filters reads, one per point of an expression rule. `months` covers them. */
  ruleWindows?: PeriodWindow[];
  /**
   * Every table the statement reads, fact or rollup tables and dimension tables, in the order it
   * first reads them. A caller that holds its own copy of the data loads these.
   */
  tables: string[];
  /** Stream mode: the streams the statement reads, the view's own first. */
  streams?: string[];
  /** Matrix mode: the column dimension and how many of its members the result keeps. */
  across?: { dimension: string; limit: number };
  /**
   * `long` when the result has one row per cell and the grid must pivot it: matrix mode, and a period view
   * too long for one column per period. In that period view `across` is the period's number, from the oldest.
   */
  shape?: 'long';
  /** With `shape`, in a period view: true when column 1 is the newest period (`options.reverse_periods`). */
  reversed?: true;
  /** With `shape`: the rows a page holds, fitted to the row cap. It can be fewer than the view asked for. */
  limit?: number;
  /** From `compileRollupView`: the rollup each stream is read from, in the order the statement reads them. */
  rollups?: CompiledRollup[];
  /** The streams the statement reads through their own `where`, so the figures leave rows of those tables out. */
  streams_filtered?: string[];
  /** With `options.blank_missing_dimensions`: each stream that has no such dimension as one the view uses, and that dimension. */
  missing_dimensions?: Array<{ stream: string; dimension: string }>;
}

export interface CompiledRollup { stream: string; rollup: string; table: string }

/** What each mode's compiler returns, typed values still held in the statement; `compileView` lifts them out and adds the table list. */
type Compiled = Omit<CompiledView, 'tables' | 'params'>;

const FACT = 'f';

function fail(reason: ReportingReason, detail: string): never {
  throw new ReportingError(reason, detail);
}

function isGroup(rule: unknown): rule is ViewFilterGroup {
  return typeof rule === 'object' && rule !== null && 'rules' in rule;
}

function stringList(values: unknown, what: string): string[] {
  if (!Array.isArray(values) || values.length === 0) fail('empty_selection', `${what} has nothing selected`);
  return (values as unknown[]).map((v) => {
    if (typeof v !== 'string' && typeof v !== 'number') fail('empty_selection', `${what} holds a value that is not text`);
    return String(v);
  });
}

/** A view comes from a caller, so a wrong shape is a refusal naming the field, never a TypeError (#341). */
function checkViewShape(view: unknown): void {
  if (typeof view !== 'object' || view === null || Array.isArray(view)) fail('bad_view', 'the view must be an object');
  const period = (view as { period?: unknown }).period;
  if (typeof period !== 'object' || period === null || Array.isArray(period)) fail('bad_view', 'the view needs a period, given as an object');
  for (const field of ['path', 'properties'] as const) {
    const value = (view as Record<string, unknown>)[field];
    if (value !== undefined && value !== null && !Array.isArray(value)) fail('bad_view', `${field} must be a list`);
  }
  const checkRules = (group: unknown, at: string): void => {
    if (!isGroup(group) || !Array.isArray(group.rules)) return;
    (group.rules as unknown[]).forEach((rule, i) => {
      if (typeof rule !== 'object' || rule === null) fail('bad_view', `${at}.rules[${i}] must be a rule or a group of rules`);
      checkRules(rule, `${at}.rules[${i}]`);
    });
  };
  checkRules((view as { filters?: unknown }).filters, 'filters');
}

export function compileView(model: ReportingModel, view: ViewState, ctx: CompileContext): CompiledView | Refusal {
  try {
    checkViewShape(view);
    const full = withStreamDimensions(withCalculations(model, view), view);
    const missing: MissingDimensions = new Map();
    const inner: InnerContext = { ...ctx, [MISSING]: missing };
    const compiled = compileMode(full, view, inner);
    const out = { ...compiled, columns: shownColumns(view, compiled.columns) };
    const { sql, params } = bindValues(out.sql);
    // Only a name the model gives a table counts.
    const known = new Set([...model.streams.flatMap((s) => (s.history ? [s.table, s.history.table] : [s.table])), ...model.dimensions.flatMap((d) => (d.table ? [d.table] : []))]);
    // A member rule reads dates of its own, which the months read must cover.
    const ruleWindows = memberWindows(model, view, ctx);
    const months = ruleWindows.map((w) => monthsRange(w)).reduce(
      (all, m) => ({ from: m.from < all.from ? m.from : all.from, to: m.to > all.to ? m.to : all.to }),
      out.months,
    );
    // The streams whose own filter left rows out of these figures, in the order the statement first reads them.
    const filtered = model.streams
      .filter((s) => s.where !== undefined && sql.includes(`AS ${filteredAlias(s)}`))
      .sort((a, b) => sql.indexOf(`AS ${filteredAlias(a)}`) - sql.indexOf(`AS ${filteredAlias(b)}`))
      .map((s) => s.key);
    return {
      ...out, sql, params, months, ...(ruleWindows.length > 0 ? { ruleWindows } : {}),
      tables: tablesIn(sql).filter((table) => known.has(table)),
      ...(filtered.length > 0 ? { streams_filtered: filtered } : {}),
      ...(missing.size > 0 ? { missing_dimensions: [...missing.values()] } : {}),
    };
  } catch (err) {
    return refusalOf(err);
  }
}

function compileMode(model: ReportingModel, view: ViewState, ctx: CompileContext): Compiled {
  if (!(VIEW_MODES as readonly string[]).includes(view.mode)) fail('mode_unsupported', `mode "${String(view.mode)}" is not compiled yet`);
  if (view.mode === 'transaction') return compileTransactions(model, view, ctx);
  if (view.mode === 'stream') return compileStreams(model, view, ctx);
  if (view.mode === 'matrix') {
    try {
      return compileMatrix(model, view, ctx);
    } catch (err) {
      // A measure of another stream: each stream fills the grid from its own stage.
      if (!(err instanceof ReportingError) || err.reason !== 'measure_not_on_stream') throw err;
      return compileMatrix(model, view, ctx, false, true);
    }
  }
  if (view.mode === 'custom') return compileCustom(model, view, ctx);
  // Members of the snapshot streams are listed by grouping those streams beside the view's own.
  if (view.options?.activity === 'snapshot') return compileStreams(model, view, ctx);
  // A total or period variance view never takes the long shape, so it falls back whatever the shape.
  const direct = view.mode === 'total' || view.mode === 'period_variance';
  try {
    return direct ? compileGrouped(model, view, ctx) : compileOneStream(model, view, ctx);
  } catch (err) {
    // A measure of another stream: the streams are grouped apart and set side by side, as in stream mode.
    if (!(err instanceof ReportingError) || err.reason !== 'measure_not_on_stream') throw err;
    if (direct || view.mode !== 'period' || ctx.periodShape === 'wide') {
      if (!direct && ctx.periodShape === 'long') throw err;
      return compileStreams(model, view, ctx);
    }
    // A period view: one column per period while that fits, else one row per member and period, as with one stream.
    if (ctx.periodShape === 'long') return compileMatrix(model, view, ctx, true, true);
    try {
      return compileStreams(model, view, ctx);
    } catch (tooLong) {
      if (!(tooLong instanceof ReportingError) || tooLong.reason !== 'sql_too_long') throw tooLong;
      try {
        return compileMatrix(model, view, ctx, true, true);
      } catch (longErr) {
        // The long shape cannot take this view either, so the first refusal is the one to report.
        if (longErr instanceof ReportingError) throw tooLong;
        throw longErr;
      }
    }
  }
}

/** A period or variance view whose measures all belong to its own stream. */
function compileOneStream(model: ReportingModel, view: ViewState, ctx: CompileContext): Compiled {
  if (view.mode !== 'period' || ctx.periodShape === 'wide') return compileGrouped(model, view, ctx);
  if (ctx.periodShape === 'long') return compileMatrix(model, view, ctx, true);
  // One column per period while that fits; one row per member and period when the statement would be too long.
  try {
    return compileGrouped(model, view, ctx);
  } catch (tooLong) {
    if (!(tooLong instanceof ReportingError) || tooLong.reason !== 'sql_too_long') throw tooLong;
    try {
      return compileMatrix(model, view, ctx, true);
    } catch (err) {
      // The long shape cannot take this view either, so the first refusal is the one to report.
      if (err instanceof ReportingError) throw tooLong;
      throw err;
    }
  }
}

/**
 * The same view answered from rollup tables, which is what a browser holds, or `no_rollup` when a
 * stream the view reads has no rollup with every dimension and measure the view needs.
 *
 * A rollup holds whole months, so each window and period of the view must start and end on the first
 * of a month. A transaction list and a snapshot measure are never answered from a rollup. Of the
 * rollups that can answer, the one with the fewest dimensions is read, then the first listed.
 * The statement still joins the dimension tables, so the caller needs those beside the rollup.
 */
export function compileRollupView(model: ReportingModel, view: ViewState, ctx: CompileContext): CompiledView | Refusal {
  // A view that does not compile at all refuses with its own reason, not for want of a rollup.
  const plain = compileView(model, view, ctx);
  if (!plain.ok) return plain;
  const none = (detail: string): Refusal => ({ ok: false, reason: 'no_rollup', detail });
  if (view.mode === 'transaction') return none('a transaction list reads the rows themselves');
  // A month can net to zero where its rows do not, so a rollup cannot say which members were active.
  if (view.options?.activity === 'snapshot') return none('the activity option "snapshot" reads the rows themselves');
  const windows: PeriodWindow[] = [plain.window, ...(plain.comparison ? [plain.comparison] : []), ...plain.buckets, ...(plain.windows ?? []), ...(plain.ruleWindows ?? [])];
  if (!windows.every((w) => w.from.endsWith('-01') && w.to.endsWith('-01'))) {
    return none('a rollup holds whole months, and this period does not start and end on the first of a month');
  }
  let rolled = model;
  const rollups: CompiledRollup[] = [];
  // A member rule on another stream's measure reads that stream too, so it needs a rollup of its own.
  const keys = [...new Set([...(plain.streams ?? [view.stream]), ...memberRuleStreams(model, view)])];
  for (const key of keys) {
    // A rollup holds no month-end history, so a stream that has one is always read from its rows.
    if (model.streams.find((s) => s.key === key)?.history) return none(`"${key}" has month-end history, which no rollup holds`);
    const listed = model.streams.find((s) => s.key === key)?.rollups ?? [];
    const smallestFirst = [...listed].sort((a, b) => Object.keys(a.dimension_keys).length - Object.keys(b.dimension_keys).length);
    // Each stream is grouped on its own, so a rollup that answers with the other streams left as they are answers with them rolled too.
    // A dimension only the rollup lacks would read as blank where the rows hold it, so such a rollup is passed over.
    const pick = smallestFirst.find((rollup) => {
      const tried = compileView(onRollup(model, key, rollup), view, ctx);
      return tried.ok && (tried.missing_dimensions?.length ?? 0) === (plain.missing_dimensions?.length ?? 0);
    });
    if (!pick) return none(`no rollup of "${key}" holds every dimension and measure this view reads`);
    rolled = onRollup(rolled, key, pick);
    rollups.push({ stream: key, rollup: pick.key, table: pick.table });
  }
  const out = compileView(rolled, view, ctx);
  return out.ok ? { ...out, rollups } : out;
}

/**
 * The model with one stream read from a rollup of it: the rollup's table and month column, the
 * dimensions it keeps, and the measures it carries. A measure it does not carry is left out, so a
 * view that reads one refuses.
 */
function onRollup(model: ReportingModel, streamKey: string, rollup: ModelRollup): ReportingModel {
  const carried = new Map(Object.entries(rollup.measure_columns));
  return {
    ...model,
    streams: model.streams.map((s) => (s.key !== streamKey ? s
      : { ...s, table: rollup.table, date: rollup.date, dimension_keys: rollup.dimension_keys, columns: [], rollups: [] })),
    measures: model.measures.flatMap((m): ModelMeasure[] => {
      if (isFormulaMeasure(m) || m.stream !== streamKey) return [m];
      const column = carried.get(m.key);
      return column === undefined ? [] : [{ ...m, column, rolled: true }];
    }),
  };
}

type LeafRule = ViewDimensionRule | ViewMeasureRule | ViewMemberRule | ViewMemberExpressionRule;

/** True for a rule that tests a member by figures of its own: it names a dimension and a measure or an expression. */
function isMemberRule(rule: LeafRule): rule is ViewMemberRule | ViewMemberExpressionRule {
  return typeof rule === 'object' && rule !== null && 'dimension' in rule && ('measure' in rule || 'expression' in rule);
}

function isExpressionRule(rule: ViewMemberRule | ViewMemberExpressionRule): rule is ViewMemberExpressionRule {
  return 'expression' in rule;
}

/** The points of an expression rule, in the order they are written. */
function pointsOf(rule: ViewMemberExpressionRule): Array<[string, ViewDataPoint]> {
  const points = typeof rule.points === 'object' && rule.points !== null && !Array.isArray(rule.points) ? Object.entries(rule.points) : [];
  return points.filter((entry): entry is [string, ViewDataPoint] => typeof entry[1] === 'object' && entry[1] !== null);
}

/** The dates a member rule reads: its own period, or the view's. */
function memberWindow(model: ReportingModel, view: ViewState, ctx: CompileContext, rule: { period?: PeriodSpec }): PeriodWindow {
  return resolvePeriod(rule.period ?? view.period, model.periods, ctx.today, { periodToDate: view.options?.period_to_date === true }).window;
}

/** The dates of every member rule in the view's filters, in the order the rules and their points are written. */
function memberWindows(model: ReportingModel, view: ViewState, ctx: CompileContext): PeriodWindow[] {
  const found: PeriodWindow[] = [];
  const walk = (rule: LeafRule | ViewFilterGroup): void => {
    if (isGroup(rule)) (Array.isArray(rule.rules) ? rule.rules : []).forEach(walk);
    else if (isMemberRule(rule)) {
      if (isExpressionRule(rule)) pointsOf(rule).forEach(([, point]) => found.push(memberWindow(model, view, ctx, point)));
      else found.push(memberWindow(model, view, ctx, rule));
    }
  };
  if (view.filters) walk(view.filters);
  return found;
}

/** The streams a measure reads: its own, or those of every measure a formula names. Empty for a formula of constants. */
function measureStreams(measureByKey: Map<string, ModelMeasure>, key: string, depth = 0): Set<string> {
  const measure = measureByKey.get(key);
  if (!measure) return new Set();
  if (!isFormulaMeasure(measure)) return new Set([measure.stream]);
  const found = new Set<string>();
  if (depth <= 20) formulaRefs(parseFormula(measure.formula)).forEach((ref) => measureStreams(measureByKey, ref, depth + 1).forEach((s) => found.add(s)));
  return found;
}

/** The one stream a member rule's measure is read on, or `fallback` when it reads none. */
function memberRuleStream(model: ReportingModel, key: string, fallback: string): string {
  const streams = [...measureStreams(new Map(model.measures.map((m) => [m.key, m])), key)];
  if (streams.length > 1) fail('measure_not_on_stream', `"${key}" reads streams ${streams.map((s) => `"${s}"`).join(' and ')}; a member rule tests its members on one`);
  return streams[0] ?? fallback;
}

/** True when a figure of 0 passes the comparison. */
function zeroPasses(cmp: string, value: number): boolean {
  switch (cmp) {
    case '=': return value === 0;
    case '<>': return value !== 0;
    case '<': return 0 < value;
    case '<=': return 0 <= value;
    case '>': return 0 > value;
    case '>=': return 0 >= value;
    default: return false;
  }
}

/** The streams the view's member rules read, in the order the rules are written. */
function memberRuleStreams(model: ReportingModel, view: ViewState): string[] {
  const found: string[] = [];
  const walk = (rule: LeafRule | ViewFilterGroup): void => {
    if (isGroup(rule)) (Array.isArray(rule.rules) ? rule.rules : []).forEach(walk);
    else if (isMemberRule(rule)) {
      const sides = isExpressionRule(rule) ? pointsOf(rule).map(([, point]) => point.measure)
        : typeof rule.against === 'string' ? [rule.measure, rule.against] : [rule.measure];
      for (const side of sides) {
        const key = memberRuleStream(model, side, view.stream);
        if (!found.includes(key)) found.push(key);
      }
    }
  };
  if (view.filters) walk(view.filters);
  return found;
}

type FilterRules = ViewFilterGroup['rules'];

const inList = (values: string[]): string => `(${values.map(sqlValue).join(', ')})`;

/**
 * From this many texts a `contains` rule matches against a list of patterns instead of one ILIKE each,
 * so a long search adds a `?` per text to the statement, not a whole match (#384).
 */
const TERM_LIST_FROM = 8;

/** The pattern lists of a statement read by several stream stages, each written once as a stage of its own. */
interface TermLists { stages: string[]; ref(patterns: string[]): string }

const patternRows = (patterns: string[]): string => (
  `(SELECT CAST("p" AS VARCHAR) AS "p" FROM (VALUES ${patterns.map((p) => `(${sqlValue(p)})`).join(', ')}) AS "__tv"("p"))`
);

function termLists(): TermLists {
  const byKey = new Map<string, string>();
  const stages: string[] = [];
  return {
    stages,
    ref(patterns) {
      const key = JSON.stringify(patterns);
      const known = byKey.get(key);
      if (known !== undefined) return known;
      // A stage, so unquoted, as every stage is: a quoted name after FROM is a table.
      const name = `tl${stages.length + 1}`;
      byKey.set(key, name);
      stages.push(`${name} AS ${patternRows(patterns)}`);
      return name;
    },
  };
}

/** The statement with its pattern lists as its first stages. */
function withTermLists(sql: string, terms: TermLists): string {
  if (terms.stages.length === 0) return sql;
  if (!sql.startsWith('WITH ')) throw new Error('a statement with pattern lists must open with WITH');
  return `WITH ${terms.stages.join(',\n')},\n${sql.slice('WITH '.length)}`;
}

/** One dimension rule as a condition on a row, `resolve` giving the expression for a dimension's code or property. */
function dimensionRuleSql(rule: ViewDimensionRule, resolve: (dimKey: string, property: string) => string, terms?: TermLists): string {
  const whole = rule.cmp === 'in' || rule.cmp === 'not_in';
  if (!whole && rule.cmp !== 'contains' && rule.cmp !== 'not_contains') fail('empty_filter', `"${String(rule.cmp)}" is not a filter comparison`);
  const expr = resolve(rule.dimension, rule.property ?? 'code');
  const what = `the filter on "${String(rule.dimension)}"`;
  const values = stringList(rule.values, what);
  if (whole) {
    // The empty code stands for every row with no code, whether the data holds an empty text there or nothing.
    const none = (rule.property ?? 'code') === 'code' && values.includes('');
    if (rule.cmp === 'in') return none ? `(${expr} IS NULL OR CAST(${expr} AS VARCHAR) IN ${inList(values)})` : `CAST(${expr} AS VARCHAR) IN ${inList(values)}`;
    return none ? `(${expr} IS NOT NULL AND CAST(${expr} AS VARCHAR) NOT IN ${inList(values)})` : `(${expr} IS NULL OR CAST(${expr} AS VARCHAR) NOT IN ${inList(values)})`;
  }
  // Text found anywhere in the value. Finding any one of the texts is enough.
  const patterns = values.map((text) => {
    if (text === '') fail('empty_selection', `${what} holds an empty text to look for`);
    if (text.length > MAX_KEYWORD_CHARS) fail('keyword_too_long', `${what} holds a text longer than ${MAX_KEYWORD_CHARS} characters`);
    return likePattern(text);
  });
  // A long list: one match against the rows of a list, which matches what the OR of each pattern would.
  const any = patterns.length >= TERM_LIST_FROM
    ? `EXISTS (SELECT 1 FROM ${terms ? terms.ref(patterns) : patternRows(patterns)} AS "__tm" WHERE CAST(${expr} AS VARCHAR) ILIKE "__tm"."p" ESCAPE '\\')`
    : `(${patterns.map((p) => `CAST(${expr} AS VARCHAR) ILIKE ${sqlValue(p)} ESCAPE '\\'`).join(' OR ')})`;
  return rule.cmp === 'contains' ? any : `(${expr} IS NULL OR NOT ${any})`;
}

/** A stream filter as a condition, each rule written by `leaf`. Groups are bracketed, a lone rule is not. */
function streamFilterSql(filter: StreamFilter, leaf: (rule: StreamFilterRule) => string, depth = 0): string {
  if (depth > MAX_FILTER_DEPTH) fail('filter_too_deep', `a stream filter nests deeper than ${MAX_FILTER_DEPTH} levels`);
  if (!('rules' in filter)) return leaf(filter);
  if (filter.rules.length === 0) fail('empty_filter', 'a stream filter group has no rules');
  return `(${filter.rules.map((rule) => streamFilterSql(rule, leaf, depth + 1)).join(filter.op === 'and' ? ' AND ' : ' OR ')})`;
}

/** The streams of a model, each holding the model's dimensions so its filter can be written wherever it is read. */
const DIMENSIONS = Symbol('model dimensions');
/** The dimensions a statement counts that a stream has no column of its own for, each read off the tables they hang from. */
const COUNTED = Symbol('counted dimensions');
type ReadableStream = ModelStream & { [DIMENSIONS]?: Map<string, ModelDimension>; [COUNTED]?: string[] };

/** The column a counted dimension's code is given on the stream's rows. */
const countedColumn = (dimension: string): string => `__n_${dimension}`;

/** What `blank_missing_dimensions` found missing, by stream and dimension, filled as each stream is read. */
const MISSING = Symbol('missing dimensions');
type MissingDimensions = Map<string, { stream: string; dimension: string }>;
type InnerContext = CompileContext & { [MISSING]?: MissingDimensions };

/** The measures a view may read: each whose key is written anywhere in it, and every measure a formula of those names. */
function measuresIn(model: ReportingModel, view: ViewState): Set<string> {
  const written = new Set(JSON.stringify(view).match(/[a-z][a-z0-9_]*/g) ?? []);
  const byKey = new Map(model.measures.map((m) => [m.key, m]));
  const found = new Set<string>();
  const add = (key: string): void => {
    const measure = byKey.get(key);
    if (!measure || found.has(key)) return;
    found.add(key);
    if (isFormulaMeasure(measure)) formulaRefs(parseFormula(measure.formula)).forEach(add);
  };
  written.forEach(add);
  return found;
}

/**
 * The model ready to compile one view: its streams hold the dimensions, and a count of a dimension reads a column,
 * the stream's own where it has one. Otherwise the stream's rows gain it, but only when the view reads the count.
 */
function withStreamDimensions(model: ReportingModel, view: ViewState): ReportingModel {
  const dimByKey = new Map(model.dimensions.map((d) => [d.key, d]));
  const streamByKey = new Map(model.streams.map((s) => [s.key, s]));
  const counts = model.measures.some((m) => !isFormulaMeasure(m) && m.dimension !== undefined);
  const read = counts ? measuresIn(model, view) : new Set<string>();
  const added = new Map<string, Set<string>>();
  const measures = !counts ? model.measures : model.measures.map((m): ModelMeasure => {
    if (isFormulaMeasure(m) || m.dimension === undefined || m.column !== undefined) return m;
    const own = streamByKey.get(m.stream)?.dimension_keys[m.dimension];
    if (own === undefined && read.has(m.key)) added.set(m.stream, (added.get(m.stream) ?? new Set()).add(m.dimension));
    return { ...m, column: own ?? countedColumn(m.dimension) };
  });
  return {
    ...model,
    measures,
    streams: model.streams.map((s): ReadableStream => ({ ...s, [DIMENSIONS]: dimByKey, ...(added.has(s.key) ? { [COUNTED]: [...added.get(s.key)!] } : {}) })),
  };
}

/** The alias a filtered stream's rows carry, which also marks in a statement that the filter was applied. */
function filteredAlias(stream: ModelStream): string {
  return q(`w__${stream.key}`);
}

/**
 * The stream's table, and its history's month-end rows below it for the months that end before the table's
 * first day, each dated to its month's last day so a window picks it as it would a daily snapshot. While the
 * table is still empty every history month is read.
 */
function rowsOf(stream: ReadableStream): string {
  const h = stream.history;
  if (!h) return q(stream.table);
  const row = q('__h');
  const monthEnd = `last_day(${row}.${q(h.date)})`;
  const picks = [
    `CAST(${monthEnd} AS TIMESTAMP) AS ${q(stream.date)}`,
    ...Object.entries(h.dimension_keys).map(([dim, col]) => `${row}.${q(col)} AS ${q(stream.dimension_keys[dim]!)}`),
    ...Object.entries(h.columns).map(([to, col]) => `${row}.${q(col)} AS ${q(to)}`),
  ];
  return `(SELECT * FROM ${q(stream.table)} UNION ALL BY NAME SELECT ${picks.join(', ')} FROM ${q(h.table)} AS ${row} `
    + `WHERE ${monthEnd} < COALESCE((SELECT MIN(${q(stream.date)}) FROM ${q(stream.table)}), DATE '9999-12-31'))`;
}

/**
 * A property as an expression over its dimension's table, which `tableOf` joins once the property is known. One that names another dimension reads
 * that member's name, off a join of its own: the view may read the same dimension by another way beside it.
 */
function propertySql(dim: ModelDimension, property: string, tableOf: () => string, joins: Map<string, string>, dimension: (key: string) => ModelDimension, prefix: string): string {
  const own = dim.properties.find((p) => p.key === property);
  const column = property === 'name' ? dim.name : own?.column;
  if (column === undefined) fail('unknown_property', `"${dim.key}" has no property "${String(property)}"`);
  const table = tableOf();
  if (property === 'name' || own?.of === undefined) return `${table}.${q(column)}`;
  const named = dimension(own.of);
  if (!named.table || !named.code || !named.name) fail('dimension_has_no_table', `"${named.key}" has no table with a name to read`);
  // The length keeps two pairs of keys from ever making one alias.
  const a = q(`${prefix}p${dim.key.length}_${dim.key}_${property}`);
  if (!joins.has(a)) joins.set(a, `LEFT JOIN ${q(named.table)} AS ${a} ON ${a}.${q(named.code)} = ${table}.${q(column)}`);
  return `${a}.${q(named.name)}`;
}

/**
 * What a statement reads a stream's rows from: its table, or with a `where` only the rows that pass, as a view's
 * dimension filter keeps them. A dimension it counts through another adds that code to each row. Every read
 * of a stream goes through here, so none can skip the filter. A
 * dimension the filter names that the table does not hold refuses, so a rollup that dropped it is never read.
 */
function sourceOf(stream: ReadableStream): string {
  const counted = stream[COUNTED] ?? [];
  if (!stream.where && counted.length === 0) return stream.history ? `${rowsOf(stream)} AS ${q(`h__${stream.key}`)}` : q(stream.table);
  const dims = stream[DIMENSIONS] ?? fail('unknown_dimension', `stream "${stream.key}" was read without its model`);
  const row = q('__w');
  const joins = new Map<string, string>();
  const dimension = (key: string): ModelDimension => dims.get(key) ?? fail('unknown_dimension', `no dimension "${String(key)}"`);
  const codeOf = (key: string, depth = 0): string => {
    if (depth > 20) fail('unknown_dimension', `the via chain of "${key}" does not end`);
    const direct = stream.dimension_keys[key];
    if (direct !== undefined) return `${row}.${q(direct)}`;
    const dim = dimension(key);
    if (!dim.via) fail('dimension_not_on_stream', `stream "${stream.key}" has no "${key}" for its filter or a count`);
    const parent = dimension(dim.via.dimension);
    return `${joined(parent, codeOf(parent.key, depth + 1))}.${q(dim.via.column)}`;
  };
  const joined = (dim: ModelDimension, code: string): string => {
    if (!dim.table || !dim.code) fail('dimension_has_no_table', `"${dim.key}" has no table to read from`);
    const a = q(`__w_${dim.key}`);
    if (!joins.has(a)) joins.set(a, `LEFT JOIN ${q(dim.table)} AS ${a} ON ${a}.${q(dim.code)} = ${code}`);
    return a;
  };
  const resolve = (dimKey: string, property: string): string => {
    const code = codeOf(dimKey);
    if (property === 'code') return code;
    const dim = dimension(dimKey);
    return propertySql(dim, property, () => joined(dim, code), joins, dimension, '__w');
  };
  const cond = stream.where ? streamFilterSql(stream.where, (rule) => dimensionRuleSql(rule, resolve)) : null;
  const also = counted.map((key) => `, ${codeOf(key)} AS ${q(countedColumn(key))}`).join('');
  const read = [`SELECT ${row}.*${also} FROM ${rowsOf(stream)} AS ${row}`, ...joins.values(), ...(cond === null ? [] : [`WHERE ${cond}`])].join(' ');
  return `(${read}) AS ${cond === null ? q(`c__${stream.key}`) : filteredAlias(stream)}`;
}

/** What every mode needs from a view: its stream, dimensions resolved to SQL, and its filters. */
interface Scope {
  stream: ModelStream;
  measureByKey: Map<string, ModelMeasure>;
  /** Joins the expressions below rely on, in the order they must be written. */
  joins: Map<string, string>;
  dimension: (key: string) => ModelDimension;
  propertyOf: (dimKey: string, property: string) => string;
  /** The code rows are grouped by, where an empty text and nothing are one member. */
  groupCode: (dimKey: string) => string;
  /** True for a dimension this stream has no way to, which it then reads as blank. Never on the view's own stream. */
  lacks: (dimKey: string) => boolean;
  groupDim: ModelDimension;
  codeExpr: string;
  /** Conditions on fact rows: the drill path, dimension filters and the keyword. */
  where: string[];
  /** One dimension rule as a condition on a fact row. It adds the joins it needs. */
  dimensionRule: (rule: ViewDimensionRule) => string;
  /** The condition measure filters put on grouped rows, or null. */
  having: string | null;
  /** Keys of the measures that condition reads. */
  filterMeasures: string[];
  /** Set when the view also lists members with nothing in the period. */
  members: MemberList | null;
  /**
   * The focus: the drill steps on the group-by dimension itself. Only filled when asked for,
   * and then those steps are left out of `where`, so the members they leave out can still be read.
   */
  focus: string[];
}

/** The group-by dimension's own table, aliased "mb": one row per member, whether or not it has fact rows. */
interface MemberList {
  table: string;
  /** The member's code, read from that table. */
  code: string;
  joins: ReadonlyMap<string, string>;
  /** Which members to list: the keyword, and the path steps and filters the member's own table can answer. */
  conds: string[];
  property: (property: string) => string;
}

/** `terms`, when given, holds the view's long pattern lists, shared by the scopes of every stream it reads. */
function scopeOf(model: ReportingModel, view: ViewState, ctx: CompileContext, withMembers = false, splitFocus = false, terms?: TermLists, beside = false): Scope {
  const stream: ModelStream = model.streams.find((s) => s.key === view.stream) ?? fail('unknown_stream', `no stream "${String(view.stream)}"`);
  const dimByKey = new Map(model.dimensions.map((d) => [d.key, d]));
  const measureByKey = new Map(model.measures.map((m) => [m.key, m]));

  // Dimensions: each resolves to an expression for its code, adding the joins it needs.
  const joins = new Map<string, string>();
  const alias = (dim: ModelDimension): string => q(`d_${dim.key}`);
  const dimension = (key: string): ModelDimension => dimByKey.get(key) ?? fail('unknown_dimension', `no dimension "${String(key)}"`);
  const join = (dim: ModelDimension, codeExpr: string, into = joins): string => {
    if (!dim.table || !dim.code) fail('dimension_has_no_table', `"${dim.key}" has no table to read from`);
    const a = alias(dim);
    if (!into.has(a)) into.set(a, `LEFT JOIN ${q(dim.table)} AS ${a} ON ${a}.${q(dim.code)} = ${codeExpr}`);
    return a;
  };
  // A stream beside the view's own may read a dimension it has no way to as blank, when the view asks for that.
  const blanks = beside && view.options?.blank_missing_dimensions === true;
  const lacks = (key: string, depth = 0): boolean => {
    if (!blanks || depth > 20 || stream.dimension_keys[key] !== undefined) return false;
    const via = dimension(key).via;
    return via === undefined || lacks(via.dimension, depth + 1);
  };
  /** A blank of its own for each dimension, so grouping by one is not grouping by another. */
  const blankOf = (key: string): string => {
    (ctx as InnerContext)[MISSING]?.set(`${stream.key}.${key}`, { stream: stream.key, dimension: key });
    return `NULLIF('${dimension(key).key}', '${dimension(key).key}')`;
  };
  const codeOf = (key: string, depth = 0, into = joins, on = stream): string => {
    if (depth > 20) fail('unknown_dimension', `the via chain of "${key}" does not end`);
    const dim = dimension(key);
    if (into === joins && on === stream && lacks(key)) return blankOf(key);
    const direct = on.dimension_keys[key];
    if (direct !== undefined) return `${FACT}.${q(direct)}`;
    if (!dim.via) fail('dimension_not_on_stream', `stream "${on.key}" has no "${key}"`);
    const parent = dimension(dim.via.dimension);
    return `${join(parent, codeOf(parent.key, depth + 1, into, on), into)}.${q(dim.via.column)}`;
  };
  const propertyOf = (dimKey: string, property: string): string => {
    const code = codeOf(dimKey);
    if (property === 'code') return code;
    const dim = dimension(dimKey);
    if (lacks(dimKey)) {
      if (property === 'name' ? dim.name === undefined : !dim.properties.some((p) => p.key === property)) fail('unknown_property', `"${dim.key}" has no property "${String(property)}"`);
      return code;
    }
    return propertySql(dim, property, () => join(dim, code), joins, dimension, 'd');
  };

  /**
   * A dimension's code as rows are grouped by it. One read from another's table is an empty text where that row
   * leaves it out, and nothing where the row itself is missing: both are the one member with no code.
   */
  const groupCode = (key: string): string => {
    const code = codeOf(key);
    return stream.dimension_keys[key] !== undefined || lacks(key) ? code : `CASE WHEN CAST(${code} AS VARCHAR) <> '' THEN ${code} END`;
  };

  const groupDim = dimension(view.group_by);
  const codeExpr = groupCode(groupDim.key);

  // The member list resolves a dimension from the group-by dimension's own table instead of from a fact row.
  const membersOf = () => {
    const table = groupDim.table;
    const codeColumn = groupDim.code;
    if (!table || !codeColumn) fail('dimension_has_no_table', `"${groupDim.key}" has no table to list its members from`);
    const root = q('mb');
    const joinsHere = new Map<string, string>();
    /** True when the member's table can answer for a dimension: it is the group-by dimension or one above it. */
    const reaches = (key: string, depth = 0): boolean => {
      if (key === groupDim.key) return true;
      const via = dimByKey.get(key)?.via;
      return via !== undefined && depth < 20 && reaches(via.dimension, depth + 1);
    };
    const tableOf = (dim: ModelDimension, code: string): string => {
      if (dim.key === groupDim.key) return root;
      if (!dim.table || !dim.code) fail('dimension_has_no_table', `"${dim.key}" has no table to read from`);
      const a = q(`mb_${dim.key}`);
      if (!joinsHere.has(a)) joinsHere.set(a, `LEFT JOIN ${q(dim.table)} AS ${a} ON ${a}.${q(dim.code)} = ${code}`);
      return a;
    };
    const codeHere = (key: string): string => {
      const dim = dimension(key);
      if (dim.key === groupDim.key) return `${root}.${q(codeColumn)}`;
      const via = dim.via ?? fail('dimension_not_on_stream', `"${key}" is not above "${groupDim.key}"`);
      const parent = dimension(via.dimension);
      return `${tableOf(parent, codeHere(parent.key))}.${q(via.column)}`;
    };
    const propertyHere = (dimKey: string, property: string): string => {
      const code = codeHere(dimKey);
      if (property === 'code') return code;
      const dim = dimension(dimKey);
      return propertySql(dim, property, () => tableOf(dim, code), joinsHere, dimension, 'mb');
    };
    const conds: string[] = [];
    return { table, joinsHere, reaches, codeHere, propertyHere, conds };
  };
  const mb = withMembers ? membersOf() : null;

  // The drill path.
  const where: string[] = [];
  const focus: string[] = [];
  (view.path ?? []).forEach((step) => {
    const values = stringList(step?.selected, `the drill step on "${String(step?.dimension)}"`);
    const kept = `CAST(${codeOf(step.dimension)} AS VARCHAR) IN ${inList(values)}`;
    (splitFocus && step.dimension === groupDim.key ? focus : where).push(kept);
    if (mb && mb.reaches(step.dimension)) mb.conds.push(`CAST(${mb.codeHere(step.dimension)} AS VARCHAR) IN ${inList(values)}`);
  });

  // Filters. A dimension rule tests fact rows; a measure rule tests grouped rows.
  const filterMeasures: string[] = [];
  // A member rule: the members that pass are found in a pass of their own over the stream of the rule's
  // measure, and a fact row is kept when its member is one of them. Inside that pass f is its own rows and
  // the joins are its own, so the view's stream and the measure's stream never meet row by row.
  /** The rules above each rule, in a filter that goes in order. */
  const above = new Map<LeafRule, FilterRules>();
  // One side of a member rule: each member's figure of `key` on that measure's own stream over `window`.
  // With `where`, only the rows of that measure's stream that pass it are read.
  // `before`: the rules listed above it in a filter that goes in order, whose rows are the only ones read.
  const memberSide = (rule: { dimension: string }, key: string, window: PeriodWindow, where?: ViewDimensionRule, before: FilterRules = []) => {
    if (typeof key !== 'string' || !measureByKey.has(key)) fail('unknown_measure', `no measure "${String(key)}"`);
    if (where === null) fail('bad_view', 'the where of a member rule must be a rule');
    const on = model.streams.find((s) => s.key === memberRuleStream(model, key, stream.key)) ?? stream;
    const own = new Map<string, string>();
    const member = codeOf(rule.dimension, 0, own, on);
    const uses = new Set<'snapshot'>();
    const reads: MeasureSource = { stream: on, measureByKey, parsed: new Map(), countAll: 'COUNT(*)', days: daysBetween(window.from, window.to), uses };
    const figure = measureOver(reads, key, null);
    const resolveOn = (dimKey: string, property: string): string => {
      const code = codeOf(dimKey, 0, own, on);
      if (property === 'code') return code;
      const dim = dimension(dimKey);
      return propertySql(dim, property, () => join(dim, code, own), own, dimension, 'd');
    };
    const conds = [
      ...(where === undefined ? [] : [dimensionRuleSql(where, resolveOn)]),
      ...(before.length === 0 ? [] : [groupSql({ op: 'and', rules: before }, 0, dimensionLeafWith(resolveOn))]),
    ];
    const kept = conds.length === 0 ? '' : `WHERE ${conds.join(' AND ')} `;
    const from = [`FROM ${factOver(on, window, uses.has('snapshot'))}`, ...own.values()].join(' ');
    const measure = measureByKey.get(key);
    // A sum or count over no rows reads as 0, as Phocas reads it; any other blank stays blank and passes nothing.
    const blankIsZero = measure !== undefined && !isFormulaMeasure(measure) && !measure.snapshot && (measure.agg === 'sum' || measure.agg === 'count');
    return { member, figure, from, kept, blankIsZero, figures: `SELECT CAST(${member} AS VARCHAR) AS "__m", ${figure} AS "__v" ${from} ${kept}GROUP BY ${member}` };
  };
  // An expression rule: each point's figures, matched on the member, and the expression worked out from them.
  // The joins are inner, so a member missing from any point has no value and fails, as does a divide by zero.
  const expressionLeaf = (rule: ViewMemberExpressionRule, outer: string): string => {
    const unsupported = (detail: string): never => fail('measure_filter_unsupported', detail);
    if ('measure' in rule || 'against' in rule) unsupported('an expression rule names its measures in its points');
    if (!(MEASURE_CMPS as readonly string[]).includes(rule.cmp)) unsupported(`"${String(rule.cmp)}" is not a comparison`);
    const value = sqlNumber(rule.value);
    const points = pointsOf(rule);
    if (points.length === 0) unsupported('an expression rule needs at least one point');
    let node: FormulaNode;
    try {
      node = parseFormula(rule.expression);
    } catch (err) {
      return unsupported(`the expression does not parse: ${err instanceof Error ? err.message : String(err)}`);
    }
    const alias = new Map(points.map(([name], i) => [name, `"__p${i + 1}"`]));
    // Arithmetic over the points only: no functions, and no comparison inside the expression.
    const check = (n: FormulaNode): void => {
      if (n.t === 'num') return;
      if (n.t === 'ref') {
        if (!alias.has(n.key)) unsupported(`the expression names "${n.key}", which is not one of its points`);
        return;
      }
      if (n.t === 'neg') return check(n.x);
      if (n.t === 'bin' && ['+', '-', '*', '/'].includes(n.op)) { check(n.l); check(n.r); return; }
      unsupported('an expression rule takes + - * / over its points and numbers only');
    };
    check(node);
    const used = new Set(formulaRefs(node));
    const unused = points.find(([name]) => !used.has(name));
    if (unused) unsupported(`the point "${unused[0]}" is not in the expression`);
    const reads = points.map(([name, point], i) => {
      const side = memberSide(rule, point.measure, memberWindow(model, view, ctx, point), point.where, above.get(rule));
      const read = `(${side.figures}) AS ${alias.get(name)}`;
      return i === 0 ? read : `JOIN ${read} ON ${alias.get(name)}."__m" = "__p1"."__m"`;
    });
    const test = emitFormulaSql(node, { measure: (key) => `${alias.get(key)}."__v"` });
    return `CAST(${outer} AS VARCHAR) IN (SELECT "__p1"."__m" FROM ${reads.join(' ')} WHERE ${test} ${rule.cmp} ${value})`;
  };
  const memberLeaf = (rule: ViewMemberRule, outer: string): string => {
    if (!(MEASURE_CMPS as readonly string[]).includes(rule.cmp)) fail('measure_filter_unsupported', `"${String(rule.cmp)}" is not a comparison`);
    if (rule.against !== undefined && rule.value !== undefined) fail('measure_filter_unsupported', 'a member rule compares with a value or with another measure, not both');
    if (rule.where !== undefined && rule.against !== undefined) fail('measure_filter_unsupported', 'a member rule limited by where compares with a value, not with another measure');
    const window = memberWindow(model, view, ctx, rule);
    const left = memberSide(rule, rule.measure, window, rule.where, above.get(rule));
    // When 0 passes, so does every member with no figure, and the fact rows of the figure cannot name those.
    // The rule then drops the members whose figure fails. Listing the ones that pass from the dimension's table
    // would lose a code that has rows but is missing there. A row with no code passes no member rule.
    const allBut = (failing: string): string => `(${outer} IS NOT NULL AND CAST(${outer} AS VARCHAR) NOT IN (${failing}))`;
    if (rule.against !== undefined) {
      const right = memberSide(rule, rule.against, window, undefined, above.get(rule));
      const a = left.blankIsZero ? 'COALESCE("__a"."__v", 0)' : '"__a"."__v"';
      const b = right.blankIsZero ? 'COALESCE("__b"."__v", 0)' : '"__b"."__v"';
      const test = `${a} ${rule.cmp} ${b}`;
      if (left.blankIsZero && right.blankIsZero && zeroPasses(rule.cmp, 0)) {
        return allBut(`SELECT COALESCE("__a"."__m", "__b"."__m") FROM (${left.figures}) AS "__a" `
          + `FULL OUTER JOIN (${right.figures}) AS "__b" ON "__b"."__m" = "__a"."__m" `
          + `WHERE COALESCE("__a"."__m", "__b"."__m") IS NOT NULL AND NOT (${test})`);
      }
      // A member with rows on either side; a blank that stays blank fails the test.
      return `CAST(${outer} AS VARCHAR) IN (SELECT COALESCE("__a"."__m", "__b"."__m") FROM (${left.figures}) AS "__a" `
        + `FULL OUTER JOIN (${right.figures}) AS "__b" ON "__b"."__m" = "__a"."__m" WHERE ${test})`;
    }
    const value = sqlNumber(rule.value as number);
    if (!(left.blankIsZero && zeroPasses(rule.cmp, rule.value as number))) {
      return `CAST(${outer} AS VARCHAR) IN (SELECT CAST(${left.member} AS VARCHAR) ${left.from} ${left.kept}GROUP BY ${left.member} HAVING ${left.figure} ${rule.cmp} ${value})`;
    }
    return allBut(`SELECT "__r"."__m" FROM (${left.figures}) AS "__r" WHERE "__r"."__m" IS NOT NULL AND NOT (COALESCE("__r"."__v", 0) ${rule.cmp} ${value})`);
  };
  const dimensionLeafWith = (resolve: (dimKey: string, property: string) => string) => (rule: LeafRule): string => {
    if (isMemberRule(rule)) {
      return isExpressionRule(rule) ? expressionLeaf(rule, resolve(rule.dimension, 'code')) : memberLeaf(rule, resolve(rule.dimension, 'code'));
    }
    if ('measure' in rule) fail('measure_filter_unsupported', 'a measure rule cannot sit in a group of dimension rules');
    return dimensionRuleSql(rule, resolve, terms);
  };
  const dimensionLeaf = dimensionLeafWith(propertyOf);
  const measureLeaf = (rule: LeafRule): string => {
    if (!('measure' in rule) || isMemberRule(rule)) fail('measure_filter_unsupported', 'a dimension rule cannot sit in a group of measure rules');
    if (!(MEASURE_CMPS as readonly string[]).includes(rule.cmp)) fail('measure_filter_unsupported', `"${String(rule.cmp)}" is not a comparison`);
    const part: VariancePart = rule.of ?? 'current';
    if (!(VARIANCE_PARTS as readonly string[]).includes(part)) fail('measure_filter_unsupported', `"${String(part)}" is not a variance column`);
    if (part !== 'current' && view.mode !== 'variance' && view.mode !== 'period_variance') fail('measure_filter_unsupported', `"${part}" exists in a variance only`);
    const measure = measureByKey.get(rule.measure) ?? fail('unknown_measure', `no measure "${String(rule.measure)}"`);
    if (!filterMeasures.includes(measure.key)) filterMeasures.push(measure.key);
    return `${q(`${PART_PREFIX[part]}${measure.key}`)} ${rule.cmp} ${sqlNumber(rule.value)}`;
  };
  const kindOf = (rule: LeafRule | ViewFilterGroup, depth: number): 'dimension' | 'measure' => {
    if (!isGroup(rule)) return 'measure' in rule && !isMemberRule(rule) ? 'measure' : 'dimension';
    if (depth > MAX_FILTER_DEPTH) fail('filter_too_deep', `filters nest deeper than ${MAX_FILTER_DEPTH} levels`);
    const kinds = new Set((Array.isArray(rule.rules) ? rule.rules : []).map((r) => kindOf(r, depth + 1)));
    if (kinds.size > 1) fail('measure_filter_unsupported', 'below the top level a filter group holds dimension rules or measure rules, not both');
    return kinds.has('measure') ? 'measure' : 'dimension';
  };
  const groupSql = (group: ViewFilterGroup, depth: number, leaf: (rule: LeafRule) => string): string => {
    if (depth > MAX_FILTER_DEPTH) fail('filter_too_deep', `filters nest deeper than ${MAX_FILTER_DEPTH} levels`);
    if (group.op !== 'and' && group.op !== 'or') fail('empty_filter', 'a filter group needs op "and" or "or"');
    const rules = Array.isArray(group.rules) ? group.rules : [];
    if (rules.length === 0) fail('empty_filter', 'a filter group has no rules');
    const parts = rules.map((rule) => (isGroup(rule) ? groupSql(rule, depth + 1, leaf) : leaf(rule)));
    return `(${parts.join(group.op === 'and' ? ' AND ' : ' OR ')})`;
  };
  const noteAbove = (group: ViewFilterGroup, outer: FilterRules, depth: number): void => {
    if (depth > MAX_FILTER_DEPTH) return;
    const rules = Array.isArray(group.rules) ? group.rules : [];
    const ordered = group.in_order === true && group.op === 'and';
    rules.forEach((rule, i) => {
      // A filter on a measure tests grouped rows, so no fact row is left out by it.
      const before = ordered ? [...outer, ...rules.slice(0, i).filter((r) => kindOf(r, 1) === 'dimension')] : outer;
      if (isGroup(rule)) noteAbove(rule, before, depth + 1);
      else if (before.length > 0) above.set(rule, before);
    });
  };
  let having: string | null = null;
  if (view.filters) {
    noteAbove(view.filters, [], 0);
    const top = view.filters;
    if (top.op !== 'and' && top.op !== 'or') fail('empty_filter', 'a filter group needs op "and" or "or"');
    const rules = Array.isArray(top.rules) ? top.rules : [];
    const onRows = rules.filter((rule) => kindOf(rule, 1) === 'dimension');
    const onGroups = rules.filter((rule) => kindOf(rule, 1) === 'measure');
    if (onRows.length > 0 && onGroups.length > 0 && top.op === 'or') {
      fail('measure_filter_unsupported', 'dimension rules and measure rules combine with "and" only');
    }
    if (onRows.length > 0) where.push(groupSql({ op: top.op, rules: onRows }, 0, dimensionLeaf));
    if (onGroups.length > 0) having = groupSql({ op: top.op, rules: onGroups }, 0, measureLeaf);
    if (mb && onRows.length > 0) {
      const answerable = (rule: LeafRule | ViewFilterGroup): boolean => (
        isGroup(rule) ? rule.rules.every(answerable) : (isMemberRule(rule) || !('measure' in rule)) && mb.reaches(rule.dimension)
      );
      const mine = onRows.filter(answerable);
      // Under "or", one rule the member's table cannot answer leaves the member list open.
      if (mine.length > 0 && (top.op === 'and' || mine.length === onRows.length)) {
        mb.conds.push(groupSql({ op: top.op, rules: mine }, 0, dimensionLeafWith(mb.propertyHere)));
      }
    }
  }

  // The stream's own filter narrows the member list too, as far as the member's table can answer it.
  const streamWhere = stream.where;
  if (mb && streamWhere) {
    const answerable = (f: StreamFilter): boolean => ('rules' in f ? f.rules.every(answerable) : mb.reaches(f.dimension));
    const parts = 'rules' in streamWhere && streamWhere.op === 'and' ? streamWhere.rules.filter(answerable) : answerable(streamWhere) ? [streamWhere] : [];
    parts.forEach((part) => mb.conds.push(streamFilterSql(part, (rule) => dimensionRuleSql(rule, mb.propertyHere))));
  }

  // The keyword.
  const keyword = typeof view.keyword === 'string' ? view.keyword.trim() : '';
  if (keyword.length > MAX_KEYWORD_CHARS) fail('keyword_too_long', `the keyword is longer than ${MAX_KEYWORD_CHARS} characters`);
  if (keyword !== '') {
    const pattern = `${sqlValue(likePattern(keyword))} ESCAPE '\\'`;
    const targets = [`CAST(${codeExpr} AS VARCHAR) ILIKE ${pattern}`];
    if (groupDim.table && groupDim.name) targets.push(`${propertyOf(groupDim.key, 'name')} ILIKE ${pattern}`);
    where.push(`(${targets.join(' OR ')})`);
    if (mb) {
      const mine = [`CAST(${mb.codeHere(groupDim.key)} AS VARCHAR) ILIKE ${pattern}`];
      if (groupDim.name) mine.push(`${mb.propertyHere(groupDim.key, 'name')} ILIKE ${pattern}`);
      mb.conds.push(`(${mine.join(' OR ')})`);
    }
  }

  const members: MemberList | null = mb && {
    table: mb.table,
    code: mb.codeHere(groupDim.key),
    joins: mb.joinsHere,
    conds: mb.conds,
    property: (property) => mb.propertyHere(groupDim.key, property),
  };
  return { stream, measureByKey, joins, dimension, propertyOf, groupCode, lacks, groupDim, codeExpr, where, dimensionRule: dimensionLeaf, having, filterMeasures, members, focus };
}

function shownMeasures(view: ViewState, measureByKey: Map<string, ModelMeasure>): ModelMeasure[] {
  if (!Array.isArray(view.measures) || view.measures.length === 0) fail('no_measures', 'a view needs at least one measure');
  return view.measures.map((key, i) => {
    if (view.measures.indexOf(key) !== i) fail('duplicate_measure', `"${String(key)}" is listed twice`);
    return measureByKey.get(key) ?? fail('unknown_measure', `no measure "${String(key)}"`);
  });
}

function pageOf(view: ViewState, ctx: CompileContext, reserved: number): { limit: number; offset: number } {
  const maxRows = ctx.maxRows ?? ROUTE_MAX_ROWS;
  const limit = view.limit ?? DEFAULT_PAGE_ROWS;
  const offset = view.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit + reserved > maxRows) fail('bad_paging', `limit must be a whole number from 1 to ${maxRows - reserved}`);
  if (!Number.isInteger(offset) || offset < 0) fail('bad_paging', 'offset must be a whole number, 0 or more');
  return { limit, offset };
}

function checkLength(sql: string, ctx: CompileContext): void {
  const maxSqlChars = ctx.maxSqlChars ?? ROUTE_MAX_SQL_CHARS;
  if (ctx.inlineValues) {
    const length = writtenLength(sql);
    if (length > maxSqlChars) {
      fail('sql_too_long', `the statement is ${length} characters with its values written in, the limit is ${maxSqlChars}; use fewer periods, measures or selected values`);
    }
    return;
  }
  // The route limits the statement and the values sent beside it apart, so they are counted apart.
  const bound = bindValues(sql);
  if (bound.sql.length > maxSqlChars) {
    fail('sql_too_long', `the statement is ${bound.sql.length} characters, the limit is ${maxSqlChars}; use fewer periods or measures`);
  }
  const maxParamsChars = ctx.maxSqlChars ?? ROUTE_MAX_PARAMS_CHARS;
  const valueChars = bound.params.reduce((sum, value) => sum + value.length, 0);
  if (valueChars > maxParamsChars) {
    fail('sql_too_long', `the selected values are ${valueChars} characters in all, the limit is ${maxParamsChars}; select fewer values`);
  }
}

/** What a base measure reads off a fact row: its column, or its two columns multiplied. A rollup's column already holds the product. */
function valueOf(measure: ModelBaseMeasure): string {
  if (measure.column === undefined) return '';
  const column = `${FACT}.${q(measure.column)}`;
  return measure.times !== undefined && !measure.rolled ? `(${column} * ${FACT}.${q(measure.times)})` : column;
}

/** A base measure's aggregate over the fact rows. `countAll` counts rows for a count with no column. */
function aggregateOf(measure: ModelBaseMeasure, countAll: string): string {
  const column = valueOf(measure);
  // Read from a rollup, a count's column already holds the count for each row, so those are added up.
  return measure.agg === 'count' ? (measure.rolled ? `SUM(${column})` : column !== '' ? `COUNT(${column})` : countAll)
    : measure.agg === 'count_distinct' ? `COUNT(DISTINCT ${column})`
      : `${measure.agg.toUpperCase()}(${column})`;
}

/** Decimals a figure is ordered to: finer than any format shows, coarser than the noise a sum of doubles gathers. */
const SORT_DECIMALS = 6;

/**
 * How rows are ordered by one result column. A figure that is blank ranks as zero, as Phocas ranks it, and two
 * figures equal but for the noise of their sums rank as equal, so the code orders them. A label sorts blanks last.
 */
function orderBy(name: string, dir: 'ASC' | 'DESC'): string {
  return name === 'code' || name.startsWith('prop__') ? `${q(name)} ${dir} NULLS LAST` : `round(COALESCE(${q(name)}, 0), ${SORT_DECIMALS}) ${dir}`;
}

/** The result column a grouped view's sort key names, or '' when it names none. */
function sortNameOf(by: unknown): string {
  const parts = String(by).split('.');
  const two = parts.length === 2;
  return parts[0] === 'code' && parts.length === 1 ? 'code'
    : parts[0] === 'property' && two ? `prop__${parts[1]}`
      : parts[0] === 'total' && two ? `m__${parts[1]}`
        : parts[0] === 'previous' && two ? `prev__${parts[1]}`
          : parts[0] === 'variance' && two ? `var__${parts[1]}`
            : parts[0] === 'variance_pct' && two ? `varp__${parts[1]}`
              : parts[0] === 'average' && two ? `avg__${parts[1]}`
                : parts[0] === 'period' && parts.length === 3 ? `b${parts[1]}__${parts[2]}`
                  : '';
}

/**
 * The condition a grouped row must pass: the view's filter on measures and, with `hide_zero_rows`,
 * at least one of `figures` that is not zero. A blank counts as zero.
 */
function keepRows(having: string | null, options: ViewOptions, figures: string[]): string | null {
  if (options.hide_zero_rows !== true || figures.length === 0) return having;
  const some = `(${figures.map((name) => `COALESCE(${q(name)}, 0) <> 0`).join(' OR ')})`;
  return having === null ? some : `(${some} AND ${having})`;
}

/**
 * How every grouped statement ends: stage r ranks and counts the rows of `source`, then one page is read.
 * A measure filter drops rows here, after grouping, and never drops the total row.
 * `extra.others`: g also holds an others row (`__total` 2). `extra.average` and `extra.sum`: the measure
 * columns an average row (`__total` 3) and a sum row (`__total` 4) are worked out for, over every row
 * the list holds, on any page.
 */
function rankAndPage(
  source: string, sortName: string, sort: ViewSort, having: string | null, left: string[], offset: number, limit: number,
  extra: { others: boolean; average: string[]; sum: string[]; nest?: { levels: number; byMeasure: boolean } } = { others: false, average: [], sum: [] },
): string[] {
  const summary = extra.others ? '"__total" > 0' : '"__total" = 1';
  const page = `WHERE ${summary} OR ("__rn" > ${offset} AND "__rn" <= ${offset + limit})`;
  const dir = sort.dir === 'asc' ? 'ASC' : 'DESC';
  // Nested rows: a row sorts under the rows above it. Each level is ordered by its own subtotal, or by
  // its code when the sort is not on a measure, and a level's own row comes before the rows beneath it.
  const levels = Array.from({ length: extra.nest?.levels ?? 0 }, (_, i) => i + 1);
  const keyed = levels.length > 0 && extra.nest?.byMeasure === true;
  const order = [
    ...levels.flatMap((n) => [
      ...(keyed ? [orderBy(`__k${n}`, dir)] : []),
      `${q(`lv${n}`)} ${!keyed && sortName === 'code' ? dir : 'ASC'} NULLS LAST`,
      `("__level" > ${n}) ASC`,
    ]),
    orderBy(sortName, dir),
    '"code" ASC',
  ].join(', ');
  // The subtotal of the level a row sits under, read from that level's own row.
  const keys = levels.map((n) => `max(CASE WHEN "__level" = ${n} THEN ${q(sortName)} END) OVER (PARTITION BY ${levels.slice(0, n).map((m) => q(`lv${m}`)).join(', ')}) AS ${q(`__k${n}`)}`);
  const ranked = keyed ? 'k' : source;
  const hide = `SELECT * EXCLUDE (${[...left, ...(keyed ? levels.map((n) => `__k${n}`) : [])].map(q).join(', ')}) FROM`;
  // One stage a summary row: one function over each measure column of the member rows r holds.
  const over = (stage: string, fn: 'avg' | 'sum', mark: number, names: string[]): string[] => (names.length === 0 ? [] : [
    `), ${stage} AS (`,
    `SELECT ${names.map((name) => `${fn}(${q(name)}) AS ${q(name)}`).join(', ')}, ${mark} AS "__total", 0 AS "__rn", CAST(count(*) AS INTEGER) AS "__rows"`,
    'FROM r',
    'WHERE "__total" = 0',
  ]);
  const stages = [...over('a', 'avg', 3, extra.average), ...over('sm', 'sum', 4, extra.sum)];
  return [
    '), r AS (',
    `SELECT ${ranked}.*, row_number() OVER (PARTITION BY "__total" ORDER BY ${order}) AS "__rn",`,
    'CAST(sum(CASE WHEN "__total" = 0 THEN 1 ELSE 0 END) OVER () AS INTEGER) AS "__rows"',
    keyed ? `FROM (SELECT ${source}.*, ${keys.join(', ')} FROM ${source}) AS k` : `FROM ${source}`,
    ...(having !== null ? [`WHERE ${summary} OR ${having}`] : []),
    ...(stages.length === 0 ? [')', `${hide} r`, page] : [
      ...stages,
      ')',
      `${hide} (`,
      'SELECT * FROM r',
      page,
      // A summary row has no code and no property, so the columns are matched by name.
      ...(extra.average.length > 0 ? ['UNION ALL BY NAME', 'SELECT * FROM a'] : []),
      ...(extra.sum.length > 0 ? ['UNION ALL BY NAME', 'SELECT * FROM sm'] : []),
      ') AS p',
    ]),
    'ORDER BY "__total" DESC, "__rn" ASC',
  ];
}

/**
 * One window of dates a measure is computed over: the condition that picks its
 * fact rows, and the one that picks the rows of its latest day (for a snapshot measure).
 */
interface Slice { bucket: PeriodBucket; filter: string; last: string }

/** What a measure of one stream is computed from. */
interface MeasureSource {
  stream: ModelStream;
  measureByKey: Map<string, ModelMeasure>;
  parsed: Map<string, FormulaNode>;
  /** How a count with no column counts the fact rows. */
  countAll: string;
  /** Days in the whole window, for a measure not cut to a slice. */
  days: number;
  /** The number of period columns, in a period view. */
  periodCount?: number;
  /**
   * The long shape only: true on a result row that is one period's cell, false on a total over the whole window.
   * A snapshot measure reads a different latest day on each.
   */
  cellWhen?: string;
  /** The long shape only: SQL for the days a result row covers. */
  daysSql?: string;
  /** Gains 'snapshot' when a snapshot measure is read, so the fact rows get their latest-day flags. */
  uses: Set<'snapshot'>;
}

/** One measure over a slice, or over the whole window: an aggregate for a base measure, the formula over those aggregates otherwise. */
function measureOver(src: MeasureSource, key: string, slice: Slice | null, depth = 0): string {
  if (depth > 20) fail('formula_cycle', `"${key}" refers back to itself`);
  const measure = src.measureByKey.get(key) ?? fail('formula_unknown_measure', `"${key}" is not a measure`);
  if (isFormulaMeasure(measure)) {
    let node = src.parsed.get(key);
    if (!node) { node = parseFormula(measure.formula); src.parsed.set(key, node); }
    return emitFormulaSql(node, {
      measure: (ref) => measureOver(src, ref, slice, depth + 1),
      ...(slice ? { days: slice.bucket.days } : src.daysSql !== undefined ? { daysSql: src.daysSql } : { days: src.days }),
      ...(src.periodCount !== undefined ? { periodCount: src.periodCount } : {}),
    });
  }
  if (measure.stream !== src.stream.key) fail('measure_not_on_stream', `"${key}" belongs to stream "${measure.stream}", not "${src.stream.key}"`);
  const call = aggregateOf(measure, src.countAll);
  // A level, not a flow: only the rows of the window's latest day count.
  if (measure.snapshot) {
    src.uses.add('snapshot');
    if (slice) return `${call} FILTER (WHERE ${slice.last})`;
    const whole = `${call} FILTER (WHERE ${FACT}."__lastw")`;
    return src.cellWhen !== undefined ? `CASE WHEN ${src.cellWhen} THEN ${call} FILTER (WHERE ${FACT}."__last") ELSE ${whole} END` : whole;
  }
  const over = slice ? `${call} FILTER (WHERE ${slice.filter})` : call;
  // A count of no rows is 0, where a sum of no rows is blank; a count read from a rollup stays a count.
  return measure.agg === 'count' && measure.rolled ? `COALESCE(${over}, 0)` : over;
}

/** The aggregates that give the same answer when their own results are added up again. */
const ADDED_UP_TWICE: ReadonlySet<string> = new Set(['sum', 'count', 'min', 'max']);

/**
 * The base measures behind `shown` as sums a first grouping makes, and the measures read back from those sums, or
 * null when one of them cannot be added up twice: an average, a distinct count, a level read on a latest day, or
 * another stream's.
 */
function addedUpFirst(stream: ModelStream, measureByKey: Map<string, ModelMeasure>, shown: ModelMeasure[]): { select: string[]; measureByKey: Map<string, ModelMeasure> } | null {
  const select: string[] = [];
  const again = new Map(measureByKey);
  const seen = new Set<string>();
  const add = (key: string): boolean => {
    if (seen.has(key)) return true;
    seen.add(key);
    const measure = measureByKey.get(key);
    if (!measure) return false;
    if (isFormulaMeasure(measure)) return formulaRefs(parseFormula(measure.formula)).every(add);
    if (measure.stream !== stream.key || measure.snapshot || !ADDED_UP_TWICE.has(measure.agg)) return false;
    const column = `__v${select.length}`;
    select.push(`${aggregateOf(measure, 'COUNT(*)')} AS ${q(column)}`);
    again.set(key, { ...measure, column, rolled: true });
    return true;
  };
  return shown.every((m) => add(m.key)) ? { select, measureByKey: again } : null;
}

/** A stream's fact rows in one window, aliased f. With `latest`, each row is flagged when it is on the window's latest day. */
function factOver(stream: ModelStream, range: PeriodWindow, latest: boolean): string {
  const date = q(stream.date);
  const within = `${date} >= ${sqlDate(range.from)} AND ${date} < ${sqlDate(range.to)}`;
  return latest ? withLatestDay(sourceOf(stream), date, '', within) : `(SELECT * FROM ${sourceOf(stream)} WHERE ${within}) AS ${FACT}`;
}

/**
 * Fact rows flagged when they are on the latest day of all of them. A scalar subquery finds the day: a window
 * function over the same rows holds every row to do it, and ran slower, more so over a longer period.
 */
function withLatestDay(table: string, date: string, columns: string, where: string): string {
  return `(SELECT *${columns}, (${date} = (SELECT MAX(${date}) FROM ${table} WHERE ${where})) AS "__lastw" FROM ${table} WHERE ${where}) AS ${FACT}`;
}

/**
 * Fact rows flagged on the latest day of their period column, and of all of them. A row's period is read off its
 * date alone, so a period's latest day is a day of no other period, and `IN` over those days picks the rows a
 * window function over each period would, which ran slower.
 */
function withLatestDays(table: string, date: string, period: string, columns: string, where: string): string {
  const day = `SELECT MAX(${date}) FROM ${table} WHERE ${where}`;
  return `(SELECT *${columns}, (${date} IN (${day} GROUP BY ${period})) AS "__last", (${date} = (${day})) AS "__lastw" FROM ${table} WHERE ${where}) AS ${FACT}`;
}

/** One window of a view that reads several: its rows, the flag for its latest day, and its period columns if it is cut into them. */
interface LatestWindow {
  where: string;
  flag: string;
  periods?: { by: string; flag: string };
}

/**
 * Fact rows of several windows, each flagged on the latest day of every window it is in. The windows may overlap,
 * so each day is looked for among its own window's rows, and a row on that day is in that window. A window cut
 * into periods flags the latest day of each as well, which is read only beside that window's own period number.
 */
function withLatestDayOfEach(table: string, date: string, columns: string, where: string, windows: LatestWindow[]): string {
  const flags = windows.flatMap((w) => {
    const day = `SELECT MAX(${date}) FROM ${table} WHERE ${w.where}`;
    return [...(w.periods ? [`(${date} IN (${day} GROUP BY ${w.periods.by})) AS ${q(w.periods.flag)}`] : []), `(${date} = (${day})) AS ${q(w.flag)}`];
  });
  return `(SELECT *${columns}, ${flags.join(', ')} FROM ${table} WHERE ${where}) AS ${FACT}`;
}

/** The period moved by `days`, lasting `length_days` or the period's own length. */
function shiftedWindow(window: PeriodWindow, shift: unknown): PeriodWindow {
  const s = typeof shift === 'object' && shift !== null ? (shift as Record<string, unknown>) : {};
  const days = s.days;
  if (typeof days !== 'number' || !Number.isInteger(days) || Math.abs(days) > MAX_SHIFT_DAYS) {
    fail('option_unsupported', `a shifted comparison needs "days", a whole number of days within ${MAX_SHIFT_DAYS} either way`);
  }
  const length = s.length_days ?? daysBetween(window.from, window.to);
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 1 || length > MAX_SHIFT_DAYS) {
    fail('option_unsupported', `"length_days" is a whole number of days from 1 to ${MAX_SHIFT_DAYS}`);
  }
  const from = addDays(window.from, days);
  return { from, to: addDays(from, length) };
}

/** A variance's two windows, each as one period: the view's own, and the one it is compared with. */
function comparedWith(model: ReportingModel, view: ViewState, ctx: CompileContext, window: PeriodWindow): { comparison: PeriodWindow; current: PeriodBucket; previous: PeriodBucket } {
  const compare = view.compare ?? 'previous_year';
  let comparison: PeriodWindow;
  let label = compare === 'previous_year' ? 'Previous year' : compare === 'previous_period' ? 'Previous period' : 'Comparison';
  if (typeof compare === 'object' && compare !== null && 'shift' in compare) {
    if ('period' in compare || 'years_back' in compare) fail('option_unsupported', 'a comparison takes one of a period, a shift or years_back');
    comparison = shiftedWindow(window, compare.shift);
  } else if (typeof compare === 'object' && compare !== null && 'years_back' in compare) {
    if ('period' in compare) fail('option_unsupported', 'a comparison takes a period or years_back, not both');
    const years = compare.years_back;
    if (!Number.isInteger(years) || years < 1 || years > MAX_YEARS_BACK) {
      fail('option_unsupported', `"years_back" is a whole number of years from 1 to ${MAX_YEARS_BACK}`);
    }
    comparison = comparisonWindow(window, compare);
    label = years === 1 ? 'Previous year' : `${years} years earlier`;
  } else if (typeof compare === 'object' && compare !== null) {
    // A window of its own. It may overlap the period, or come after it.
    if (typeof compare.period !== 'object' || compare.period === null) fail('option_unsupported', 'a comparison given as an object needs a period');
    comparison = resolvePeriod(compare.period, model.periods, ctx.today, { periodToDate: view.options?.period_to_date === true }).window;
  } else {
    if (compare !== 'previous_year' && compare !== 'previous_period') fail('option_unsupported', `"${String(compare)}" is not a comparison`);
    comparison = comparisonWindow(window, compare);
  }
  const whole = (key: string, name: string, w: PeriodWindow): PeriodBucket => ({ key, label: name, from: w.from, to: w.to, days: daysBetween(w.from, w.to) });
  return {
    comparison,
    current: whole('current', 'Current', window),
    previous: whole('previous', label, comparison),
  };
}

/**
 * One set of dates a view of several streams reads its measures over: the prefix of its sum columns in
 * each stream's stage, the days it covers, and the conditions that pick its rows and its latest day.
 * `filter` is null when the stage holds no other rows.
 */
interface StreamPart {
  prefix: string;
  days: number;
  filter: string | null;
  last: string;
  /** The long shape only: SQL for the days a folded row covers, a period on a cell and the window on a total. */
  daysSql?: string;
  /** The long shape only: a cell reads a snapshot on its period's latest day, a total on the window's. */
  cellWhen?: string;
}

/**
 * A stream's fact rows for a view of several streams, aliased f: one window, a window cut into period
 * columns, a variance's two windows, or both cut into period columns. Each stream reads the dates off its own date column.
 */
function factAcross(stream: ModelStream, range: PeriodWindow, buckets: PeriodBucket[], comparison: PeriodWindow | null, latest: boolean, earlier: PeriodBucket[] = []): string {
  if (buckets.length === 0 && !comparison) return factOver(stream, range, latest);
  const table = sourceOf(stream);
  const date = q(stream.date);
  const inWindow = (w: PeriodWindow): string => `${date} >= ${sqlDate(w.from)} AND ${date} < ${sqlDate(w.to)}`;
  if (!comparison) {
    const numbered = perBucket(date, buckets, (_, i) => i + 1);
    const columns = `, ${numbered} AS "__b"`;
    return latest ? withLatestDays(table, date, numbered, columns, inWindow(range)) : `(SELECT *${columns} FROM ${table} WHERE ${inWindow(range)}) AS ${FACT}`;
  }
  // A period variance: a row gets a period number in each window it falls in, as in a view of one stream.
  const byPeriod = earlier.length > 0;
  const numbered = (w: PeriodWindow, parts: PeriodBucket[]): string => `CASE WHEN ${inWindow(w)} THEN ${perBucket(date, parts, (_, i) => i + 1)} END`;
  const periods = byPeriod ? `, ${numbered(range, buckets)} AS "__b", ${numbered(comparison, earlier)} AS "__pb"` : '';
  // Two flags, not one number: the two windows may overlap.
  const columns = `${periods}, (${inWindow(range)}) AS "__cur", (${inWindow(comparison)}) AS "__prev"`;
  const where = `(${inWindow(range)}) OR (${inWindow(comparison)})`;
  const periodOf = (parts: PeriodBucket[]): string => perBucket(date, parts, (_, i) => i + 1);
  return latest
    ? withLatestDayOfEach(table, date, columns, where, [
      { where: inWindow(range), flag: '__lastc', ...(byPeriod ? { periods: { by: periodOf(buckets), flag: '__last' } } : {}) },
      { where: inWindow(comparison), flag: '__lastp', ...(byPeriod ? { periods: { by: periodOf(earlier), flag: '__plast' } } : {}) },
    ])
    : `(SELECT *${columns} FROM ${table} WHERE ${where}) AS ${FACT}`;
}

/** A CASE over a fact row's date that gives the rows of each period column their own value. */
function perBucket(date: string, buckets: PeriodBucket[], value: (bucket: PeriodBucket, index: number) => number): string {
  return `CASE ${buckets.map((b, i) => `WHEN ${date} < ${sqlDate(b.to)} THEN ${value(b, i)}`).join(' ')} END`;
}

/** The properties a view shows beside the code, each once. */
function shownProperties(view: ViewState): string[] {
  return (view.properties ?? []).filter((property, i, all) => property !== 'code' && all.indexOf(property) === i);
}

function propertyLabel(dim: ModelDimension, property: string): string {
  return property === 'name' ? 'Name' : dim.properties.find((p) => p.key === property)?.label ?? property;
}

/** Nested rows: what the grouped stage adds for the dimensions a view puts above its row dimension. */
interface Nest {
  /** How many levels sit above the rows. */
  count: number;
  /** The level columns, for the select list. */
  select: string[];
  columns: CompiledColumn[];
  /** `__level`, written after `__total`. */
  level: string;
  /** 1 on the total row only, since the outermost level is grouped away nowhere else. */
  total: string;
  /** One grouping set a level, then the rows themselves, then the total when the view shows it. */
  groupBy: (totalRow: boolean) => string;
}

/**
 * The levels of a nested view, or null when it has none. Every level is grouped in the same pass as
 * the rows, so a level's row is the subtotal of the rows beneath it, with formulas worked out from
 * its own sums. `__level` is 1 on the outermost level's rows, one more on each level below, and 0 on the total row.
 */
function nestOf(view: ViewState, scope: Pick<Scope, 'dimension' | 'propertyOf' | 'groupCode' | 'codeExpr' | 'lacks'>): Nest | null {
  if (view.levels === undefined) return null;
  const keys: unknown = view.levels;
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_LEVELS) fail('bad_levels', `levels lists from 1 to ${MAX_LEVELS} dimensions`);
  const codes: string[] = [];
  const select: string[] = [];
  const columns: CompiledColumn[] = [];
  (keys as unknown[]).forEach((key, i) => {
    if (typeof key !== 'string') fail('bad_levels', 'a level is named by its dimension key');
    const dim = scope.dimension(key);
    const code = scope.groupCode(dim.key);
    if (code === scope.codeExpr || codes.includes(code)) fail('bad_levels', `"${key}" is the row dimension, or is listed twice`);
    codes.push(code);
    const level = i + 1;
    // A level the stream lacks is left out of what it selects, so the fold leaves it blank.
    const missing = scope.lacks(dim.key);
    if (!missing) select.push(`${code} AS ${q(`lv${level}`)}`);
    columns.push({ name: `lv${level}`, kind: 'level', label: dim.label, dimension: dim.key, level });
    if (dim.table && dim.code && dim.name) {
      // Blank on the rows of a level above this one, where this dimension is grouped away.
      if (!missing) select.push(`CASE WHEN GROUPING(${code}) = 0 THEN any_value(${scope.propertyOf(dim.key, 'name')}) END AS ${q(`lvn${level}`)}`);
      columns.push({ name: `lvn${level}`, kind: 'level', label: `${dim.label} Name`, dimension: dim.key, level, property: 'name' });
    }
  });
  const all = [...codes, scope.codeExpr];
  const level = `CAST(${all.length} - (${all.map((code) => `GROUPING(${code})`).join(' + ')}) AS INTEGER) AS "__level"`;
  return {
    count: codes.length,
    select,
    columns,
    level,
    total: `GROUPING(${codes[0] ?? scope.codeExpr})`,
    groupBy: (totalRow) => `GROUP BY GROUPING SETS (${[...all.map((_, i) => `(${all.slice(0, i + 1).join(', ')})`), ...(totalRow ? ['()'] : [])].join(', ')})`,
  };
}

/**
 * The average column of one measure, worked out in stage v from the row's own period columns, so it holds
 * on the total row too. In a period variance it is the four a period has: the mean of the periods, the mean of
 * the compared ones, and the difference between those two means.
 */
function averageColumns(measure: ModelMeasure, count: number, compared: boolean): Array<{ name: string; expr: string; column: Omit<CompiledColumn, 'name' | 'kind'> }> {
  const { key, label, format } = measure;
  const mean = (prefix: string): string => `list_avg([${Array.from({ length: count }, (_, i) => q(`${prefix}${i + 1}__${key}`)).join(', ')}])`;
  const about = { measure: key, format, period: null, average: true as const };
  const now = mean('b');
  if (!compared) return [{ name: `avg__${key}`, expr: now, column: { ...about, label: `${label} Average` } }];
  const before = mean('pb');
  return [
    { name: `avg__${key}`, expr: now, column: { ...about, label: `${label} Average`, part: 'current' } },
    { name: `pavg__${key}`, expr: before, column: { ...about, label: `${label} Compared average`, part: 'previous' } },
    { name: `vavg__${key}`, expr: `COALESCE(${now}, 0) - COALESCE(${before}, 0)`, column: { ...about, label: `${label} Average Variance`, part: 'variance' } },
    { name: `vpavg__${key}`, expr: `(COALESCE(${now}, 0) - ${before}) / NULLIF(abs(${before}), 0)`, column: { ...about, format: 'percent', label: `${label} Average Variance %`, part: 'variance_pct' } },
  ];
}

/** Total, period and variance modes: one row per member of the group-by dimension. `addFirst` false reads the fact rows directly. */
function compileGrouped(model: ReportingModel, view: ViewState, ctx: CompileContext, addFirst = true): Compiled {
  const options: ViewOptions = view.options ?? {};
  const activity = options.activity ?? 'with';
  if (activity !== 'with' && activity !== 'without' && activity !== 'all') fail('option_unsupported', `"${String(activity)}" is not an activity option`);
  if (options.others_row && activity !== 'with') fail('option_unsupported', 'an others row with the activity option is not compiled yet');
  // Members with no activity have no figures, so a list of them has no total row.
  const totalRow = options.total_row === true && activity !== 'without';
  const averageRow = options.average_row === true;
  const sumRow = options.sum_row === true;
  // A member with no activity has blank figures, which this option would hide again.
  if (options.hide_zero_rows && activity !== 'with') fail('option_unsupported', 'hiding zero rows with the activity option is not compiled yet');

  const scope = scopeOf(model, view, ctx, activity !== 'with', options.others_row === true);
  const { stream, measureByKey, joins, groupDim, where, members } = scope;
  const nest = nestOf(view, scope);
  if (nest) {
    // Each of these drops or adds rows one at a time, which would leave rows with nothing above them.
    if (activity !== 'with' || options.others_row || averageRow || sumRow || options.hide_zero_rows) {
      fail('option_unsupported', 'the activity option, an others, average or sum row and hiding zero rows are not compiled with nested rows yet');
    }
    if (scope.having !== null) fail('measure_filter_unsupported', 'a filter on a measure with nested rows is not compiled yet');
  }
  // The others row is the members the focus leaves out, so it exists only when the view focuses on some.
  // A member with no code is never one the focus picked.
  const focused = scope.focus.length > 0 ? `COALESCE(${scope.focus.join(' AND ')}, FALSE)` : null;
  const othersRow = focused !== null;
  const shown = shownMeasures(view, measureByKey);
  // A measure a filter reads but the view does not show is computed, then left out of the result.
  const unseen = scope.filterMeasures
    .filter((key) => !view.measures.includes(key))
    .map((key) => measureByKey.get(key) ?? fail('unknown_measure', `no measure "${key}"`));

  // Periods, and the fact subquery that reads them.
  const period = resolvePeriod(view.period, model.periods, ctx.today, { periodToDate: options.period_to_date === true });
  const periodVariance = view.mode === 'period_variance';
  const buckets = view.mode === 'period' || periodVariance ? period.buckets : [];
  // Period columns: the rows are added up by code and period first, so each period's filter tests those sums, not every row.
  const pre = addFirst && buckets.length > 0 && !members && !nest && focused === null ? addedUpFirst(stream, measureByKey, [...shown, ...unseen]) : null;
  // With the member list joined in, a row's code comes from whichever side has it.
  const codeExpr = members ? `COALESCE(${members.code}, ${FACT}."__code")` : pre ? `${FACT}."__code"` : scope.codeExpr;
  const averageColumn = options.average_column === true && buckets.length > 0;
  const windowDays = period.buckets.reduce((sum, b) => sum + b.days, 0);
  const date = q(stream.date);
  const inWindow = (w: PeriodWindow): string => `${date} >= ${sqlDate(w.from)} AND ${date} < ${sqlDate(w.to)}`;
  const slices: Slice[] = buckets.map((bucket, i) => ({
    bucket,
    filter: `${FACT}."__b" = ${i + 1}`,
    last: `${FACT}."__b" = ${i + 1} AND ${FACT}."__last"`,
  }));
  let factColumns = buckets.length === 0 ? ''
    : `, ${perBucket(date, buckets, (_, i) => i + 1)} AS "__b"`;
  let factWhere = inWindow(period.window);
  // Variance mode: the value over the whole period is the current window's, beside the earlier window's.
  let current: Slice | null = null;
  let previous: Slice | null = null;
  let comparison: PeriodWindow | null = null;
  /** Period variance mode: the comparison window's periods, one for each period column. */
  let earlierSlices: Slice[] = [];
  let earlierBuckets: PeriodBucket[] = [];
  if (view.mode === 'variance' || periodVariance) {
    const two = comparedWith(model, view, ctx, period.window);
    comparison = two.comparison;
    current = { bucket: two.current, filter: `${FACT}."__cur"`, last: `${FACT}."__lastc"` };
    previous = { bucket: two.previous, filter: `${FACT}."__prev"`, last: `${FACT}."__lastp"` };
    // Two flags, not one number: a period longer than a year overlaps the year before it.
    factColumns = `, (${inWindow(period.window)}) AS "__cur", (${inWindow(comparison)}) AS "__prev"`;
    factWhere = `(${inWindow(period.window)}) OR (${inWindow(comparison)})`;
    if (periodVariance) {
      // Each period sits beside the period at the same place in the comparison window.
      const earlier = splitWindow(comparison, period.grain, model.periods);
      if (earlier.length !== buckets.length) {
        fail('option_unsupported', `the period splits into ${buckets.length} columns and the comparison into ${earlier.length}, so they cannot be set side by side`);
      }
      earlierBuckets = earlier;
      earlierSlices = earlier.map((bucket, i) => ({
        bucket,
        filter: `${FACT}."__pb" = ${i + 1}`,
        last: `${FACT}."__pb" = ${i + 1} AND ${FACT}."__plast"`,
      }));
      // A row gets a period number in each window it falls in, and none in a window it is outside.
      const numbered = (w: PeriodWindow, parts: PeriodBucket[]): string => `CASE WHEN ${inWindow(w)} THEN ${perBucket(date, parts, (_, i) => i + 1)} END`;
      factColumns = `, ${numbered(period.window, buckets)} AS "__b", ${numbered(comparison, earlier)} AS "__pb"${factColumns}`;
    }
  }

  // Measures: an aggregate for a base measure, the formula over those aggregates otherwise.
  const uses = new Set<'snapshot'>();
  const reads: MeasureSource = {
    stream,
    measureByKey: pre?.measureByKey ?? measureByKey,
    parsed: new Map(),
    // A member with no fact rows still has one row in the join, which a bare COUNT(*) would count.
    countAll: members ? `COUNT(${FACT}."__in")` : 'COUNT(*)',
    days: windowDays,
    ...(buckets.length > 0 ? { periodCount: buckets.length } : {}),
    uses,
  };
  const measureSql = (key: string, slice: Slice | null): string => measureOver(reads, key, slice);

  // The select list and the column map, in display order.
  const columns: CompiledColumn[] = [...(nest?.columns ?? []), { name: 'code', kind: 'code', label: groupDim.label }];
  const select: string[] = [...(nest?.select ?? []), `${codeExpr} AS "code"`];
  const grouping = `GROUPING(${codeExpr})`;
  (view.properties ?? []).forEach((property, i) => {
    if (property === 'code') return;
    if ((view.properties ?? []).indexOf(property) !== i) return;
    let expr = `any_value(${members ? members.property(property) : scope.propertyOf(groupDim.key, property)})`;
    if (pre) {
      const held = q(`__k${i}`);
      pre.select.push(`${expr} AS ${held}`);
      expr = `any_value(${FACT}.${held})`;
    }
    const name = `prop__${property}`;
    select.push(`${totalRow || othersRow || nest ? `CASE WHEN ${grouping} = 0 THEN ${expr} END` : expr} AS ${q(name)}`);
    const label = propertyLabel(groupDim, property);
    columns.push({ name, kind: 'property', label, property });
  });
  const display = slices.map((slice, i) => ({ slice, earlier: earlierSlices[i] ?? null, index: i + 1 }));
  if (options.reverse_periods) display.reverse();
  /** Variance columns. They are computed from g's own columns in stage v, so no aggregate is written twice. */
  const derived: string[] = [];
  const left: string[] = ['__rn'];
  const put = (into: string[], name: string, expr: string, seen: boolean, column: Omit<CompiledColumn, 'name' | 'kind'>): void => {
    into.push(`${expr} AS ${q(name)}`);
    if (seen) columns.push({ name, kind: 'measure', ...column });
    else left.push(name);
  };
  const double = (expr: string): string => `CAST(${expr} AS DOUBLE)`;
  const addMeasure = (measure: ModelMeasure, seen: boolean): void => {
    const about = { measure: measure.key, format: measure.format };
    if (seen) {
      display.forEach(({ slice, earlier, index }) => {
        const name = `b${index}__${measure.key}`;
        put(select, name, double(measureSql(measure.key, slice)), true,
          { ...about, label: `${measure.label} ${slice.bucket.label}`, period: slice.bucket, ...(earlier ? { part: 'current' as const, bucket: index } : {}) });
        if (!earlier) return;
        // Period variance: the same four columns a variance has, for this one period.
        const before = `pb${index}__${measure.key}`;
        const group = { ...about, bucket: index };
        put(select, before, double(measureSql(measure.key, earlier)), true,
          { ...group, label: `${measure.label} ${earlier.bucket.label}`, period: earlier.bucket, part: 'previous' });
        put(derived, `bv${index}__${measure.key}`, `COALESCE(${q(name)}, 0) - COALESCE(${q(before)}, 0)`, true,
          { ...group, label: `${measure.label} ${slice.bucket.label} Variance`, period: slice.bucket, part: 'variance' });
        put(derived, `bvp${index}__${measure.key}`, `(COALESCE(${q(name)}, 0) - ${q(before)}) / NULLIF(abs(${q(before)}), 0)`, true,
          { ...group, format: 'percent', label: `${measure.label} ${slice.bucket.label} Variance %`, period: slice.bucket, part: 'variance_pct' });
      });
    }
    const wholeName = `m__${measure.key}`;
    put(select, wholeName, double(measureSql(measure.key, current)), seen, {
      ...about,
      label: buckets.length > 0 ? `${measure.label} Total` : measure.label,
      period: current ? current.bucket : null,
      ...(current ? { part: 'current' as const } : {}),
    });
    if (seen && averageColumn) averageColumns(measure, buckets.length, periodVariance).forEach(({ name, expr, column }) => put(derived, name, expr, true, column));
    if (!current || !previous) return;
    const cur = q(wholeName);
    const prev = q(`prev__${measure.key}`);
    put(select, `prev__${measure.key}`, double(measureSql(measure.key, previous)), seen,
      { ...about, label: `${measure.label} ${previous.bucket.label}`, period: previous.bucket, part: 'previous' });
    // A member with nothing in one window still has a variance: the blank counts as 0.
    put(derived, `var__${measure.key}`, `COALESCE(${cur}, 0) - COALESCE(${prev}, 0)`, seen,
      { ...about, label: `${measure.label} Variance`, period: null, part: 'variance' });
    put(derived, `varp__${measure.key}`, `(COALESCE(${cur}, 0) - ${prev}) / NULLIF(abs(${prev}), 0)`, seen,
      { measure: measure.key, format: 'percent', label: `${measure.label} Variance %`, period: null, part: 'variance_pct' });
  };
  shown.forEach((measure) => addMeasure(measure, true));
  unseen.forEach((measure) => addMeasure(measure, false));
  if (focused !== null) {
    // Grouped by the flag too: the total is then the focused members' and the others row the rest's.
    select.push(`${focused} AS "__f"`, `CASE WHEN ${grouping} = 0 THEN 0 WHEN "__f" THEN 1 ELSE 2 END AS "__total"`);
    left.push('__f');
  } else {
    select.push(`${totalRow ? `CAST(${nest ? nest.total : grouping} AS INTEGER)` : '0'} AS "__total"`);
  }
  columns.push({ name: '__total', kind: 'meta', label: 'Total row' });
  if (nest) {
    select.push(nest.level);
    columns.push({ name: '__level', kind: 'meta', label: 'Level' });
  }
  columns.push({ name: '__rows', kind: 'meta', label: 'Row count' });

  // Sort and paging.
  const sort: ViewSort = view.sort ?? { by: `total.${shown[0]?.key ?? ''}`, dir: 'desc' };
  if (sort.dir !== 'asc' && sort.dir !== 'desc') fail('bad_sort', 'sort.dir must be asc or desc');
  const sortName = sortNameOf(sort.by);
  const sortColumn = columns.find((c) => c.name === sortName && c.kind !== 'meta');
  if (!sortColumn) fail('bad_sort', `"${String(sort.by)}" is not a column of this view`);
  const { limit, offset } = pageOf(view, ctx, (totalRow ? 1 : 0) + (othersRow ? 1 : 0) + (averageRow ? 1 : 0) + (sumRow ? 1 : 0));
  const measured = columns.filter((c) => c.kind === 'measure').map((c) => c.name);
  // What "zero" is judged on: each shown measure over the whole period, and over the earlier one in a variance.
  const figures = shown.flatMap((m) => (previous ? [`m__${m.key}`, `prev__${m.key}`] : [`m__${m.key}`]));

  // The fact subquery. A snapshot measure needs each window's latest day, the same day for every member,
  // so it is found here, before any filter narrows the rows.
  const periodOf = (parts: PeriodBucket[]): string => perBucket(date, parts, (_, i) => i + 1);
  const fact = !uses.has('snapshot') ? `(SELECT *${factColumns} FROM ${sourceOf(stream)} WHERE ${factWhere}) AS ${FACT}`
    // One window and no period columns: the only day needed is the latest of all the rows.
    : buckets.length === 0 && !comparison ? withLatestDay(sourceOf(stream), date, factColumns, factWhere)
    // Period columns over one window: the latest day of each, and of all the rows.
    : !comparison ? withLatestDays(sourceOf(stream), date, periodOf(buckets), factColumns, factWhere)
    // Two windows: the latest day of each, and in a period variance of each period of each.
    : withLatestDayOfEach(sourceOf(stream), date, factColumns, factWhere, [
      { where: inWindow(period.window), flag: '__lastc', ...(periodVariance ? { periods: { by: periodOf(buckets), flag: '__last' } } : {}) },
      { where: inWindow(comparison), flag: '__lastp', ...(periodVariance ? { periods: { by: periodOf(earlierBuckets), flag: '__plast' } } : {}) },
    ]);
  const factRows = [`FROM ${fact}`, ...joins.values(), ...(where.length > 0 ? [`WHERE ${where.join(' AND ')}`] : [])];
  const parts = ['__b', ...(periodVariance ? ['__pb', '__cur', '__prev'] : [])].map((name) => `${FACT}.${q(name)}`);
  // With the member list, the filtered fact rows become a subquery joined to the dimension's own table:
  // "all" keeps both sides, "without" keeps the members no fact row matched.
  const from = pre ? [
    `FROM (SELECT ${[`${scope.codeExpr} AS "__code"`, ...parts, ...pre.select].join(', ')}`,
    ...factRows,
    `GROUP BY ${[scope.codeExpr, ...parts].join(', ')}) AS ${FACT}`,
  ] : !members ? factRows : [
    `FROM ${q(members.table)} AS "mb"`,
    `${activity === 'all' ? 'FULL' : 'LEFT'} JOIN (`,
    `SELECT ${FACT}.*, ${scope.codeExpr} AS "__code", 1 AS "__in"`,
    ...factRows,
    `) AS ${FACT} ON ${FACT}."__code" = ${members.code}`,
    ...members.joins.values(),
    ...(members.conds.length > 0 ? [`WHERE ${FACT}."__in" IS NOT NULL OR (${members.conds.join(' AND ')})`] : []),
  ];

  // The total row stays the total of every member, whatever a measure filter drops.
  const source = derived.length > 0 ? 'v' : 'g';
  const sql = [
    'WITH g AS (',
    `SELECT ${select.join(', ')}`,
    ...from,
    ...(othersRow ? [
      `GROUP BY GROUPING SETS ((${codeExpr}, "__f"), ("__f"))`,
      // Keeps the focused members and the others row, and the focused members' total when it is shown.
      totalRow ? `HAVING ${grouping} = 1 OR "__f"` : `HAVING "__f" = (${grouping} = 0)`,
    ] : [nest ? nest.groupBy(totalRow) : totalRow ? `GROUP BY GROUPING SETS ((${codeExpr}), ())` : `GROUP BY ${codeExpr}`]),
    ...(activity === 'without' ? [`HAVING COUNT(${FACT}."__in") = 0`] : []),
    ...(source === 'v' ? ['), v AS (', `SELECT g.*, ${derived.join(', ')}`, 'FROM g'] : []),
    ...rankAndPage(source, sortName, sort, keepRows(scope.having, options, figures), left, offset, limit, {
      others: othersRow, average: averageRow ? measured : [], sum: sumRow ? measured : [],
      ...(nest ? { nest: { levels: nest.count, byMeasure: sortColumn.kind === 'measure' } } : {}),
    }),
  ].join('\n');
  try {
    checkLength(sql, ctx);
  } catch (tooLong) {
    // Adding up first can be the longer statement of the two, so the direct one is tried before the view is refused.
    if (!pre || !(tooLong instanceof ReportingError) || tooLong.reason !== 'sql_too_long') throw tooLong;
    return compileGrouped(model, view, ctx, false);
  }

  // The months read run from the earlier start to the later end of the two windows.
  const read: PeriodWindow = comparison ? {
    from: comparison.from < period.window.from ? comparison.from : period.window.from,
    to: comparison.to > period.window.to ? comparison.to : period.window.to,
  } : period.window;
  return {
    ok: true,
    sql,
    columns,
    window: period.window,
    ...(comparison ? { comparison } : {}),
    buckets,
    months: monthsRange(read),
  };
}

/**
 * Custom mode: one row per member, and each column its own measure, dates and rule.
 *
 * Every data point the columns read is one filtered aggregate in stage g, written once however many
 * columns read it. Stage v works each column out from those: the point itself, the difference
 * between two points, or an expression over several. The total row is therefore worked out from
 * its own sums, as in every other mode.
 */
function compileCustom(model: ReportingModel, view: ViewState, ctx: CompileContext): Compiled {
  const options: ViewOptions = view.options ?? {};
  if (options.activity !== undefined && options.activity !== 'with') fail('option_unsupported', 'the activity option in custom mode is not compiled yet');
  if (options.others_row) fail('option_unsupported', 'an others row in custom mode is not compiled yet');
  const totalRow = options.total_row === true;
  const averageRow = options.average_row === true;
  const sumRow = options.sum_row === true;

  const terms = termLists();
  const scope = scopeOf(model, view, ctx, false, false, terms);
  if (scope.having !== null) fail('measure_filter_unsupported', 'a filter on a measure in custom mode is not compiled yet');
  const { stream, measureByKey, joins, groupDim, where, codeExpr } = scope;
  const nest = nestOf(view, scope);
  if (nest && (averageRow || sumRow || options.hide_zero_rows)) {
    fail('option_unsupported', 'an average or sum row and hiding zero rows are not compiled with nested rows yet');
  }
  const listed: ViewCustomColumn[] = Array.isArray(view.custom_columns) ? view.custom_columns : [];
  if (listed.length === 0) fail('bad_custom_column', 'a custom view needs at least one column');

  // Windows. Each distinct one becomes a flag on the fact rows, so a point's filter is a flag and its rule.
  const date = q(stream.date);
  const inWindow = (w: PeriodWindow): string => `${date} >= ${sqlDate(w.from)} AND ${date} < ${sqlDate(w.to)}`;
  const resolve = (spec: PeriodSpec): PeriodWindow => resolvePeriod(spec, model.periods, ctx.today, { periodToDate: options.period_to_date === true }).window;
  const own = resolve(view.period);
  const windows: PeriodWindow[] = [];
  const windowOf = (spec: PeriodSpec | undefined): { window: PeriodWindow; number: number } => {
    const window = spec === undefined ? own : resolve(spec);
    const at = windows.findIndex((w) => w.from === window.from && w.to === window.to);
    return { window, number: at >= 0 ? at + 1 : windows.push(window) };
  };

  // Data points. Two columns that read the same measure, dates and rule share one aggregate.
  const uses = new Set<'snapshot'>();
  const reads: MeasureSource = { stream, measureByKey, parsed: new Map(), countAll: 'COUNT(*)', days: daysBetween(own.from, own.to), uses };
  // A point of another stream is read in that stream's own stage, under the same path and filters, over the windows its points use.
  const reading = new Map<string, { scope: Scope; reads: MeasureSource; windows: Set<number> }>([[stream.key, { scope, reads, windows: new Set() }]]);
  const readsOf = (key: string): { scope: Scope; reads: MeasureSource; windows: Set<number> } => {
    let found = reading.get(key);
    if (!found) {
      const other = scopeOf(model, { ...view, stream: key }, ctx, false, false, terms, true);
      found = { scope: other, reads: { ...reads, stream: other.stream, parsed: new Map(), uses: new Set() }, windows: new Set() };
      reading.set(key, found);
    }
    return found;
  };
  // The streams a measure reads: its own, or those of every measure a formula names.
  const streamsOf = (measure: ModelMeasure): Set<string> => {
    const found = measureStreams(measureByKey, measure.key);
    return found.size > 0 ? found : new Set([stream.key]);
  };
  const points: Array<{ stream: string; sql: string }> = [];
  /** A data point as SQL over the point columns: one column, or a formula over one point per stream it reads. */
  const pointOf = (point: ViewDataPoint | undefined, what: string): { ref: string; measure: ModelMeasure; bucket: PeriodBucket } => {
    if (typeof point !== 'object' || point === null) fail('bad_custom_column', `${what} has no data point`);
    const measure = measureByKey.get(point.measure) ?? fail('unknown_measure', `no measure "${String(point.measure)}"`);
    const { window, number } = windowOf(point.period);
    const where = point.where;
    if (where !== undefined && (typeof where !== 'object' || where === null || 'measure' in where)) fail('bad_custom_column', `the rule of ${what} is not a dimension rule`);
    const bucket: PeriodBucket = {
      key: `w${number}`, label: `${window.from} to ${addDays(window.to, -1)}`, from: window.from, to: window.to, days: daysBetween(window.from, window.to),
    };
    const read = (m: ModelMeasure, depth: number): string => {
      const streams = streamsOf(m);
      // A formula over two streams: each measure it names is a point of its own stream, under the same dates and rule.
      if (streams.size > 1 && isFormulaMeasure(m)) {
        if (depth > 20) fail('formula_cycle', `"${m.key}" refers back to itself`);
        return emitFormulaSql(parseFormula(m.formula), {
          measure: (ref) => read(measureByKey.get(ref) ?? fail('formula_unknown_measure', `"${ref}" is not a measure`), depth + 1),
          days: bucket.days,
        });
      }
      const src = readsOf([...streams][0] ?? stream.key);
      src.windows.add(number);
      const rule = where === undefined ? '' : ` AND ${src.scope.dimensionRule(where)}`;
      const slice: Slice = { bucket, filter: `${FACT}.${q(`__w${number}`)}${rule}`, last: `${FACT}.${q(`__l${number}`)}${rule}` };
      const sql = `CAST(${measureOver(src.reads, m.key, slice)} AS DOUBLE)`;
      const key = src.scope.stream.key;
      const at = points.findIndex((p) => p.stream === key && p.sql === sql);
      return q(`p${at >= 0 ? at + 1 : points.push({ stream: key, sql })}`);
    };
    return { ref: read(measure, 0), measure, bucket };
  };

  // The select list and the column map, in display order.
  const columns: CompiledColumn[] = [...(nest?.columns ?? []), { name: 'code', kind: 'code', label: groupDim.label }];
  const select: string[] = [...(nest?.select ?? []), `${codeExpr} AS "code"`];
  const grouping = `GROUPING(${codeExpr})`;
  shownProperties(view).forEach((property) => {
    const expr = `any_value(${scope.propertyOf(groupDim.key, property)})`;
    const name = `prop__${property}`;
    select.push(`${totalRow || nest ? `CASE WHEN ${grouping} = 0 THEN ${expr} END` : expr} AS ${q(name)}`);
    columns.push({ name, kind: 'property', label: propertyLabel(groupDim, property), property });
  });
  const derived: string[] = [];
  const left: string[] = ['__rn'];
  const keys = new Set<string>();
  listed.forEach((column, i) => {
    if (typeof column !== 'object' || column === null || !isIdentifier(column.key)) fail('bad_custom_column', `column ${i + 1} needs a key that is a plain name`);
    const { key } = column;
    if (keys.has(key)) fail('bad_custom_column', `"${key}" is the key of two columns`);
    keys.add(key);
    if ((column.point === undefined) === (column.expression === undefined)) fail('bad_custom_column', `"${key}" holds a point or an expression, one of the two`);
    let expr: string;
    let about: Omit<CompiledColumn, 'name' | 'kind'>;
    if (column.point !== undefined) {
      const cur = pointOf(column.point, `"${key}"`);
      if (column.against === undefined) {
        if (column.show !== undefined) fail('bad_custom_column', `"${key}" has "show" and no second point to compare against`);
        expr = cur.ref;
        about = { label: column.label ?? cur.measure.label, measure: cur.measure.key, format: cur.measure.format, period: cur.bucket };
      } else {
        const prev = pointOf(column.against, `"${key}"`);
        const show = column.show ?? 'difference';
        if (show !== 'difference' && show !== 'percent') fail('bad_custom_column', `"${String(show)}" is not a way to show a comparison`);
        // As in variance mode: a blank counts as 0, and the percentage is blank when there is nothing to compare against.
        expr = show === 'difference'
          ? `COALESCE(${cur.ref}, 0) - COALESCE(${prev.ref}, 0)`
          : `(COALESCE(${cur.ref}, 0) - ${prev.ref}) / NULLIF(abs(${prev.ref}), 0)`;
        about = {
          label: column.label ?? `${cur.measure.label} ${show === 'difference' ? 'Variance' : 'Variance %'}`,
          measure: cur.measure.key,
          format: show === 'percent' ? 'percent' : cur.measure.format,
          period: null,
        };
      }
    } else {
      const format = column.format ?? 'number';
      if (!(MEASURE_FORMATS as readonly string[]).includes(format)) fail('bad_custom_column', `"${String(format)}" is not a format`);
      const named = column.points ?? {};
      expr = emitFormulaSql(parseFormula(String(column.expression)), {
        measure: (ref) => {
          if (!Object.prototype.hasOwnProperty.call(named, ref)) fail('bad_custom_column', `"${key}" reads "${ref}", which is not one of its points`);
          return pointOf(named[ref], `point "${ref}" of "${key}"`).ref;
        },
        days: reads.days,
      });
      about = { label: column.label ?? key, format: format as MeasureFormat, period: null };
    }
    const name = `c__${key}`;
    derived.push(`CAST(${expr} AS DOUBLE) AS ${q(name)}`);
    if (column.hidden === true) left.push(name);
    else columns.push({ name, kind: 'measure', custom: key, ...about });
  });
  const measured = columns.filter((c) => c.kind === 'measure').map((c) => c.name);
  if (measured.length === 0) fail('bad_custom_column', 'every column of the view is hidden');
  if (points.length === 0) fail('bad_custom_column', 'no column of the view reads a data point');
  const multi = reading.size > 1;
  points.forEach(({ sql }, i) => {
    select.push(`${sql} AS ${q(`p${i + 1}`)}`);
    left.push(`p${i + 1}`);
  });
  select.push(`${totalRow ? `CAST(${nest ? nest.total : grouping} AS INTEGER)` : '0'} AS "__total"`);
  columns.push({ name: '__total', kind: 'meta', label: 'Total row' });
  if (nest) {
    select.push(nest.level);
    columns.push({ name: '__level', kind: 'meta', label: 'Level' });
  }
  columns.push({ name: '__rows', kind: 'meta', label: 'Row count' });

  // Sort and paging.
  const sort: ViewSort = view.sort ?? { by: `column.${measured[0]?.slice(3) ?? ''}`, dir: 'desc' };
  if (sort.dir !== 'asc' && sort.dir !== 'desc') fail('bad_sort', 'sort.dir must be asc or desc');
  const by = String(sort.by).split('.');
  const sortName = by[0] === 'column' ? (by.length === 2 && keys.has(by[1] ?? '') ? `c__${by[1]}` : '') : sortNameOf(sort.by);
  if (!sortName.startsWith('c__') && !columns.some((c) => c.name === sortName && (c.kind === 'code' || c.kind === 'property'))) {
    fail('bad_sort', `"${String(sort.by)}" is not a column of this view`);
  }
  const { limit, offset } = pageOf(view, ctx, (totalRow ? 1 : 0) + (averageRow ? 1 : 0) + (sumRow ? 1 : 0));

  // The fact subquery: the rows of any window, each flagged with the windows it falls in. A snapshot
  // measure needs each window's latest day, the same day for every member, found before any filter.
  const flags = `, ${windows.map((w, i) => `(${inWindow(w)}) AS ${q(`__w${i + 1}`)}`).join(', ')}`;
  const anyWindow = windows.map((w) => `(${inWindow(w)})`).join(' OR ');
  const fact = uses.has('snapshot')
    ? withLatestDayOfEach(sourceOf(stream), date, flags, anyWindow, windows.map((w, i) => ({ where: inWindow(w), flag: `__l${i + 1}` })))
    : `(SELECT *${flags} FROM ${sourceOf(stream)} WHERE ${anyWindow}) AS ${FACT}`;

  // Points of several streams: each stream grouped in its own stage, the view's own first, then folded by member.
  const streamKeys = [stream.key, ...model.streams.map((s) => s.key).filter((key) => key !== stream.key && reading.has(key))];
  const stages = !multi ? [] : streamKeys.map((key): StreamStage => {
    const { scope: s, reads: r, windows: used } = readsOf(key);
    const grouped = `GROUPING(${s.codeExpr})`;
    // The levels as this stream reaches them; a level it lacks refuses here, by name.
    const levels = nest ? nestOf(view, s) : null;
    const blank = s.lacks(groupDim.key);
    const parts = [...(levels?.select ?? []), ...(blank ? [] : [`${s.codeExpr} AS "code"`])];
    if (!blank) shownProperties(view).forEach((property) => {
      const expr = `any_value(${s.propertyOf(groupDim.key, property)})`;
      parts.push(`${totalRow || levels ? `CASE WHEN ${grouped} = 0 THEN ${expr} END` : expr} AS ${q(`prop__${property}`)}`);
    });
    points.forEach((p, i) => { if (p.stream === key) parts.push(`${p.sql} AS ${q(`p${i + 1}`)}`); });
    parts.push(`${totalRow ? `CAST(${levels ? levels.total : grouped} AS INTEGER)` : '0'} AS "__total"`);
    if (levels) parts.push(levels.level);
    // A stream reads only the windows its own points use; the view's own stream with none reads the view's period.
    const mine = [...used].sort((a, b) => a - b);
    const sDate = q(s.stream.date);
    const sIn = (w: PeriodWindow): string => `${sDate} >= ${sqlDate(w.from)} AND ${sDate} < ${sqlDate(w.to)}`;
    const sFlags = mine.map((n) => `(${sIn(windows[n - 1] as PeriodWindow)}) AS ${q(`__w${n}`)}`).join(', ');
    const sAny = mine.map((n) => `(${sIn(windows[n - 1] as PeriodWindow)})`).join(' OR ');
    const from = mine.length === 0 ? factOver(s.stream, own, false)
      : r.uses.has('snapshot')
        ? withLatestDayOfEach(sourceOf(s.stream), sDate, `, ${sFlags}`, sAny, mine.map((n) => ({ where: sIn(windows[n - 1] as PeriodWindow), flag: `__l${n}` })))
        : `(SELECT *, ${sFlags} FROM ${sourceOf(s.stream)} WHERE ${sAny}) AS ${FACT}`;
    const groupBy = levels ? levels.groupBy(totalRow) : totalRow ? `GROUP BY GROUPING SETS ((${s.codeExpr}), ())` : `GROUP BY ${s.codeExpr}`;
    return { select: parts, from, joins: [...s.joins.values()], where: s.where, groupBy: placedOnly(groupBy, s, [...(view.levels ?? []), groupDim.key]) };
  });
  const anyOf = (name: string): string => `any_value(${q(name)}) AS ${q(name)}`;
  const fold = [
    ...(nest?.columns ?? []).map((c) => (c.property === 'name' ? anyOf(c.name) : q(c.name))),
    '"code"', ...shownProperties(view).map((property) => anyOf(`prop__${property}`)),
    ...points.map((_, i) => anyOf(`p${i + 1}`)), '"__total"', ...(nest ? ['"__level"'] : []),
  ];
  // Nested: each level's row folds apart from the members beneath it, by its level columns.
  const foldKeys = [...(nest ? Array.from({ length: nest.count }, (_, i) => q(`lv${i + 1}`)) : []), '"code"', '"__total"', ...(nest ? ['"__level"'] : [])];

  const sql = withTermLists([
    ...(multi ? foldStreams(stages, fold, foldKeys) : [
      'WITH g AS (',
      `SELECT ${select.join(', ')}`,
      `FROM ${fact}`,
      ...joins.values(),
      ...(where.length > 0 ? [`WHERE ${where.join(' AND ')}`] : []),
      nest ? nest.groupBy(totalRow) : totalRow ? `GROUP BY GROUPING SETS ((${codeExpr}), ())` : `GROUP BY ${codeExpr}`,
    ]),
    '), v AS (',
    `SELECT g.*, ${derived.join(', ')}`,
    'FROM g',
    ...rankAndPage('v', sortName, sort, keepRows(null, options, measured), left, offset, limit, {
      others: false, average: averageRow ? measured : [], sum: sumRow ? measured : [],
      ...(nest ? { nest: { levels: nest.count, byMeasure: sortName.startsWith('c__') } } : {}),
    }),
  ].join('\n'), terms);
  checkLength(sql, ctx);

  const hull: PeriodWindow = {
    from: windows.reduce((min, w) => (w.from < min ? w.from : min), windows[0]?.from ?? own.from),
    to: windows.reduce((max, w) => (w.to > max ? w.to : max), windows[0]?.to ?? own.to),
  };
  return { ok: true, sql, columns, window: hull, windows, buckets: [], months: monthsRange(hull), ...(multi ? { streams: streamKeys } : {}) };
}

/** Transaction mode: the fact rows themselves, newest first, one page at a time. */
function compileTransactions(model: ReportingModel, view: ViewState, ctx: CompileContext): Compiled {
  const options: ViewOptions = view.options ?? {};
  if (view.levels !== undefined) fail('option_unsupported', 'a transaction list has no nested rows');
  if (options.activity !== undefined && options.activity !== 'with') fail('option_unsupported', 'a transaction list shows rows that exist; activity does not apply');
  if (options.others_row || options.average_row || options.sum_row) fail('option_unsupported', 'a transaction list has no others, average or sum row');
  const totalRow = options.total_row === true;

  const scope = scopeOf(model, view, ctx);
  const { stream, measureByKey } = scope;
  if (scope.having !== null) fail('measure_filter_unsupported', 'a transaction list cannot be filtered on a measure');
  const shown = shownMeasures(view, measureByKey);
  const period = resolvePeriod(view.period, model.periods, ctx.today, { periodToDate: options.period_to_date === true });
  const windowDays = period.buckets.reduce((sum, b) => sum + b.days, 0);

  // On one row an aggregate is the row's own value, and a count is 1.
  const parsed = new Map<string, FormulaNode>();
  const rowSql = (key: string, depth: number): string => {
    if (depth > 20) fail('formula_cycle', `"${key}" refers back to itself`);
    const measure = measureByKey.get(key) ?? fail('formula_unknown_measure', `"${key}" is not a measure`);
    if (isFormulaMeasure(measure)) {
      let node = parsed.get(key);
      if (!node) { node = parseFormula(measure.formula); parsed.set(key, node); }
      return emitFormulaSql(node, { measure: (ref) => rowSql(ref, depth + 1), days: windowDays });
    }
    if (measure.stream !== stream.key) fail('measure_not_on_stream', `"${key}" belongs to stream "${measure.stream}", not "${stream.key}"`);
    if (measure.snapshot) fail('snapshot_measure_unsupported', `"${key}" is a snapshot measure, which is not compiled yet`);
    const column = valueOf(measure);
    if (measure.agg === 'count' || measure.agg === 'count_distinct') return column === '' ? '1' : `(CASE WHEN ${column} IS NULL THEN 0 ELSE 1 END)`;
    return column;
  };

  // The date as text, so both engines hand back the same thing.
  const date = q(stream.date);
  const columns: CompiledColumn[] = [{ name: 'date', kind: 'date', label: 'Date' }];
  const select: string[] = [`CAST(CAST(${FACT}.${date} AS DATE) AS VARCHAR) AS "date"`];
  Object.entries(stream.dimension_keys).forEach(([key, column]) => {
    const name = `dim__${key}`;
    select.push(`${FACT}.${q(column)} AS ${q(name)}`);
    columns.push({ name, kind: 'dimension', label: scope.dimension(key).label, dimension: key });
  });
  const wanted = view.columns ?? stream.columns.map((c) => c.key);
  if (!Array.isArray(wanted)) fail('unknown_column', 'columns must be a list of column keys');
  wanted.forEach((key, i) => {
    if (wanted.indexOf(key) !== i) return;
    const extra = stream.columns.find((c) => c.key === key) ?? fail('unknown_column', `stream "${stream.key}" has no column "${String(key)}"`);
    const name = `col__${extra.key}`;
    select.push(`${FACT}.${q(extra.column)} AS ${q(name)}`);
    columns.push({ name, kind: 'column', label: extra.label, column: extra.key });
  });
  shown.forEach((measure) => {
    const name = `m__${measure.key}`;
    select.push(`CAST(${rowSql(measure.key, 0)} AS DOUBLE) AS ${q(name)}`);
    columns.push({ name, kind: 'measure', label: measure.label, measure: measure.key, format: measure.format, period: null });
  });

  // Sort by one column, then by every other, so the same row lands on the same page each time.
  const sort: ViewSort = view.sort ?? { by: 'date', dir: 'desc' };
  if (sort.dir !== 'asc' && sort.dir !== 'desc') fail('bad_sort', 'sort.dir must be asc or desc');
  const sortParts = String(sort.by).split('.');
  const two = sortParts.length === 2;
  const sortName = sortParts[0] === 'date' && sortParts.length === 1 ? 'date'
    : sortParts[0] === 'dimension' && two ? `dim__${sortParts[1]}`
      : sortParts[0] === 'column' && two ? `col__${sortParts[1]}`
        : sortParts[0] === 'total' && two ? `m__${sortParts[1]}`
          : '';
  if (!columns.some((c) => c.name === sortName)) fail('bad_sort', `"${String(sort.by)}" is not a column of this view`);
  const order = [
    `${q(sortName)} ${sort.dir === 'asc' ? 'ASC' : 'DESC'} NULLS LAST`,
    ...columns.filter((c) => c.name !== sortName).map((c) => `${q(c.name)} ASC`),
  ];
  if (totalRow) columns.push({ name: '__total', kind: 'meta', label: 'Total row' });
  columns.push({ name: '__rows', kind: 'meta', label: 'Row count' });
  const { limit, offset } = pageOf(view, ctx, totalRow ? 1 : 0);

  const kept = [
    `FROM (SELECT * FROM ${sourceOf(stream)} WHERE ${date} >= ${sqlDate(period.window.from)} AND ${date} < ${sqlDate(period.window.to)}) AS ${FACT}`,
    ...scope.joins.values(),
    ...(scope.where.length > 0 ? [`WHERE ${scope.where.join(' AND ')}`] : []),
  ];
  const ranked = [
    '), r AS (',
    `SELECT g.*, row_number() OVER (ORDER BY ${order.join(', ')}) AS "__rn",`,
    'CAST(count(*) OVER () AS INTEGER) AS "__rows"',
    'FROM g',
  ];
  const page = `WHERE "__rn" > ${offset} AND "__rn" <= ${offset + limit}`;
  // The total is each measure over every line kept, as a grouped total row works it out, so a ratio is the ratio of the sums.
  // Stage v holds those lines once, for the list and the total to read.
  const reads: MeasureSource = { stream, measureByKey, parsed, countAll: 'COUNT(*)', days: windowDays, uses: new Set() };
  const sql = (totalRow ? [
    'WITH v AS (',
    `SELECT ${FACT}.*`,
    ...kept,
    '), g AS (',
    `SELECT ${select.join(', ')}, 0 AS "__total"`,
    `FROM v AS ${FACT}`,
    ...ranked,
    '), sm AS (',
    `SELECT ${shown.map((m) => `CAST(${measureOver(reads, m.key, null)} AS DOUBLE) AS ${q(`m__${m.key}`)}`).join(', ')}, 1 AS "__total", 0 AS "__rn", CAST(count(*) AS INTEGER) AS "__rows"`,
    `FROM v AS ${FACT}`,
    ')',
    'SELECT * EXCLUDE ("__rn") FROM (',
    'SELECT * FROM r',
    page,
    // The total has no date, dimension or column, so the columns are matched by name.
    'UNION ALL BY NAME',
    'SELECT * FROM sm',
    ') AS p',
    'ORDER BY "__total" DESC, "__rn" ASC',
  ] : [
    'WITH g AS (',
    `SELECT ${select.join(', ')}`,
    ...kept,
    ...ranked,
    ')',
    'SELECT * EXCLUDE ("__rn") FROM r',
    page,
    'ORDER BY "__rn" ASC',
  ]).join('\n');
  checkLength(sql, ctx);

  return { ok: true, sql, columns, window: period.window, buckets: [], months: monthsRange(period.window) };
}

/** One stream of a view that reads several, grouped on its own: the columns it gives, its fact rows, joins, conditions and grouping. */
interface StreamStage {
  select: string[];
  from: string;
  joins: string[];
  where: string[];
  groupBy: string;
}

/**
 * A stage's grouping, without the rows grouped by a dimension its stream lacks: those would be one row holding
 * everything, on a member that is not there. The rows that group such a dimension away, a total among them, stay.
 */
function placedOnly(groupBy: string, scope: Scope, by: string[]): string {
  const lacked = by.filter((key) => scope.lacks(key));
  return lacked.length === 0 ? groupBy : `${groupBy} HAVING ${lacked.map((key) => `GROUPING(${scope.groupCode(key)}) = 1`).join(' AND ')}`;
}

/** Whether a stream has a snapshot measure: its rows are levels held on a day, such as stock, and not events. */
const holdsLevels = (model: ReportingModel, streamKey: string): boolean =>
  model.measures.some((m) => !isFormulaMeasure(m) && m.snapshot === true && m.stream === streamKey);

/**
 * The condition that a fact row holds a figure: one of the columns its stream's sums read is not zero. A stream
 * can hold rows of nothing but zeros, such as a month-end stock line for a product long gone, and those list no one.
 * A stream with no sums has only its rows to go by, so each of them counts.
 */
function activeRow(model: ReportingModel, streamKey: string): string[] {
  const summed = model.measures.flatMap((m) => (!isFormulaMeasure(m) && m.stream === streamKey && m.agg === 'sum' && m.column !== undefined ? [m.column] : []));
  const tests = [...new Set(summed)].map((column) => `${FACT}.${q(column)} <> 0`);
  return tests.length === 0 ? [] : [`(${tests.join(' OR ')})`];
}

/**
 * Stages s1, s2, ... each grouping one stream, then stage g, which stacks them by column name and folds them
 * to one row per member (and one total row). A member one stream lacks gets blanks in that stream's columns.
 * `keys`: the columns a folded row is one of, such as the code and the total flag.
 */
function foldStreams(stages: StreamStage[], fold: string[], keys: string[]): string[] {
  return [
    ...stages.flatMap((stage, i) => [
      `${i === 0 ? 'WITH' : '),'} s${i + 1} AS (`,
      `SELECT ${stage.select.join(', ')}`,
      `FROM ${stage.from}`,
      ...stage.joins,
      ...(stage.where.length > 0 ? [`WHERE ${stage.where.join(' AND ')}`] : []),
      stage.groupBy,
    ]),
    '), g AS (',
    `SELECT ${fold.join(', ')}`,
    // By name: each stage has its own sum columns, and a member one stream lacks gets blanks there.
    `FROM (${stages.map((_, i) => `SELECT * FROM s${i + 1}`).join(' UNION ALL BY NAME ')}) AS u`,
    `GROUP BY ${keys.join(', ')}`,
  ];
}

/**
 * Each measure as an expression over sums folded from several streams. `needed` collects the sums each stream
 * must supply, by stream, and `exprOf` names them `<prefix>__<measure>`.
 */
function foldedMeasures(measureByKey: Map<string, ModelMeasure>, periodCount: number) {
  const needed = new Map<string, Array<{ measure: ModelBaseMeasure; part: StreamPart }>>();
  const parsed = new Map<string, FormulaNode>();
  const exprOf = (key: string, part: StreamPart, depth: number): string => {
    if (depth > 20) fail('formula_cycle', `"${key}" refers back to itself`);
    const measure = measureByKey.get(key) ?? fail('formula_unknown_measure', `"${key}" is not a measure`);
    if (isFormulaMeasure(measure)) {
      let node = parsed.get(key);
      if (!node) { node = parseFormula(measure.formula); parsed.set(key, node); }
      return emitFormulaSql(node, {
        measure: (ref) => exprOf(ref, part, depth + 1),
        ...(part.daysSql !== undefined ? { daysSql: part.daysSql } : { days: part.days }),
        ...(periodCount > 0 ? { periodCount } : {}),
      });
    }
    const list = needed.get(measure.stream) ?? [];
    if (!list.some((n) => n.measure.key === measure.key && n.part === part)) list.push({ measure, part });
    needed.set(measure.stream, list);
    return `any_value(${q(`${part.prefix}__${measure.key}`)})`;
  };
  return { needed, exprOf };
}

/** One stream stage's sum of a measure over the dates of one part, named for the fold. */
function streamSum(measure: ModelBaseMeasure, over: StreamPart): string {
  const call = aggregateOf(measure, 'COUNT(*)');
  const sum = measure.snapshot && over.cellWhen !== undefined
    ? `CASE WHEN ${over.cellWhen} THEN ${call} FILTER (WHERE ${FACT}."__last") ELSE ${call} FILTER (WHERE ${over.last}) END`
    : measure.snapshot ? `${call} FILTER (WHERE ${over.last})`
    : over.filter === null ? call
      // A count of no rows is 0, where a sum of no rows is blank; a count read from a rollup stays a count.
      : measure.agg === 'count' && measure.rolled ? `COALESCE(${call} FILTER (WHERE ${over.filter}), 0)`
        : `${call} FILTER (WHERE ${over.filter})`;
  return `${sum} AS ${q(`${over.prefix}__${measure.key}`)}`;
}

/**
 * Stream mode: measures from more than one stream, side by side, over the whole period.
 *
 * Each stream is grouped on its own (stages s1, s2, ...) under the same drill path, filters and keyword,
 * so no fact row of one stream is ever joined to a fact row of another. Stage g stacks those results,
 * folds them to one row per member, and works the formulas out from the folded sums.
 */
function compileStreams(model: ReportingModel, view: ViewState, ctx: CompileContext): Compiled {
  const options: ViewOptions = view.options ?? {};
  // A total, period, variance or period variance view comes here too, when one of its measures belongs to another stream.
  const what = view.mode === 'stream' ? 'stream mode' : 'a view of more than one stream';
  const listHeld = options.activity === 'snapshot';
  if (!listHeld && (options.activity ?? 'with') !== 'with') fail('option_unsupported', `"${String(options.activity)}" as the activity option is not compiled for ${what} yet`);
  if (options.others_row) fail('option_unsupported', `an others row is not compiled for ${what} yet`);
  // A member listed for its rows on another stream has blank figures, which this option would hide again.
  if (listHeld && options.hide_zero_rows) fail('option_unsupported', 'hiding zero rows with the activity option is not compiled yet');
  const totalRow = options.total_row === true;
  const averageRow = options.average_row === true;
  const sumRow = options.sum_row === true;

  // The view's own stream is always read. It also settles the measure filters, which are the same for every stream.
  const terms = termLists();
  const lead = scopeOf(model, view, ctx, false, false, terms);
  const { measureByKey, groupDim } = lead;
  // Nested rows: every stream groups each level itself, and the fold keeps a level's rows apart by their level columns.
  const nest = nestOf(view, lead);
  if (nest) {
    // As in a view of one stream: each of these drops or adds rows one at a time, which would leave rows with nothing above them.
    if (averageRow || sumRow || options.hide_zero_rows) {
      fail('option_unsupported', 'an average or sum row and hiding zero rows are not compiled with nested rows yet');
    }
    if (lead.having !== null) fail('measure_filter_unsupported', 'a filter on a measure with nested rows is not compiled yet');
  }
  const shown = shownMeasures(view, measureByKey);
  const unseen = lead.filterMeasures
    .filter((key) => !view.measures.includes(key))
    .map((key) => measureByKey.get(key) ?? fail('unknown_measure', `no measure "${key}"`));
  const period = resolvePeriod(view.period, model.periods, ctx.today, { periodToDate: options.period_to_date === true });
  const range = period.window;
  const periodVariance = view.mode === 'period_variance';
  const buckets = view.mode === 'period' || periodVariance ? period.buckets : [];
  const averageColumn = options.average_column === true && buckets.length > 0;
  const two = view.mode === 'variance' || periodVariance ? comparedWith(model, view, ctx, range) : null;
  // Period variance: each period sits beside the period at the same place in the comparison window.
  const earlierBuckets = periodVariance && two ? splitWindow(two.comparison, period.grain, model.periods) : [];
  if (periodVariance && earlierBuckets.length !== buckets.length) {
    fail('option_unsupported', `the period splits into ${buckets.length} columns and the comparison into ${earlierBuckets.length}, so they cannot be set side by side`);
  }

  // The dates a figure covers: the whole period, one period column of it, or the window a variance compares with.
  const whole: StreamPart = two
    ? { prefix: 'a', days: two.current.days, filter: `${FACT}."__cur"`, last: `${FACT}."__lastc"` }
    : { prefix: 'a', days: daysBetween(range.from, range.to), filter: null, last: `${FACT}."__lastw"` };
  const earlier: StreamPart | null = two ? { prefix: 'ap', days: two.previous.days, filter: `${FACT}."__prev"`, last: `${FACT}."__lastp"` } : null;
  const perPeriod = buckets.map((bucket, i): { bucket: PeriodBucket; part: StreamPart; index: number; before: { bucket: PeriodBucket; part: StreamPart } | null } => {
    const back = earlierBuckets[i];
    return {
      bucket,
      part: { prefix: `a${i + 1}`, days: bucket.days, filter: `${FACT}."__b" = ${i + 1}`, last: `${FACT}."__b" = ${i + 1} AND ${FACT}."__last"` },
      index: i + 1,
      before: back ? { bucket: back, part: { prefix: `p${i + 1}`, days: back.days, filter: `${FACT}."__pb" = ${i + 1}`, last: `${FACT}."__pb" = ${i + 1} AND ${FACT}."__plast"` } } : null,
    };
  });

  const { needed, exprOf } = foldedMeasures(measureByKey, buckets.length);

  const properties = shownProperties(view);
  const columns: CompiledColumn[] = [...(nest?.columns ?? []), { name: 'code', kind: 'code', label: groupDim.label }];
  const select: string[] = [
    ...(nest?.columns ?? []).map((c) => (c.property === 'name' ? `any_value(${q(c.name)}) AS ${q(c.name)}` : q(c.name))),
    '"code"',
  ];
  properties.forEach((property) => {
    const name = `prop__${property}`;
    select.push(`any_value(${q(name)}) AS ${q(name)}`);
    const label = propertyLabel(groupDim, property);
    columns.push({ name, kind: 'property', label, property });
  });
  const left: string[] = ['__rn'];
  /** Variance columns, computed from g's own columns in stage v. */
  const derived: string[] = [];
  const put = (into: string[], name: string, expr: string, seen: boolean, column: Omit<CompiledColumn, 'name' | 'kind'>): void => {
    into.push(`${expr} AS ${q(name)}`);
    if (seen) columns.push({ name, kind: 'measure', ...column });
    else left.push(name);
  };
  const figure = (key: string, part: StreamPart): string => `CAST(${exprOf(key, part, 0)} AS DOUBLE)`;
  const display = options.reverse_periods ? [...perPeriod].reverse() : perPeriod;
  // The same columns, names and labels a view of one stream has.
  const addMeasure = (measure: ModelMeasure, seen: boolean): void => {
    const about = { measure: measure.key, format: measure.format };
    if (seen) {
      display.forEach(({ bucket, part, index, before }) => {
        const name = `b${index}__${measure.key}`;
        put(select, name, figure(measure.key, part), true,
          { ...about, label: `${measure.label} ${bucket.label}`, period: bucket, ...(before ? { part: 'current' as const, bucket: index } : {}) });
        if (!before) return;
        // Period variance: the same four columns a variance has, for this one period.
        const earlierName = `pb${index}__${measure.key}`;
        const group = { ...about, bucket: index };
        put(select, earlierName, figure(measure.key, before.part), true,
          { ...group, label: `${measure.label} ${before.bucket.label}`, period: before.bucket, part: 'previous' });
        put(derived, `bv${index}__${measure.key}`, `COALESCE(${q(name)}, 0) - COALESCE(${q(earlierName)}, 0)`, true,
          { ...group, label: `${measure.label} ${bucket.label} Variance`, period: bucket, part: 'variance' });
        put(derived, `bvp${index}__${measure.key}`, `(COALESCE(${q(name)}, 0) - ${q(earlierName)}) / NULLIF(abs(${q(earlierName)}), 0)`, true,
          { ...group, format: 'percent', label: `${measure.label} ${bucket.label} Variance %`, period: bucket, part: 'variance_pct' });
      });
    }
    const wholeName = `m__${measure.key}`;
    put(select, wholeName, figure(measure.key, whole), seen, {
      ...about,
      label: buckets.length > 0 ? `${measure.label} Total` : measure.label,
      period: two ? two.current : null,
      ...(two ? { part: 'current' as const } : {}),
    });
    if (seen && averageColumn) averageColumns(measure, buckets.length, periodVariance).forEach(({ name, expr, column }) => put(derived, name, expr, true, column));
    if (!two || !earlier) return;
    const cur = q(wholeName);
    const prev = q(`prev__${measure.key}`);
    put(select, `prev__${measure.key}`, figure(measure.key, earlier), seen,
      { ...about, label: `${measure.label} ${two.previous.label}`, period: two.previous, part: 'previous' });
    // A member with nothing in one window still has a variance: the blank counts as 0.
    put(derived, `var__${measure.key}`, `COALESCE(${cur}, 0) - COALESCE(${prev}, 0)`, seen,
      { ...about, label: `${measure.label} Variance`, period: null, part: 'variance' });
    put(derived, `varp__${measure.key}`, `(COALESCE(${cur}, 0) - ${prev}) / NULLIF(abs(${prev}), 0)`, seen,
      { measure: measure.key, format: 'percent', label: `${measure.label} Variance %`, period: null, part: 'variance_pct' });
  };
  shown.forEach((measure) => addMeasure(measure, true));
  unseen.forEach((measure) => addMeasure(measure, false));
  select.push('"__total"');
  columns.push({ name: '__total', kind: 'meta', label: 'Total row' });
  if (nest) {
    select.push('"__level"');
    columns.push({ name: '__level', kind: 'meta', label: 'Level' });
  }
  columns.push({ name: '__rows', kind: 'meta', label: 'Row count' });

  const sort: ViewSort = view.sort ?? { by: `total.${shown[0]?.key ?? ''}`, dir: 'desc' };
  if (sort.dir !== 'asc' && sort.dir !== 'desc') fail('bad_sort', 'sort.dir must be asc or desc');
  const sortName = sortNameOf(sort.by);
  if (!columns.some((c) => c.name === sortName && c.kind !== 'meta')) fail('bad_sort', `"${String(sort.by)}" is not a column of this view`);
  const { limit, offset } = pageOf(view, ctx, (totalRow ? 1 : 0) + (averageRow ? 1 : 0) + (sumRow ? 1 : 0));
  const measured = columns.filter((c) => c.kind === 'measure').map((c) => c.name);
  // What "zero" is judged on: each shown measure over the whole period, and over the earlier one in a variance.
  const figures = shown.flatMap((m) => (two ? [`m__${m.key}`, `prev__${m.key}`] : [`m__${m.key}`]));
  const source = derived.length > 0 ? 'v' : 'g';

  // One stage per stream: the view's own first, then the others its measures read, in the model's order.
  // With activity `snapshot`, the snapshot streams no figure needs come too, only to list their members. One that lacks
  // a dimension the view groups or filters by cannot say which members to list, so it is left out.
  const listed = new Map<string, Scope>();
  if (listHeld) model.streams.filter((s) => s.key !== lead.stream.key && !needed.has(s.key) && holdsLevels(model, s.key)).forEach(({ key }) => {
    try {
      const own = scopeOf(model, { ...view, stream: key }, ctx, false, false, terms);
      if (nest) nestOf(view, own);
      listed.set(key, own);
    } catch (err) {
      if (!(err instanceof ReportingError) || err.reason !== 'dimension_not_on_stream') throw err;
    }
  });
  const streamKeys = [lead.stream.key, ...model.streams.map((s) => s.key).filter((key) => key !== lead.stream.key && (needed.has(key) || listed.has(key)))];
  const stages = streamKeys.map((key, i): StreamStage => {
    // A stream that lacks a dimension the view uses refuses here, by name, unless the view reads it as blank.
    const scope = i === 0 ? lead : listed.get(key) ?? scopeOf(model, { ...view, stream: key }, ctx, false, false, terms, true);
    const { stream, codeExpr } = scope;
    const mine = needed.get(key) ?? [];
    const grouping = `GROUPING(${codeExpr})`;
    // The levels as this stream reaches them; a level it lacks refuses here, by name.
    const levels = nest ? nestOf(view, scope) : null;
    const blank = scope.lacks(groupDim.key);
    const part: string[] = [...(levels?.select ?? []), ...(blank ? [] : [`${codeExpr} AS "code"`])];
    if (!blank) properties.forEach((property) => {
      const expr = `any_value(${scope.propertyOf(groupDim.key, property)})`;
      part.push(`${totalRow || levels ? `CASE WHEN ${grouping} = 0 THEN ${expr} END` : expr} AS ${q(`prop__${property}`)}`);
    });
    mine.forEach(({ measure, part: over }) => part.push(streamSum(measure, over)));
    part.push(`${totalRow ? `CAST(${levels ? levels.total : grouping} AS INTEGER)` : '0'} AS "__total"`);
    if (levels) part.push(levels.level);
    return {
      select: part,
      // A snapshot measure reads its own stream's latest day in each set of dates.
      // One read only to list its members needs the latest day of the view's own dates, as a snapshot measure does.
      from: listed.has(key) ? factAcross(stream, range, [], null, true, []) : factAcross(stream, range, buckets, two ? two.comparison : null, mine.some(({ measure }) => measure.snapshot), earlierBuckets),
      joins: [...scope.joins.values()],
      where: listed.has(key) ? [...scope.where, `${FACT}."__lastw"`, ...activeRow(model, key)] : scope.where,
      groupBy: placedOnly(
        levels ? levels.groupBy(totalRow) : totalRow ? `GROUP BY GROUPING SETS ((${codeExpr}), ())` : `GROUP BY ${codeExpr}`,
        scope, [...(view.levels ?? []), groupDim.key],
      ),
    };
  });

  const sql = withTermLists([
    // Nested: each level's row folds apart from the members beneath it, by its level columns.
    ...foldStreams(stages, select, [
      ...(nest ? Array.from({ length: nest.count }, (_, i) => q(`lv${i + 1}`)) : []), '"code"', '"__total"', ...(nest ? ['"__level"'] : []),
    ]),
    ...(source === 'v' ? ['), v AS (', `SELECT g.*, ${derived.join(', ')}`, 'FROM g'] : []),
    ...rankAndPage(source, sortName, sort, keepRows(lead.having, options, figures), left, offset, limit, {
      others: false, average: averageRow ? measured : [], sum: sumRow ? measured : [],
      ...(nest ? { nest: { levels: nest.count, byMeasure: columns.find((c) => c.name === sortName)?.kind === 'measure' } } : {}),
    }),
  ].join('\n'), terms);
  checkLength(sql, ctx);

  // The months read run from the earlier start to the later end of the two windows.
  const read: PeriodWindow = two ? {
    from: two.comparison.from < range.from ? two.comparison.from : range.from,
    to: two.comparison.to > range.to ? two.comparison.to : range.to,
  } : range;
  return { ok: true, sql, columns, window: range, ...(two ? { comparison: two.comparison } : {}), buckets, months: monthsRange(read), streams: streamKeys };
}

/**
 * Matrix mode, and the long shape of a period view: two axes, one result row per cell.
 *
 * The rows are the group-by dimension. The columns are a second dimension (matrix) or the view's
 * periods (the long shape, for a period view whose one-column-per-period statement is too long).
 *
 * Stage g groups four ways in one pass: each cell, each row's total, each column's total and the grand
 * total, so a formula is worked out at every level from that level's own sums. Stage rw ranks the rows
 * by their totals, stage cl numbers the columns, and the result keeps the cells of one page of rows and
 * the columns kept. The grid pivots it: `__row` and `__col` say where a cell goes, 0 meaning a total.
 *
 * `streams`: a matrix or a long period view with a measure of another stream. Each stream groups the same four
 * ways in its own stage, and stage g folds them by cell and works the formulas out from the folded sums.
 */
function compileMatrix(model: ReportingModel, view: ViewState, ctx: CompileContext, byPeriod = false, streams = false): Compiled {
  const options: ViewOptions = view.options ?? {};
  const what = byPeriod ? 'the long shape of a period view' : 'matrix mode';
  if (view.levels !== undefined) fail('option_unsupported', `nested rows are not compiled for ${what} yet`);
  if (byPeriod && options.average_column) fail('option_unsupported', 'the average column is not compiled for the long shape of a period view yet');
  if ((options.activity ?? 'with') !== 'with') fail('option_unsupported', `the activity option is not compiled for ${what} yet`);
  if (options.others_row || options.average_row || options.sum_row) fail('option_unsupported', `others, average and sum rows are not compiled for ${what} yet`);
  const totalRow = options.total_row === true;

  const terms = termLists();
  const scope = scopeOf(model, view, ctx, false, false, terms);
  const { stream, measureByKey, groupDim } = scope;
  const shown = shownMeasures(view, measureByKey);
  const first = shown[0] ?? fail('no_measures', 'a view needs at least one measure');
  const unseen = scope.filterMeasures
    .filter((key) => !view.measures.includes(key))
    .map((key) => measureByKey.get(key) ?? fail('unknown_measure', `no measure "${key}"`));
  const period = resolvePeriod(view.period, model.periods, ctx.today, { periodToDate: options.period_to_date === true });
  const range = period.window;
  const buckets = byPeriod ? period.buckets : [];
  const days = daysBetween(range.from, range.to);

  // The column axis: what a fact row's column is, how many are kept, and how they are numbered.
  const uses = new Set<'snapshot'>();
  const reads: MeasureSource = { stream, measureByKey, parsed: new Map(), countAll: 'COUNT(*)', days, uses };
  // Across streams every stage sums over the whole window, and g reads the sums by name.
  const folded = streams ? foldedMeasures(measureByKey, buckets.length) : null;
  const whole: StreamPart = byPeriod ? {
    prefix: 'a', days, filter: null, last: `${FACT}."__lastw"`, cellWhen: `GROUPING(${FACT}."__b") = 0`,
    // A folded row is a cell when it has a period number, and a total over the whole window when it has none.
    daysSql: `CASE ${buckets.map((b, i) => `WHEN "across" = ${i + 1} THEN ${sqlNumber(b.days)}`).join(' ')} ELSE ${sqlNumber(days)} END`,
  } : { prefix: 'a', days, filter: null, last: `${FACT}."__lastw"` };
  const rowCode = scope.codeExpr;
  let colCode = `${FACT}."__b"`;
  let keep = buckets.length;
  let acrossColumn: CompiledColumn = { name: 'across', kind: 'across', label: 'Period' };
  let acrossName: CompiledColumn | null = null;
  // A period's column number is its own number, so a period no fact row falls in leaves a gap, not a shift.
  let colNumber = options.reverse_periods ? `${buckets.length + 1} - "across"` : '"across"';
  let colCount = String(buckets.length);
  if (byPeriod) {
    reads.periodCount = buckets.length;
    // A row of g is one period's cell or a total over the whole window; days and latest days differ between them.
    reads.cellWhen = `GROUPING(${colCode}) = 0`;
    reads.daysSql = `CASE WHEN GROUPING(${colCode}) = 0 THEN any_value(${FACT}."__days") ELSE ${sqlNumber(days)} END`;
  } else {
    const across = view.across;
    if (!across || typeof across.dimension !== 'string') fail('bad_across', 'a matrix needs a second dimension in "across"');
    const acrossDim = scope.dimension(across.dimension);
    if (acrossDim.key === groupDim.key) fail('bad_across', 'the second dimension must differ from the first');
    const order = across.order ?? 'value';
    if (order !== 'value' && order !== 'code') fail('bad_across', `"${String(order)}" is not a column order`);
    keep = across.limit ?? DEFAULT_ACROSS_MEMBERS;
    if (!Number.isInteger(keep) || keep < 1) fail('bad_across', 'across.limit must be a whole number, 1 or more');
    colCode = scope.groupCode(acrossDim.key);
    acrossColumn = { name: 'across', kind: 'across', label: acrossDim.label, dimension: acrossDim.key };
    if (acrossDim.table && acrossDim.name) {
      acrossName = { name: 'across__name', kind: 'across', label: propertyLabel(acrossDim, 'name'), dimension: acrossDim.key, property: 'name' };
    }
    colNumber = `row_number() OVER (ORDER BY ${order === 'value' ? `${orderBy(`m__${first.key}`, 'DESC')}, ` : ''}"across" ASC)`;
    colCount = 'CAST((SELECT count(*) FROM cl) AS INTEGER)';
  }

  // Paging. Every row kept costs one result row per column kept, plus one for its total, so a page is fitted to the row cap.
  // A matrix always returns its column totals, which name its columns; a period view needs them only for the total row.
  const maxRows = ctx.maxRows ?? ROUTE_MAX_ROWS;
  const columnTotals = totalRow || !byPeriod;
  const reserved = (columnTotals ? keep : 0) + (totalRow ? 1 : 0);
  const room = Math.floor((maxRows - reserved) / (keep + 1));
  if (room < 1) fail('bad_paging', `${keep} columns leave no room for a row in ${maxRows} result rows`);
  const asked = view.limit ?? DEFAULT_PAGE_ROWS;
  const offset = view.offset ?? 0;
  if (!Number.isInteger(asked) || asked < 1) fail('bad_paging', 'limit must be a whole number, 1 or more');
  if (!Number.isInteger(offset) || offset < 0) fail('bad_paging', 'offset must be a whole number, 0 or more');
  const limit = Math.min(asked, room);

  // The select list and the column map. Across streams, g only folds what each stream's stage selected.
  const columns: CompiledColumn[] = [{ name: 'code', kind: 'code', label: groupDim.label }];
  const properties = shownProperties(view);
  const anyOf = (name: string): string => `any_value(${q(name)}) AS ${q(name)}`;
  const select: string[] = [folded ? '"code"' : `${rowCode} AS "code"`];
  properties.forEach((property) => {
    const name = `prop__${property}`;
    select.push(folded ? anyOf(name) : `CASE WHEN GROUPING(${rowCode}) = 0 THEN any_value(${scope.propertyOf(groupDim.key, property)}) END AS ${q(name)}`);
    columns.push({ name, kind: 'property', label: propertyLabel(groupDim, property), property });
  });
  select.push(folded ? '"across"' : `${colCode} AS "across"`);
  columns.push(acrossColumn);
  if (acrossName && acrossColumn.dimension !== undefined) {
    select.push(folded ? anyOf('across__name') : `CASE WHEN GROUPING(${colCode}) = 0 THEN any_value(${scope.propertyOf(acrossColumn.dimension, 'name')}) END AS "across__name"`);
    columns.push(acrossName);
  }
  const hidden: string[] = [];
  const addMeasure = (measure: ModelMeasure, seen: boolean): void => {
    const name = `m__${measure.key}`;
    select.push(`CAST(${folded ? folded.exprOf(measure.key, whole, 0) : measureOver(reads, measure.key, null)} AS DOUBLE) AS ${q(name)}`);
    if (seen) columns.push({ name, kind: 'measure', label: measure.label, measure: measure.key, format: measure.format, period: null });
    else hidden.push(name);
  };
  shown.forEach((measure) => addMeasure(measure, true));
  unseen.forEach((measure) => addMeasure(measure, false));

  // Sort. Rows are ranked by their totals; the long shape can also rank them by one period of one measure.
  const sort: ViewSort = view.sort ?? { by: `total.${first.key}`, dir: 'desc' };
  if (sort.dir !== 'asc' && sort.dir !== 'desc') fail('bad_sort', 'sort.dir must be asc or desc');
  let sortName = sortNameOf(sort.by);
  const byOne = String(sort.by).split('.');
  const bucket = byPeriod && byOne[0] === 'period' && byOne.length === 3 ? buckets[Number(byOne[1]) - 1] : undefined;
  if (bucket && shown.some((measure) => measure.key === byOne[2])) {
    const n = buckets.indexOf(bucket) + 1;
    const slice: Slice = { bucket, filter: `${FACT}."__b" = ${n}`, last: `${FACT}."__b" = ${n} AND ${FACT}."__last"` };
    const part: StreamPart = { prefix: `a${n}`, days: bucket.days, filter: slice.filter, last: slice.last };
    select.push(`CAST(${folded ? folded.exprOf(String(byOne[2]), part, 0) : measureOver(reads, String(byOne[2]), slice)} AS DOUBLE) AS "__sort"`);
    hidden.push('__sort');
    sortName = '__sort';
  } else if (!columns.some((c) => c.name === sortName && c.kind !== 'across')) {
    fail('bad_sort', `"${String(sort.by)}" is not a column of this view`);
  }
  const flags = (row: string, col: string): string[] => [`CAST(GROUPING(${row}) AS INTEGER) AS "__total"`, `CAST(GROUPING(${col}) AS INTEGER) AS "__across_total"`];
  select.push(...(folded ? ['"__total"', '"__across_total"'] : flags(rowCode, colCode)));
  columns.push(
    { name: '__total', kind: 'meta', label: 'Total row' },
    { name: '__across_total', kind: 'meta', label: 'Row total' },
    { name: '__row', kind: 'meta', label: 'Row number' },
    { name: '__col', kind: 'meta', label: 'Column number' },
    { name: '__rows', kind: 'meta', label: 'Row count' },
    { name: '__cols', kind: 'meta', label: 'Column count' },
  );

  // The fact rows. By period, each carries its period's number, and what a formula or a snapshot measure needs of it.
  let fact = factOver(stream, range, uses.has('snapshot'));
  if (byPeriod) {
    const date = q(stream.date);
    const perDay = select.some((expr) => expr.includes('"__days"')) ? `, ${perBucket(date, buckets, (b) => b.days)} AS "__days"` : '';
    const numbered = perBucket(date, buckets, (_, i) => i + 1);
    const added = `, ${numbered} AS "__b"${perDay}`;
    const within = `${date} >= ${sqlDate(range.from)} AND ${date} < ${sqlDate(range.to)}`;
    fact = uses.has('snapshot') ? withLatestDays(sourceOf(stream), date, numbered, added, within)
      : `(SELECT *${added} FROM ${sourceOf(stream)} WHERE ${within}) AS ${FACT}`;
  }

  const paged = `rw."__row" > ${offset} AND rw."__row" <= ${offset + limit}`;
  // The rows returned beside the page: the whole total row, or just the column totals, or none.
  const beside = totalRow ? 'g."__total" = 1' : columnTotals ? '(g."__total" = 1 AND g."__across_total" = 0)' : null;
  const kept = keepRows(scope.having, options, shown.map((m) => `m__${m.key}`));
  const sets = (row: string, col: string): string => `GROUP BY GROUPING SETS ((${row}, ${col}), (${row}), (${col}), ())`;

  // Across streams: the view's own stream first, then the others its measures read, in the model's order.
  const streamKeys = folded ? [stream.key, ...model.streams.map((s) => s.key).filter((key) => key !== stream.key && folded.needed.has(key))] : [];
  const stages = streamKeys.map((key, i): StreamStage => {
    // A stream that lacks either dimension refuses here, by name.
    const own = i === 0 ? scope : scopeOf(model, { ...view, stream: key }, ctx, false, false, terms, true);
    const row = own.codeExpr;
    // By period, every stream numbers its own rows by its own date column.
    const col = byPeriod ? `${FACT}."__b"` : own.groupCode(own.dimension(acrossColumn.dimension ?? '').key);
    const mine = folded?.needed.get(key) ?? [];
    const blank = own.lacks(groupDim.key);
    const blankColumn = acrossColumn.dimension !== undefined && own.lacks(acrossColumn.dimension);
    const part: string[] = blank ? [] : [`${row} AS "code"`];
    if (!blank) properties.forEach((property) => {
      part.push(`CASE WHEN GROUPING(${row}) = 0 THEN any_value(${own.propertyOf(groupDim.key, property)}) END AS ${q(`prop__${property}`)}`);
    });
    if (!blankColumn) part.push(`${col} AS "across"`);
    if (!blankColumn && acrossName && acrossColumn.dimension !== undefined) {
      part.push(`CASE WHEN GROUPING(${col}) = 0 THEN any_value(${own.propertyOf(acrossColumn.dimension, 'name')}) END AS "across__name"`);
    }
    mine.forEach(({ measure, part: over }) => part.push(streamSum(measure, over)));
    part.push(...flags(row, col));
    return {
      select: part,
      from: factAcross(own.stream, range, buckets, null, mine.some(({ measure }) => measure.snapshot)),
      joins: [...own.joins.values()],
      where: own.where,
      groupBy: placedOnly(sets(row, col), own, [groupDim.key, ...(acrossColumn.dimension !== undefined ? [acrossColumn.dimension] : [])]),
    };
  });

  const sql = withTermLists([
    // Every stage opens as `name AS (`. The route takes any other opening, such as AS MATERIALIZED, for a table it does not hold.
    ...(folded ? foldStreams(stages, select, ['"code"', '"across"', '"__total"', '"__across_total"']) : [
      'WITH g AS (',
      `SELECT ${select.join(', ')}`,
      `FROM ${fact}`,
      ...scope.joins.values(),
      ...(scope.where.length > 0 ? [`WHERE ${scope.where.join(' AND ')}`] : []),
      sets(rowCode, colCode),
    ]),
    // Rows are ranked, and filtered on a measure, by their totals across every column.
    '), rw AS (',
    `SELECT "code", row_number() OVER (ORDER BY ${orderBy(sortName, sort.dir === 'asc' ? 'ASC' : 'DESC')}, "code" ASC) AS "__row"`,
    'FROM g',
    `WHERE "__total" = 0 AND "__across_total" = 1${kept !== null ? ` AND ${kept}` : ''}`,
    '), cl AS (',
    `SELECT "across", ${colNumber} AS "__col"`,
    'FROM g',
    'WHERE "__total" = 1 AND "__across_total" = 0',
    ')',
    `SELECT g.*${hidden.length > 0 ? ` EXCLUDE (${hidden.map(q).join(', ')})` : ''}, COALESCE(rw."__row", 0) AS "__row", COALESCE(cl."__col", 0) AS "__col",`,
    `CAST((SELECT count(*) FROM rw) AS INTEGER) AS "__rows", ${colCount} AS "__cols"`,
    'FROM g',
    // A member can have no code, so the joins match a blank to a blank.
    'LEFT JOIN rw ON g."__total" = 0 AND rw."code" IS NOT DISTINCT FROM g."code"',
    'LEFT JOIN cl ON g."__across_total" = 0 AND cl."across" IS NOT DISTINCT FROM g."across"',
    `WHERE ${beside !== null ? `(${beside} OR (${paged}))` : paged} AND (g."__across_total" = 1 OR cl."__col" <= ${keep})`,
    'ORDER BY g."__total" DESC, rw."__row" ASC, g."__across_total" DESC, cl."__col" ASC',
  ].join('\n'), terms);
  checkLength(sql, ctx);

  return {
    ok: true,
    sql,
    columns,
    window: range,
    buckets,
    months: monthsRange(range),
    shape: 'long',
    ...(byPeriod && options.reverse_periods ? { reversed: true as const } : {}),
    limit,
    ...(acrossColumn.dimension !== undefined ? { across: { dimension: acrossColumn.dimension, limit: keep } } : {}),
    ...(folded ? { streams: streamKeys } : {}),
  };
}
