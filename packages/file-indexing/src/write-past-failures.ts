/**
 * One batch of index writes, carried past a record the index keeps refusing.
 *
 * A batch answered with a 5xx is split in ten until the failing records stand
 * alone. They are recorded as owed, only once another write has landed: until
 * then nothing says the failure is theirs and not the index's, so the error is
 * thrown and the caller holds. No row is ever taken out of the index here.
 */

export interface WritePastFailuresDeps<T extends { objectID: string }> {
  write(batch: T[]): Promise<{ updated: number; skippedMissing: number }>;
  /** Records already owed: left out, their own write carries them. */
  owed: ReadonlySet<string>;
  /** Record one record as owed. Must throw when it could not. */
  owe(objectID: string, error: string): Promise<void>;
  /** A write to the same index already landed in this run. */
  landed?: boolean;
  /** Asked once, when only failing records are left and nothing has landed:
   *  write a record known to be good and say whether it landed. */
  probe?(): Promise<boolean>;
  remainingMs(): number;
  label: string;
}

export interface WritePastFailuresResult {
  updated: number;
  skippedMissing: number;
  /** A write landed, in this call or before it: pass it to the next one. */
  landed: boolean;
}

/** Records one batch may set aside; past that the failure is not one record's. */
export const MAX_SET_ASIDE_PER_BATCH = 5;
/** Do not split further with less than this left. */
export const MIN_SPLIT_MS = 5_000;
const SPLIT_INTO = 10;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The platform failed on the batch, as opposed to refusing it (a 4xx, the
 *  wrong index, no bindings), which no split would fix. */
export function isServerFailure(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === 'number') return status >= 500;
  return /failed: 5\d\d\b/.test(messageOf(err));
}

export async function writePastFailures<T extends { objectID: string }>(
  records: T[],
  deps: WritePastFailuresDeps<T>,
): Promise<WritePastFailuresResult> {
  const out = { updated: 0, skippedMissing: 0, landed: deps.landed === true };
  const failing: Array<{ id: string; error: unknown }> = [];
  /** Part of this batch landed, as opposed to an earlier one. */
  let landedHere = false;
  /** Why the caller must hold, whatever landed. */
  let hold: { error: unknown } | undefined;

  const due = records.filter((p) => !deps.owed.has(p.objectID));
  let level: T[][] = due.length > 0 ? [due] : [];
  while (level.length > 0 && !hold) {
    const next: T[][] = [];
    let first: unknown;
    for (const batch of level) {
      if (out.landed && failing.length > MAX_SET_ASIDE_PER_BATCH) break;
      if (first !== undefined && deps.remainingMs() < MIN_SPLIT_MS) {
        hold = { error: first };
        break;
      }
      try {
        const r = await deps.write(batch);
        out.updated += r.updated;
        out.skippedMissing += r.skippedMissing;
        if (r.skippedMissing < batch.length) out.landed = landedHere = true;
      } catch (err) {
        if (!isServerFailure(err)) throw err;
        first ??= err;
        if (batch.length === 1) {
          failing.push({ id: batch[0]!.objectID, error: err });
          continue;
        }
        const size = Math.ceil(batch.length / SPLIT_INTO);
        for (let i = 0; i < batch.length; i += size) next.push(batch.slice(i, i + size));
      }
    }
    // Ten parts and not one landed: splitting on would only load the index,
    // whatever landed in an earlier batch.
    const noneLanded = level.length > 1 && !landedHere;
    if (next.length > 0 && (noneLanded || deps.remainingMs() < MIN_SPLIT_MS)) hold ??= { error: first };
    level = next;
  }

  if (failing.length > 0 && !out.landed) {
    const askProbe = !hold && failing.length <= MAX_SET_ASIDE_PER_BATCH && deps.probe !== undefined;
    if (!askProbe || !(await deps.probe!())) throw failing[0]!.error;
    out.landed = true;
  }
  for (const { id, error } of failing.slice(0, MAX_SET_ASIDE_PER_BATCH)) {
    await deps.owe(id, messageOf(error));
    console.warn(`${deps.label} continues past ${id}: its write keeps failing (${messageOf(error)}); it is tried again later`);
  }
  if (hold) throw hold.error;
  if (failing.length > MAX_SET_ASIDE_PER_BATCH) throw failing[MAX_SET_ASIDE_PER_BATCH]!.error;
  return out;
}
