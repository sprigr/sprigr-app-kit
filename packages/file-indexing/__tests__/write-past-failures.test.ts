/** How far one batch is split, and what it sets aside. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writePastFailures } from '../src/write-past-failures';

const records = Array.from({ length: 1000 }, (_, i) => ({ objectID: `r${i}` }));

/** An index that answers a write holding any of `bad` with a 502. */
function index(bad: (id: string) => boolean) {
  const owed = new Set<string>();
  const calls: number[] = [];
  const pass = (batch = records) =>
    writePastFailures(batch, {
      write: async (b) => {
        calls.push(b.length);
        if (b.some((r) => bad(r.objectID))) throw new Error('import failed: 502');
        return { updated: b.length, skippedMissing: 0 };
      },
      owed: new Set(owed),
      owe: async (id) => void owed.add(id),
      landed: true,
      remainingMs: () => 60_000,
      label: '[t]',
    });
  return { owed, calls, pass };
}

beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe('writePastFailures', () => {
  it('stops after one split and owes nothing when the index goes down after an earlier batch landed', async () => {
    const { owed, calls, pass } = index(() => true);
    await expect(pass()).rejects.toThrow(/502/);
    expect(calls).toHaveLength(11);
    expect(owed.size).toBe(0);
  });

  it('stops trying once more than five records have failed', async () => {
    const { owed, calls, pass } = index((id) => Number(id.slice(1)) < 20);
    await expect(pass(records.slice(0, 100))).rejects.toThrow(/502/);
    expect(calls).toHaveLength(1 + 10 + 6);
    expect(owed.size).toBe(5);
  });

  it('gets through twenty failing records close together over later passes', async () => {
    const { owed, pass } = index((id) => Number(id.slice(1)) < 100 && Number(id.slice(1)) % 5 === 0);
    for (let i = 0; i < 3; i++) await expect(pass()).rejects.toThrow(/502/);
    await expect(pass()).resolves.toMatchObject({ updated: 980 });
    expect(owed.size).toBe(20);
  });
});
