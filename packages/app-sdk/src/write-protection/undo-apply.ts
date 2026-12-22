/**
 * The reversal entry point every adopting app declares as `undo.reverse_tool`.
 *
 * Declared `internal: true` in the manifest, so the platform can dispatch it
 * but no agent ever sees it: an agent that can see a reversal entry point can
 * call it with an invented handle, and an agent inventing a plausible undo
 * identifier is a thing that happened on the simPRO shakedown. The platform
 * resolves its own token first and only then dispatches here with
 * `{ ref, undo_token }`.
 *
 * By the time this runs the platform has checked that the token exists,
 * belongs to this actor and company, has not expired, and has been claimed
 * exactly once. This runner re-checks none of that, because it cannot. It does
 * one thing: load the copy, re-pin the connection the original write hit,
 * hand both to the app's restore, and report honestly.
 *
 * THE RE-PIN IS THE WHOLE GAME. The platform dispatches with no memory of
 * which store / organisation / business the original write targeted. Without
 * `pin`, a replay lands on the install's CURRENT default and rebuilds the
 * object in the wrong customer account, and nothing errors.
 *
 * `E` is the env the tool receives; `P` is what `pin` hands to `restore`. For
 * a store-pinned env they are the same type (Shopify). For an app that
 * re-authenticates per actor and organisation, `P` is the fresh token state
 * (Xero), which is why they are separate parameters.
 *
 * Extracted from the Shopify and Xero `undo-apply.ts` handlers, which were
 * byte-similar apart from their restore call and their pin.
 */

import type { ToolArgs, UndoFidelity } from './types';

export interface RestoreSpec<P, T = Record<string, unknown>> {
  resource: string;
  fidelity: UndoFidelity;
  /**
   * Rebuild or write back, through the PINNED connection. May return
   * `{ ok: false, error }` or throw; the before-image is kept either way. The
   * marks on the result or the thrown error pick the answer:
   *   - `writeMayHaveApplied: true` (a timeout or drop after send, a 5xx) is
   *     `write_outcome_unknown`;
   *   - `nothingWritten: true` (failed before the write went out) is
   *     `write_not_sent: <reason>`;
   *   - neither is `restore_failed`, a refusal the provider sent.
   * A successful result may carry `notRestored`
   * (overrides the spec's static one, for a replay that only learns what it
   * could not write back while writing) and `extra`, spread into the success
   * payload for app-specific disclosure the model should read (a list of
   * dropped fields, child rows handed back for deliberate recreation).
   */
  restore: (pinned: P, before: T, row: JournalRowLike<T>) => Promise<RestoreResult | void>;
  /** What the restore does NOT bring back, folded into the note verbatim. */
  notRestored?: string;
}

export interface RestoreResult {
  ok: boolean;
  newId?: string;
  error?: string;
  /** On a failure: the restore may have applied, so its outcome is unknown. */
  writeMayHaveApplied?: boolean;
  /** With `writeMayHaveApplied`: the provider answered at least one send. */
  reachedUpstream?: boolean;
  /** On a failure: the write never left, so the provider refused nothing. */
  nothingWritten?: boolean;
  /** With `nothingWritten`: a short cause for the `write_not_sent` code. */
  reason?: string;
  /** On a failure: what the caller should do next, e.g. the read to check with. */
  hint?: string;
  notRestored?: string;
  extra?: Record<string, unknown>;
  /**
   * Free-form detail appended to the runner's note (the new gid, rows it
   * could not refile, a sticker the vendor will not remove). The runner's own
   * sentence on fidelity stays first so the model reads "replacement, not an
   * undo" before the detail.
   */
  note?: string;
}

export interface JournalRowLike<T = unknown> {
  entity: string;
  original_id: string;
  connection: string | null;
  before: T;
}

export interface UndoApplyOptions<E, P = E> {
  env: E;
  journal: {
    loadBefore<T = unknown>(ref: string): Promise<JournalRowLike<T> | null>;
    dropBefore(ref: string): Promise<void>;
  };
  specs: Record<string, RestoreSpec<P>>;
  /**
   * Re-pin to the journalled connection. May be async (re-auth per actor, as
   * Xero does). Throw to report `connection_unavailable`; return null to
   * REFUSE with `connection_mismatch`, e.g. a session-stateful app whose
   * current business differs from the row's.
   */
  pin: (env: E, connection: string | null, args: ToolArgs) => Promise<P | null> | P | null;
}

export type UndoApplyResult =
  | { ok: true; resource: string; original_id: string; connection: string | null; new_id: string | null; fidelity: UndoFidelity; not_restored?: string; note: string; [extra: string]: unknown }
  | {
      ok: false;
      error: string;
      note: string;
      write_may_have_applied?: true;
      reached_upstream?: true;
      nothing_written?: true;
      reason?: string;
      hint?: string;
    };

const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/**
 * Run the reversal. Every failure names what it was and states that nothing
 * changed, except `write_outcome_unknown`, which says the restore may have applied.
 */
export async function runUndoApply<E, P = E>(args: ToolArgs, opts: UndoApplyOptions<E, P>): Promise<UndoApplyResult> {
  const ref = typeof args.ref === 'string' ? args.ref.trim() : '';
  if (!ref) return { ok: false, error: 'missing_ref', note: 'No before-image reference was supplied. Nothing was changed.' };

  const row = await opts.journal.loadBefore<Record<string, unknown>>(ref);
  if (!row) {
    // Reachable when the journal aged out before the platform's token did, or
    // the install's D1 was reset. Report it plainly rather than guessing.
    return {
      ok: false,
      error: 'before_image_missing',
      note: 'The saved copy of this record is no longer available, so it cannot be restored. Nothing was changed.',
    };
  }

  // Looked up by the TOOL that captured, so a registry entry renamed or removed
  // between capture and reversal fails loudly instead of replaying against the
  // wrong shape.
  const spec = opts.specs[row.entity];
  if (!spec) {
    return {
      ok: false,
      error: 'undo_no_longer_supported',
      note: `This app no longer knows how to reverse a "${row.entity}" change. Nothing was changed.`,
    };
  }

  const before = row.before;
  if (!before || typeof before !== 'object' || Array.isArray(before)) {
    return { ok: false, error: 'before_image_unreadable', note: 'The saved copy could not be read back. Nothing was changed.' };
  }

  let pinned: P | null;
  try {
    pinned = await opts.pin(opts.env, row.connection, args);
  } catch (err) {
    return {
      ok: false,
      error: 'connection_unavailable',
      note: `Could not reach the connection this change was made in${row.connection ? ` (${row.connection})` : ''}: ${String(err)}. Nothing was changed.`,
    };
  }
  if (pinned === null || pinned === undefined) {
    return {
      ok: false,
      error: 'connection_mismatch',
      note:
        `This change was made in ${row.connection ?? 'a different connection'}, which is not the one currently selected. ` +
        'Switch to it and retry. Nothing was changed.',
    };
  }

  let result: RestoreResult;
  try {
    result = (await spec.restore(pinned, before, row)) ?? { ok: true };
  } catch (err) {
    const marks = (err ?? {}) as Partial<RestoreResult>;
    result = {
      ok: false,
      error: String(err),
      writeMayHaveApplied: marks.writeMayHaveApplied,
      reachedUpstream: marks.reachedUpstream,
      nothingWritten: marks.nothingWritten,
      reason: marks.reason,
      hint: marks.hint,
    };
  }
  if (!result.ok) {
    // Leave the before-image in place: the platform has marked its token
    // spent, but a human may still want to see what was held.
    const hint = nonEmpty(result.hint);
    const cause = result.error ?? 'unknown error';
    // First, so a restore that sets both marks is never answered "not sent":
    // that would invite a second restore.
    if (result.writeMayHaveApplied === true) {
      return {
        ok: false,
        error: 'write_outcome_unknown',
        write_may_have_applied: true,
        ...(result.reachedUpstream === true ? { reached_upstream: true } : {}),
        ...(hint ? { hint } : {}),
        note:
          `The ${spec.resource} ${row.original_id} may have been restored: ${cause}. ` +
          (hint ? `Check it with ${hint} before restoring it again.` : 'Read it back before restoring it again.'),
      };
    }
    if (result.nothingWritten === true) {
      const reason = nonEmpty(result.reason) ?? nonEmpty(result.error) ?? 'unknown';
      return {
        ok: false,
        error: `write_not_sent: ${reason}`,
        reason,
        nothing_written: true,
        ...(hint ? { hint } : {}),
        note: `The restore of the ${spec.resource} ${row.original_id} was not sent: ${cause}. Nothing was changed.${hint ? ` ${hint}` : ''}`,
      };
    }
    return {
      ok: false,
      error: 'restore_failed',
      note: `The provider refused to restore the ${spec.resource}: ${cause}. Nothing was restored.${hint ? ` ${hint}` : ''}`,
    };
  }

  // Restored, so stop holding the copy. Best-effort; it ages out regardless.
  await opts.journal.dropBefore(ref);

  const recreated = spec.fidelity === 'recreated';
  const notRestored = result.notRestored ?? spec.notRestored;
  const suffix = result.note && result.note.trim() ? ` ${result.note.trim()}` : '';
  return {
    ok: true,
    ...(result.extra ?? {}),
    resource: spec.resource,
    original_id: row.original_id,
    connection: row.connection,
    new_id: result.newId ?? null,
    fidelity: spec.fidelity,
    ...(notRestored ? { not_restored: notRestored } : {}),
    note: recreated
      ? `Created a NEW ${spec.resource}${result.newId ? ` (${result.newId})` : ''} from the saved copy. ` +
        `The original ${row.original_id} is still gone and its id will never be reissued.` +
        `${notRestored ? ` Not restored: ${notRestored}.` : ''} Report this as a replacement, not as an undo.${suffix}`
      : `Restored ${spec.resource} ${row.original_id} to its saved values.` +
        `${notRestored ? ` Not restored: ${notRestored}.` : ''} Anything changed since the capture was overwritten.${suffix}`,
  };
}
