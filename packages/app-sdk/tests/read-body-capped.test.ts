/**
 * readBodyCapped (sprigr/sprigr-app-kit#290): read a provider body into memory
 * under a byte cap that holds while reading. Apps had five copies of this; the
 * cap must refuse a declared length up front and stop at the first chunk past
 * it otherwise, cancelling the source either way so nothing keeps reading.
 */
import { describe, expect, it } from 'vitest';
import { BodyTooLargeError, readBodyCapped } from '../src/index';

function countingStream(chunks: Uint8Array[] | { size: number; count: number }) {
  const seen = { pulls: 0, cancelled: false };
  const list = Array.isArray(chunks) ? chunks : Array.from({ length: chunks.count }, () => new Uint8Array(chunks.size));
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(ctrl) {
        const next = list[seen.pulls];
        seen.pulls += 1;
        if (next) ctrl.enqueue(next);
        else ctrl.close();
      },
      cancel() {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, seen };
}

async function refusedWith(p: Promise<unknown>): Promise<BodyTooLargeError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof BodyTooLargeError) return err;
    throw err;
  }
  throw new Error('expected a BodyTooLargeError, got a result');
}

describe('readBodyCapped', () => {
  it('refuses a declared length over the cap before reading, and cancels the source', async () => {
    const { stream, seen } = countingStream({ size: 1024, count: 64 });
    const err = await refusedWith(readBodyCapped(new Response(stream, { headers: { 'content-length': '5000' } }), 1500));
    expect(err.declared).toBe(5000);
    expect(err.maxBytes).toBe(1500);
    expect(seen.pulls).toBe(0);
    expect(seen.cancelled).toBe(true);
  });

  it('stops at the first chunk past the cap when no length is declared, and cancels the source', async () => {
    const { stream, seen } = countingStream({ size: 1024, count: 64 });
    const err = await refusedWith(readBodyCapped(stream, 1500));
    expect(err.declared).toBeNull();
    expect(err.maxBytes).toBe(1500);
    expect(seen.pulls).toBe(2);
    expect(seen.cancelled).toBe(true);
  });

  it('caps a response whose Content-Length understates the body', async () => {
    const { stream, seen } = countingStream({ size: 1024, count: 64 });
    const err = await refusedWith(readBodyCapped(new Response(stream, { headers: { 'content-length': '100' } }), 1500));
    expect(err.maxBytes).toBe(1500);
    expect(seen.pulls).toBeLessThan(5);
    expect(seen.cancelled).toBe(true);
  });

  it('returns the exact bytes of a body at the cap, across chunks', async () => {
    const { stream } = countingStream([
      new Uint8Array([1, 2, 3, 4]),
      new Uint8Array([5, 6, 7, 8]),
      new Uint8Array([9, 10, 11, 12]),
    ]);
    expect(Array.from(await readBodyCapped(stream, 12))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(Array.from(await readBodyCapped(new Response(new Uint8Array([7, 8, 9])), 3))).toEqual([7, 8, 9]);
  });

  it('reads a null source or a body-less response as empty', async () => {
    expect((await readBodyCapped(null, 10)).byteLength).toBe(0);
    expect((await readBodyCapped(new Response(null), 10)).byteLength).toBe(0);
  });
});
