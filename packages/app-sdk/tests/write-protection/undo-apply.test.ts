import { describe, expect, it, vi } from 'vitest';
import { runUndoApply, type UndoApplyOptions } from '../../src/write-protection/undo-apply';

interface Env { current: string; pinned?: string }

function make(over: Partial<UndoApplyOptions<Env>> = {}, row: unknown = { entity: 'delete_collection', original_id: 'C1', connection: 'eu', before: { title: 'Summer' } }) {
  const journal = { loadBefore: vi.fn(async () => row as never), dropBefore: vi.fn(async () => {}) };
  const restore = vi.fn(async () => ({ ok: true, newId: 'C2' }));
  const o: UndoApplyOptions<Env> = {
    env: { current: 'us' },
    journal,
    specs: { delete_collection: { resource: 'collection', fidelity: 'recreated', restore, notRestored: 'image alt text' } },
    pin: (env, connection) => ({ ...env, pinned: connection ?? undefined }),
    ...over,
  };
  return { o, journal, restore };
}

describe('runUndoApply', () => {
  it('refuses without a ref', async () => {
    const { o } = make();
    expect(await runUndoApply({}, o)).toMatchObject({ ok: false, error: 'missing_ref' });
  });

  it('reports a missing before-image plainly', async () => {
    const { o } = make({}, null);
    expect(await runUndoApply({ ref: 'cap_1' }, o)).toMatchObject({ ok: false, error: 'before_image_missing' });
  });

  it('fails loudly when the capturing tool is no longer in the registry', async () => {
    const { o } = make({ specs: {} });
    expect(await runUndoApply({ ref: 'cap_1' }, o)).toMatchObject({ ok: false, error: 'undo_no_longer_supported' });
  });

  it('re-pins to the JOURNALLED connection, restores, then drops the copy', async () => {
    const { o, journal, restore } = make();
    const r = await runUndoApply({ ref: 'cap_1' }, o);
    expect(restore).toHaveBeenCalledWith({ current: 'us', pinned: 'eu' }, { title: 'Summer' }, expect.objectContaining({ connection: 'eu' }));
    expect(journal.dropBefore).toHaveBeenCalledWith('cap_1');
    expect(r).toMatchObject({ ok: true, fidelity: 'recreated', new_id: 'C2', connection: 'eu', not_restored: 'image alt text' });
    expect((r as { note: string }).note).toMatch(/replacement, not as an undo/);
  });

  it('a pin that returns null is a connection mismatch and nothing is restored', async () => {
    const { o, restore } = make({ pin: () => null });
    expect(await runUndoApply({ ref: 'cap_1' }, o)).toMatchObject({ ok: false, error: 'connection_mismatch' });
    expect(restore).not.toHaveBeenCalled();
  });

  it('a pin that throws is connection_unavailable', async () => {
    const { o } = make({ pin: async () => { throw new Error('token expired'); } });
    expect(await runUndoApply({ ref: 'cap_1' }, o)).toMatchObject({ ok: false, error: 'connection_unavailable' });
  });

  it('a refused restore keeps the before-image', async () => {
    const { o, journal } = make({ specs: { delete_collection: { resource: 'collection', fidelity: 'full', restore: async () => ({ ok: false, error: '422' }) } } });
    expect(await runUndoApply({ ref: 'cap_1' }, o)).toMatchObject({ ok: false, error: 'restore_failed' });
    expect(journal.dropBefore).not.toHaveBeenCalled();
  });

  it('a full-fidelity restore reads as a restore, not a replacement', async () => {
    const { o } = make({ specs: { delete_collection: { resource: 'contact', fidelity: 'full', restore: async () => ({ ok: true }) } } });
    const r = await runUndoApply({ ref: 'cap_1' }, o);
    expect(r).toMatchObject({ ok: true, fidelity: 'full', new_id: null });
    expect((r as { note: string }).note).toMatch(/^Restored contact C1/);
  });
});

describe('runUndoApply with a pinned type distinct from the env', () => {
  it('hands restore whatever pin returned, and maps a throwing restore to restore_failed', async () => {
    type State = { tenantId: string; token: string };
    const journal = {
      loadBefore: vi.fn(async () => ({ entity: 'update_contact', original_id: 'c1', connection: 'org-B', before: { Name: 'A' } }) as never),
      dropBefore: vi.fn(async () => {}),
    };
    const restore = vi.fn(async (state: State) => { if (state.tenantId !== 'org-B') throw new Error('wrong org'); });
    const opts = {
      env: { DB: {} },
      journal,
      specs: { update_contact: { resource: 'contact', fidelity: 'full' as const, restore } },
      pin: async (_env: { DB: unknown }, connection: string | null): Promise<State | null> => (connection ? { tenantId: connection, token: 't' } : null),
    };
    const ok = await runUndoApply({ ref: 'cap_1' }, opts);
    expect(restore).toHaveBeenCalledWith({ tenantId: 'org-B', token: 't' }, { Name: 'A' }, expect.objectContaining({ connection: 'org-B' }));
    expect(ok).toMatchObject({ ok: true, fidelity: 'full', connection: 'org-B' });

    const throwing = { ...opts, specs: { update_contact: { resource: 'contact', fidelity: 'full' as const, restore: async () => { throw new Error('422 Validation'); } } } };
    journal.dropBefore.mockClear();
    const failed = await runUndoApply({ ref: 'cap_1' }, throwing);
    expect(failed).toMatchObject({ ok: false, error: 'restore_failed' });
    expect((failed as { note: string }).note).toMatch(/422 Validation/);
    expect(journal.dropBefore).not.toHaveBeenCalled();
  });
});

describe('restore may disclose per-run detail', () => {
  it('spreads extra into the success payload and lets the result override notRestored', async () => {
    const journal = {
      loadBefore: vi.fn(async () => ({ entity: 'delete_line', original_id: '336', connection: '42', before: { record: {} } }) as never),
      dropBefore: vi.fn(async () => {}),
    };
    const r = await runUndoApply({ ref: 'cap_1' }, {
      env: {},
      journal,
      specs: { delete_line: { resource: 'labour line', fidelity: 'recreated', notRestored: 'static', restore: async () => ({ ok: true, newId: '991', notRestored: 'child rows', extra: { fields_not_restored: ['ID', 'Total'], children_captured: { labor: [] } } }) } },
      pin: (e) => e,
    });
    expect(r).toMatchObject({ ok: true, new_id: '991', not_restored: 'child rows', fields_not_restored: ['ID', 'Total'], children_captured: { labor: [] } });
    expect((r as { note: string }).note).toMatch(/Not restored: child rows\./);
  });
});

describe('0.8.5: note suffix and array guard', () => {
  it('appends a per-reversal note after the fidelity sentence', async () => {
    const journal = { loadBefore: vi.fn(async () => ({ entity: 'e', original_id: '1', connection: null, before: { a: 1 } }) as never), dropBefore: vi.fn(async () => {}) };
    const r = await runUndoApply({ ref: 'cap_1' }, { env: {}, journal, specs: { e: { resource: 'task', fidelity: 'recreated', restore: async () => ({ ok: true, newId: '2', note: 'Sticker "Approved" stays; Asana will not remove it.' }) } }, pin: (e) => e });
    expect((r as { note: string }).note).toMatch(/replacement, not as an undo\. Sticker "Approved" stays; Asana will not remove it\.$/);
  });

  it('treats an array before-image as unreadable rather than handing it to restore', async () => {
    const restore = vi.fn(async () => ({ ok: true }));
    const journal = { loadBefore: vi.fn(async () => ({ entity: 'e', original_id: '1', connection: null, before: [1, 2] }) as never), dropBefore: vi.fn(async () => {}) };
    const r = await runUndoApply({ ref: 'cap_1' }, { env: {}, journal, specs: { e: { resource: 'task', fidelity: 'full', restore } }, pin: (e) => e });
    expect(r).toMatchObject({ ok: false, error: 'before_image_unreadable' });
    expect(restore).not.toHaveBeenCalled();
  });
});

describe('a restore whose outcome is unknown (sprigr-app-kit#320)', () => {
  function withRestore(restore: () => Promise<unknown>) {
    const journal = { loadBefore: vi.fn(async () => ({ entity: 'e', original_id: 'P1', connection: 'm1', before: { title: 'A' } }) as never), dropBefore: vi.fn(async () => {}) };
    const opts = { env: {}, journal, specs: { e: { resource: 'product', fidelity: 'full' as const, restore: restore as never } }, pin: (e: object) => e };
    return { opts, journal };
  }

  it('a result marked writeMayHaveApplied answers write_outcome_unknown, never "refused"', async () => {
    const { opts, journal } = withRestore(async () => ({ ok: false, error: 'timed out after send', writeMayHaveApplied: true }));
    const r = await runUndoApply({ ref: 'cap_1' }, opts);
    expect(r).toMatchObject({ ok: false, error: 'write_outcome_unknown', write_may_have_applied: true });
    expect((r as { note: string }).note).toMatch(/may have been restored/);
    expect((r as { note: string }).note).not.toMatch(/Nothing was restored/);
    expect(journal.dropBefore).not.toHaveBeenCalled();
  });

  it('a thrown error carrying writeMayHaveApplied answers the same', async () => {
    const { opts, journal } = withRestore(async () => {
      throw Object.assign(new Error('POST dropped after send'), { writeMayHaveApplied: true });
    });
    const r = await runUndoApply({ ref: 'cap_1' }, opts);
    expect(r).toMatchObject({ ok: false, error: 'write_outcome_unknown', write_may_have_applied: true });
    expect((r as { note: string }).note).toMatch(/POST dropped after send/);
    expect(journal.dropBefore).not.toHaveBeenCalled();
  });

  it('a plain refusal or throw stays restore_failed with no outcome flag', async () => {
    const refusals = [
      async () => ({ ok: false, error: '422' }),
      async () => ({ ok: false, error: '422', writeMayHaveApplied: false }),
      async () => { throw new Error('422'); },
    ];
    for (const restore of refusals) {
      const r = await runUndoApply({ ref: 'cap_1' }, withRestore(restore).opts);
      expect(r).toMatchObject({ ok: false, error: 'restore_failed' });
      expect(r).not.toHaveProperty('write_may_have_applied');
    }
  });

  // #400: each marker works on a returned result and on a thrown error.
  const failing = (fields: Record<string, unknown>) => [
    async () => ({ ok: false, error: 'boom', ...fields }),
    async () => { throw Object.assign(new Error('boom'), fields); },
  ];
  type Failure = { error: string; note: string } & Record<string, unknown>;
  const run = async (fields: Record<string, unknown>) => {
    const out: Failure[] = [];
    for (const restore of failing(fields)) {
      const { opts, journal } = withRestore(restore);
      out.push((await runUndoApply({ ref: 'cap_1' }, opts)) as unknown as Failure);
      expect(journal.dropBefore).not.toHaveBeenCalled();
    }
    return out;
  };

  it('a write that was never sent says so, and does not blame the provider', async () => {
    for (const r of await run({ nothingWritten: true, reason: 'rate_limited' })) {
      expect(r).toMatchObject({ ok: false, error: 'write_not_sent: rate_limited', reason: 'rate_limited', nothing_written: true });
      expect(r.note).toMatch(/was not sent/);
      expect(r.note).not.toMatch(/refused/);
    }
  });

  it('a not-sent failure with no usable reason falls back to the error text', async () => {
    for (const reason of [undefined, '', 7]) {
      for (const r of await run({ nothingWritten: true, reason })) {
        expect(r.error).toMatch(/^write_not_sent: .*boom$/);
      }
    }
  });

  it('reached_upstream is passed on only when the restore set it to true', async () => {
    for (const r of await run({ writeMayHaveApplied: true, reachedUpstream: true })) {
      expect(r).toMatchObject({ error: 'write_outcome_unknown', reached_upstream: true });
    }
    for (const reachedUpstream of [undefined, false, 'yes']) {
      for (const r of await run({ writeMayHaveApplied: true, reachedUpstream })) {
        expect(r).not.toHaveProperty('reached_upstream');
      }
    }
  });

  it('a hint reaches the caller in the answer and in its note', async () => {
    const hint = 'get_item on 42';
    for (const marker of ['writeMayHaveApplied', 'nothingWritten']) {
      for (const r of await run({ [marker]: true, hint })) {
        expect(r.hint).toBe(hint);
        expect(r.note).toContain(hint);
      }
    }
    for (const r of await run({ hint })) {
      expect(r.error).toBe('restore_failed');
      expect(r.note).toContain(hint);
    }
  });

  it('unknown wins over not sent, so a contradiction never invites a second restore', async () => {
    for (const r of await run({ writeMayHaveApplied: true, nothingWritten: true, reason: 'x' })) {
      expect(r.error).toBe('write_outcome_unknown');
      expect(r).not.toHaveProperty('nothing_written');
    }
  });

  it('only a literal true marks a write as not sent', async () => {
    for (const r of await run({ nothingWritten: 'true' })) expect(r.error).toBe('restore_failed');
  });
});

describe('a restore of several parts that stopped part way', () => {
  const REFUSED = { name: 'Task B', reason: 'no access' };
  const LOST = { name: 'Task C', reason: 'no answer', mayBeDone: true };
  const REST = { tasks: ['B'] };

  type Partly = Record<string, unknown> & { note: string };
  async function runParts(partial: Record<string, unknown>, over: { ok?: boolean; fidelity?: 'full' | 'recreated'; capture?: unknown } = {}) {
    const journal = {
      loadBefore: vi.fn(async () => ({ entity: 'move', original_id: 'P1', connection: 'eu', before: { tasks: ['A', 'B', 'C'] } }) as never),
      dropBefore: vi.fn(async () => {}),
      captureBefore: vi.fn(async (): Promise<{ ref: string } | null> => ({ ref: 'cap_rest' })),
    };
    if (over.capture !== undefined) journal.captureBefore = over.capture as never;
    const r = await runUndoApply({ ref: 'cap_1' }, {
      env: {},
      journal,
      specs: { move: { resource: 'task move', fidelity: over.fidelity ?? 'full', restore: async () => ({ ok: over.ok ?? true, partial } as never) } },
      pin: (e) => e,
    });
    return { r: r as unknown as Partly, journal };
  }

  it('says how much is back and names the rest, never a plain success', async () => {
    const { r, journal } = await runParts({ restoredCount: 1, total: 3, notRestored: [REFUSED, LOST] });
    expect(r).toMatchObject({
      ok: false,
      error: 'partially_restored',
      partially_restored: true,
      restored_count: 1,
      total: 3,
      not_restored: [REFUSED, { name: 'Task C', reason: 'no answer', may_be_done: true }],
    });
    expect(r.note).toMatch(/1 of 3/);
    expect(r.note).not.toMatch(/to its saved values/);
    expect(journal.dropBefore).not.toHaveBeenCalled();
  });

  it('saves a new copy of just the rest, on the same connection, and returns its ref', async () => {
    const { r, journal } = await runParts({ restoredCount: 1, total: 3, notRestored: [REFUSED, LOST], remaining: REST });
    expect(journal.captureBefore).toHaveBeenCalledWith({ entity: 'move', originalId: 'P1', before: REST, connection: 'eu' });
    expect(r.remaining_ref).toBe('cap_rest');
  });

  it('gives no ref when the rest could not be saved', async () => {
    const failures = [async () => null, async () => { throw new Error('disk full'); }];
    for (const capture of failures) {
      const { r } = await runParts({ restoredCount: 1, total: 2, notRestored: [REFUSED], remaining: REST }, { capture });
      expect(r.error).toBe('partially_restored');
      expect(r).not.toHaveProperty('remaining_ref');
    }
  });

  it('saves nothing when a second run could repeat a write: only lost answers, or a recreate', async () => {
    const lostOnly = await runParts({ restoredCount: 1, total: 2, notRestored: [LOST], remaining: REST });
    const recreate = await runParts({ restoredCount: 1, total: 2, notRestored: [REFUSED], remaining: REST }, { fidelity: 'recreated' });
    for (const { r, journal } of [lostOnly, recreate]) {
      expect(r.error).toBe('partially_restored');
      expect(journal.captureBefore).not.toHaveBeenCalled();
      expect(r).not.toHaveProperty('remaining_ref');
    }
  });

  it('works with a journal that cannot save', async () => {
    const { r } = await runParts({ restoredCount: 1, total: 2, notRestored: [REFUSED], remaining: REST }, { capture: null });
    expect(r.error).toBe('partially_restored');
    expect(r).not.toHaveProperty('remaining_ref');
  });

  it('with no part back is a refusal, or unknown when an answer was lost, whatever ok says', async () => {
    for (const ok of [true, false]) {
      const refused = await runParts({ restoredCount: 0, total: 1, notRestored: [REFUSED], remaining: REST }, { ok });
      expect(refused.r.error).toBe('restore_failed');
      expect(refused.r.note).toContain('Task B (no access)');
      const lost = await runParts({ restoredCount: 0, total: 2, notRestored: [REFUSED, LOST], remaining: REST }, { ok });
      expect(lost.r).toMatchObject({ error: 'write_outcome_unknown', write_may_have_applied: true });
      expect(lost.journal.captureBefore).not.toHaveBeenCalled();
      expect(lost.journal.dropBefore).not.toHaveBeenCalled();
    }
  });

  it('with every part back is a plain success', async () => {
    const { r, journal } = await runParts({ restoredCount: 3, total: 3, notRestored: [] });
    expect(r).toMatchObject({ ok: true, fidelity: 'full' });
    expect(r).not.toHaveProperty('partially_restored');
    expect(journal.dropBefore).toHaveBeenCalledWith('cap_1');
  });

  it('counts a part missing from the list as not back', async () => {
    const { r } = await runParts({ restoredCount: 2, total: 3, notRestored: [] });
    expect(r).toMatchObject({ ok: false, error: 'partially_restored', restored_count: 2, total: 3 });
  });
});
