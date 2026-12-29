/**
 * A binary the main walk could not get text from is left to the app, whatever
 * the reason, when the adapter says the app reads it (`readsFailedBinary`).
 * Dropbox reads such a PDF with its own OCR, but only when it was handed to
 * downloadBinary, was imported without text and has no pending row, so a
 * queued retry here would take the file away from it for good. Every other
 * binary: main-walk-failed-binary.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { indexActorFiles, type IndexedFileObject } from '../src/index';
import { rig } from './helpers/setup';

/** As the platform's wrapper throws it: the status is only in the message. */
const refused = (status: number, detail: string) =>
  new Error(`env.SPRIGR.files.extract failed: ${status} ${detail} (callRef 0a1b2c)`);

async function walkOnePdf(failure: { extract?: Error; download?: number }) {
  const r = await rig('dropbox');
  r.src.put({ id: 'a', name: 'a.pdf', mime: 'application/pdf', perms: [] });
  r.src.put({ id: 'b', name: 'b.txt', mime: 'text/plain', content: 'body b', perms: [] });
  r.src.binary.set('a', new TextEncoder().encode('pdf text'));
  if (failure.extract) {
    r.fp.env.SPRIGR!.files!.extract = async () => {
      throw failure.extract;
    };
  }
  let handedOver = 0;
  const adapter = {
    ...r.adapter,
    readsFailedBinary: (o: IndexedFileObject) => o.name === 'a.pdf',
    downloadBinary: async (...args: Parameters<NonNullable<typeof r.adapter.downloadBinary>>) => {
      handedOver++;
      return failure.download ? new Response('no', { status: failure.download }) : r.adapter.downloadBinary!(...args);
    },
  };
  await indexActorFiles(adapter, r.store, r.fp.env, r.scope);
  const rows = [...r.fp.acl.values()];
  const pdf = rows.find((o) => o.name === 'a.pdf')!;
  return {
    handedOver,
    content: pdf.content,
    pending: await r.store.listPendingExtractionsFor([String(pdf.objectID)]),
    other: rows.find((o) => o.name === 'b.txt')!.content,
  };
}

it('a file the app does not read itself is queued beside one it does', async () => {
  const r = await rig('dropbox');
  r.src.put({ id: 'a', name: 'a.pdf', mime: 'application/pdf', perms: [] });
  r.src.put({ id: 'w', name: 'w.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', perms: [] });
  const adapter = {
    ...r.adapter,
    readsFailedBinary: (o: IndexedFileObject) => o.name === 'a.pdf',
    downloadBinary: async () => new Response('no', { status: 500 }),
  };
  await indexActorFiles(adapter, r.store, r.fp.env, r.scope);
  const rows = [...r.fp.acl.values()];
  const pending = await r.store.listPendingExtractionsFor(rows.map((o) => String(o.objectID)));
  expect(pending.map((p) => p.object_id)).toEqual([rows.find((o) => o.name === 'w.docx')!.objectID]);
});

describe('a binary the main walk got no text from, for an app that reads it itself', () => {
  it.each([
    ['a scan that met a platform 503 first', { extract: refused(503, 'unavailable') }],
    ['a call that never landed', { extract: new Error('fetch failed') }],
    ['a document the platform cannot read', { extract: refused(422, 'extraction failed') }],
    ['a download answered 500', { download: 500 }],
    ['a download answered 429', { download: 429 }],
    ['a file that is gone', { download: 404 }],
  ])("%s: free for the app's own reader at once", async (_what, failure) => {
    expect(await walkOnePdf(failure)).toEqual({ handedOver: 1, content: '', pending: [], other: 'body b' });
  });
});
