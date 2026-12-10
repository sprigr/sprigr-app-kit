import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { collectionTaskStatus, waitForCollectionTask } from '../src/index';

// sprigr/sprigr-app-kit#358: wait on a queued collections ingest.

const BASE = 'https://staging-webhooks.sprigr.com';
const TOKEN = 'inst_abc.c2lnbmF0dXJl';
const T0 = Date.UTC(2026, 11, 10, 0, 0, 0);

interface Reply {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

let calls: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown; at: number }> = [];
let replies: Reply[] = [];
let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  calls = [];
  replies = [];
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
      at: Date.now(),
    });
    // The last reply repeats once the queue is down to it.
    const r = replies.length > 1 ? replies.shift()! : replies[0];
    return new Response(JSON.stringify(r.body), {
      status: r.status,
      headers: { 'content-type': 'application/json', ...(r.headers ?? {}) },
    });
  }) as typeof globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
});

const env = (over: Record<string, unknown> = {}) => ({
  SPRIGR_PLATFORM_BASE: BASE,
  SPRIGR_INSTALL_TOKEN: TOKEN,
  INSTALL_ID: 'inst_abc',
  ...over,
});

const args = { collection: 'orders', task_id: 'task_42' };
const published = { status: 200, body: { collection: 'orders', task_id: 'task_42', status: 'published' } };
const pending = { status: 200, body: { collection: 'orders', task_id: 'task_42', status: 'pending', queue_lag_seconds: 3 } };
const failed = {
  status: 200,
  body: { collection: 'orders', task_id: 'task_42', status: 'failed', error: 'document too large' },
};

describe('collectionTaskStatus', () => {
  it('posts { collection, task_id } to the task_status op with the install bearer', async () => {
    replies = [published];
    await collectionTaskStatus(env(), args);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BASE}/internal/wfp/collections/task_status`);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0].body).toEqual({ collection: 'orders', task_id: 'task_42' });
  });

  it.each([
    ['published', published],
    ['failed with its error', failed],
    ['pending with queue_lag_seconds', pending],
  ])('returns %s unchanged', async (_name, reply) => {
    replies = [reply];
    expect(await collectionTaskStatus(env(), args)).toEqual(reply.body);
  });

  it('throws on a 404 with the installTokenPost error shape', async () => {
    replies = [{ status: 404, body: { error: 'collection_not_found' } }];
    const err = (await collectionTaskStatus(env(), args).catch((e) => e)) as Error & { status: number; error: string };
    expect(err.message).toBe('collections.task_status failed: 404 collection_not_found');
    expect(err.status).toBe(404);
    expect(err.error).toBe('collection_not_found');
  });

  it('throws the describeMissingBridge text and sends nothing when the bridge is unbound', async () => {
    replies = [published];
    await expect(collectionTaskStatus(env({ SPRIGR_INSTALL_TOKEN: undefined }), args)).rejects.toThrow(
      'no_emit_path (SPRIGR unbound, SPRIGR_PLATFORM_BASE=set, SPRIGR_INSTALL_TOKEN=unset)',
    );
    expect(calls).toHaveLength(0);
  });

  it('throws on an empty task_id or collection before any fetch', async () => {
    replies = [published];
    await expect(collectionTaskStatus(env(), { collection: 'orders', task_id: '' })).rejects.toThrow(
      'task_id must be a non-empty string',
    );
    await expect(collectionTaskStatus(env(), { collection: '  ', task_id: 'task_42' })).rejects.toThrow(
      'collection must be a non-empty string',
    );
    expect(calls).toHaveLength(0);
  });
});

describe('waitForCollectionTask', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });

  it('polls through pending and returns the published reply', async () => {
    replies = [pending, pending, published];
    const p = waitForCollectionTask(env(), { ...args, timeoutMs: 20_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await p).toEqual(published.body);
    expect(calls.map((c) => c.at - T0)).toEqual([0, 2_000, 4_000]);
  });

  it('returns the failed reply with its error', async () => {
    replies = [pending, failed];
    const p = waitForCollectionTask(env(), { ...args, timeoutMs: 20_000, intervalMs: 1_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await p).toEqual(failed.body);
    expect(calls).toHaveLength(2);
  });

  it('returns pending with timed_out at the deadline and never throws on pending', async () => {
    replies = [pending];
    const p = waitForCollectionTask(env(), { ...args, timeoutMs: 5_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await p).toEqual({ collection: 'orders', task_id: 'task_42', status: 'pending', timed_out: true });
    expect(calls.map((c) => c.at - T0)).toEqual([0, 2_000, 4_000]);
  });

  it('caps the wait at 60 s and floors the interval at 500 ms', async () => {
    replies = [pending];
    const p = waitForCollectionTask(env(), { ...args, timeoutMs: 600_000, intervalMs: 10 });
    await vi.advanceTimersByTimeAsync(70_000);
    expect(await p).toMatchObject({ status: 'pending', timed_out: true });
    expect(calls).toHaveLength(120);
    expect(calls[1].at - calls[0].at).toBe(500);
    expect(calls[calls.length - 1].at - T0).toBeLessThan(60_000);
  });

  it('waits out a 503 Retry-After and keeps polling', async () => {
    replies = [
      { status: 503, body: { error: 'task_status_unavailable', retryable: true }, headers: { 'retry-after': '5' } },
      published,
    ];
    const p = waitForCollectionTask(env(), { ...args, timeoutMs: 20_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await p).toEqual(published.body);
    expect(calls.map((c) => c.at - T0)).toEqual([0, 5_000]);
  });

  it('caps a 503 Retry-After by the time left', async () => {
    replies = [{ status: 503, body: { error: 'task_status_unavailable' }, headers: { 'retry-after': '30' } }];
    const p = waitForCollectionTask(env(), { ...args, timeoutMs: 3_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await p).toMatchObject({ status: 'pending', timed_out: true });
    expect(calls).toHaveLength(1);
  });

  it('throws a 404 at once without polling again', async () => {
    replies = [{ status: 404, body: { error: 'collection_not_found' } }];
    const p = waitForCollectionTask(env(), { ...args, timeoutMs: 20_000 }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    const err = (await p) as Error & { status: number };
    expect(err.status).toBe(404);
    expect(calls).toHaveLength(1);
  });

  it('stops when the signal aborts', async () => {
    replies = [pending];
    const ac = new AbortController();
    const p = waitForCollectionTask(env(), { ...args, timeoutMs: 20_000, signal: ac.signal }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    ac.abort(new Error('caller gave up'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(((await p) as Error).message).toBe('caller gave up');
    expect(calls).toHaveLength(1);
  });

  it('throws on a missing timeoutMs or an empty task_id before any fetch', async () => {
    replies = [published];
    await expect(
      waitForCollectionTask(env(), { ...args, timeoutMs: undefined as unknown as number }),
    ).rejects.toThrow('timeoutMs must be a positive number');
    await expect(waitForCollectionTask(env(), { ...args, task_id: '', timeoutMs: 1_000 })).rejects.toThrow(
      'task_id must be a non-empty string',
    );
    expect(calls).toHaveLength(0);
  });
});
