/**
 * A binary the main walk could not get text from. A failure that may pass is
 * queued and tried again, like a failed text download. A document the platform
 * cannot read is left to the app, as before: Dropbox sends such a PDF to its
 * own OCR, and would not if it were queued here.
 */
import { describe, expect, it } from 'vitest';
import { indexActorFiles } from '../src/index';
import { rig } from './helpers/setup';

/** As the platform's wrapper throws it: the status is only in the message. */
const refused = (status: number, detail: string) =>
  new Error(`env.SPRIGR.files.extract failed: ${status} ${detail} (callRef 0a1b2c)`);

async function walkOnePdf(failure: { extract?: Error; download?: number }) {
  const r = await rig('dropbox');
  r.src.put({ id: 'p', name: 'p.pdf', mime: 'application/pdf', perms: [] });
  r.src.binary.set('p', new TextEncoder().encode('pdf text'));
  const files = r.fp.env.SPRIGR!.files!;
  const extract = files.extract!.bind(files);
  if (failure.extract) {
    files.extract = async () => {
      throw failure.extract;
    };
  }
  const adapter = failure.download
    ? { ...r.adapter, downloadBinary: async () => new Response('no', { status: failure.download! }) }
    : r.adapter;
  const first = await indexActorFiles(adapter, r.store, r.fp.env, r.scope, { contentFillBudgetMs: 0 });
  files.extract = extract;
  await indexActorFiles(r.adapter, r.store, r.fp.env, r.scope);
  return { queued: first.contentDeferred ?? 0, content: [...r.fp.acl.values()][0]!.content };
}

describe('a binary the main walk got no text from', () => {
  it.each([
    ['a platform 503', { extract: refused(503, 'unavailable') }],
    ['a call that never landed', { extract: new Error('fetch failed') }],
    ['a download answered 500', { download: 500 }],
    ['a download answered 429', { download: 429 }],
  ])('%s: queued, and filled by the next pass', async (_what, failure) => {
    expect(await walkOnePdf(failure)).toEqual({ queued: 1, content: 'pdf text' });
  });

  it.each([
    ['a document the platform cannot read', { extract: refused(422, 'extraction failed') }],
    ['a file that is gone', { download: 404 }],
  ])('%s: not queued', async (_what, failure) => {
    expect(await walkOnePdf(failure)).toEqual({ queued: 0, content: '' });
  });
});
