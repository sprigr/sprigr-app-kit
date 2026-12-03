/**
 * Read a response body into memory under a byte cap that holds while reading
 * (sprigr/sprigr-app-kit#290). `res.arrayBuffer()` buffers the whole body
 * before any size check, so a body with no Content-Length, or one that
 * understates it, could exhaust the isolate's memory before the cap applied.
 */

/** A body over the cap. `declared` is the Content-Length when that alone refused it, else null. */
export class BodyTooLargeError extends Error {
  readonly code = 'body_too_large' as const;
  readonly declared: number | null;
  readonly maxBytes: number;

  constructor(declared: number | null, maxBytes: number) {
    super(
      declared !== null
        ? `body is ${declared} bytes, over the ${maxBytes}-byte cap`
        : `body is over the ${maxBytes}-byte cap`,
    );
    this.name = 'BodyTooLargeError';
    this.declared = declared;
    this.maxBytes = maxBytes;
  }
}

/**
 * Read `source` into one Uint8Array of at most `maxBytes` bytes.
 *
 * A Response whose Content-Length is over the cap is refused before any read.
 * Otherwise the body is read chunk by chunk and refused at the first chunk
 * that takes it past the cap. Either way the source is cancelled before
 * BodyTooLargeError is thrown, so nothing keeps reading. A null source or a
 * body-less response reads as empty.
 */
export async function readBodyCapped(
  source: Response | ReadableStream<Uint8Array> | null | undefined,
  maxBytes: number,
): Promise<Uint8Array> {
  let stream: ReadableStream<Uint8Array> | null = null;
  if (source instanceof Response) {
    stream = source.body;
    const header = source.headers.get('content-length');
    const declared = header === null ? Number.NaN : Number(header);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await stream?.cancel().catch(() => {});
      throw new BodyTooLargeError(declared, maxBytes);
    }
  } else if (source) {
    stream = source;
  }
  if (!stream) return new Uint8Array(0);

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLargeError(null, maxBytes);
    }
    chunks.push(value);
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
