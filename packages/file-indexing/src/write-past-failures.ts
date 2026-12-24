/**
 * One batch of index writes, carried past a record the index keeps refusing.
 *
 * A batch answered with a 5xx is split in ten until the failing record stands
 * alone. That record is recorded as owed, then taken out of the index until
 * its owed write lands, and the rest of the batch goes on. When nothing lands
 * and the removal fails too, the index is down: the error is thrown and the
 * caller holds.
 */

export interface WritePastFailuresDeps<T extends { objectID: string }> {
  write(batch: T[]): Promise<{ updated: number; skippedMissing: number }>;
  /** Records already owed: left out, their own write carries them. */
  owed: ReadonlySet<string>;
  /** Record one record as owed. Must throw when it could not. */
  owe(objectID: string, error: string): Promise<void>;
  /** Take one row out of the index. Without it the row stays, and the caller
   *  tells an index that is down from the counts (nothing written). */
  remove?(objectID: string): Promise<void>;
  remainingMs(): number;
  label: string;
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
): Promise<{ updated: number; skippedMissing: number }> {
  const out = { updated: 0, skippedMissing: 0 };
  let landed = false;
  let setAside = 0;

  const send = async (batch: T[]): Promise<void> => {
    let failure: unknown;
    try {
      const r = await deps.write(batch);
      out.updated += r.updated;
      out.skippedMissing += r.skippedMissing;
      landed = true;
      return;
    } catch (err) {
      if (!isServerFailure(err)) throw err;
      failure = err;
    }
    if (batch.length > 1) {
      if (deps.remainingMs() < MIN_SPLIT_MS) throw failure;
      const size = Math.ceil(batch.length / SPLIT_INTO);
      for (let i = 0; i < batch.length; i += size) await send(batch.slice(i, i + size));
      return;
    }
    if (setAside >= MAX_SET_ASIDE_PER_BATCH) throw failure;
    setAside++;
    const id = batch[0]!.objectID;
    await deps.owe(id, messageOf(failure));
    let removed = false;
    if (deps.remove) {
      try {
        await deps.remove(id);
        removed = true;
      } catch (err) {
        if (!landed) throw failure;
        console.warn(`${deps.label} ${id} could not be taken out of the index either: ${messageOf(err)}`);
      }
    }
    console.warn(
      `${deps.label} continues past ${id}: its write keeps failing (${messageOf(failure)}); ${removed ? 'out of the index and ' : ''}tried again later`,
    );
  };

  const due = records.filter((p) => !deps.owed.has(p.objectID));
  if (due.length > 0) await send(due);
  return out;
}
