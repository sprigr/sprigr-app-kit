/**
 * #247: the env.SPRIGR namespaces type the keys the platform reads. A wrong
 * key is dropped on the wire, so these assert the compiler refuses it.
 */
import { describe, expectTypeOf, it } from 'vitest';
import type { SprigrHostApis, SprigrSchedulesApi } from '../src/index';

declare const sprigr: SprigrHostApis;

describe('SprigrHostApis', () => {
  it('exposes the namespaces the wrapper serves, without the retired fulfillment_services', () => {
    expectTypeOf<keyof SprigrHostApis>().toEqualTypeOf<
      'usage' | 'acl' | 'connect' | 'integrations' | 'run_workflow' | 'browser' | 'schedules' | 'store' | 'collections' | 'ftp'
    >();
  });

  it('collections take snake_case keys and the real merge policies', () => {
    sprigr.collections.query({ collection: 'c', hits_per_page: 10, sort_by: 'name' });
    sprigr.collections.ingest({ collection: 'c', records: [], merge_policy: 'conflict_hold' });
    sprigr.collections.clear({ collection: 'c', cursor: null, max_records: 500 });
    // @ts-expect-error camelCase is dropped by the route
    sprigr.collections.query({ collection: 'c', hitsPerPage: 10 });
    // @ts-expect-error source_priority is not a policy yet
    sprigr.collections.ingest({ collection: 'c', records: [], merge_policy: 'source_priority' });
  });

  it('collections take what the platform added since: prune, sums, list fields, dry runs and history pages', () => {
    sprigr.collections.prune({ collection: 'c', field: 'run_id', keep: ['r2'], cursor: null, max_records: 500 });
    // @ts-expect-error keep is required: without it the route refuses the call
    sprigr.collections.prune({ collection: 'c', field: 'run_id' });
    sprigr.collections.query({ collection: 'c', aggregations: [{ name: 'total', op: 'sum', field: 'amount', group_by: 'status' }, { name: 'n', op: 'count' }] });
    // @ts-expect-error the route refuses a sum with no field
    sprigr.collections.query({ collection: 'c', aggregations: [{ name: 'total', op: 'sum' }] });
    // @ts-expect-error the route refuses a count with a field
    sprigr.collections.query({ collection: 'c', aggregations: [{ name: 'n', op: 'count', field: 'amount' }] });
    sprigr.collections.define({
      scope: 'company', name_suffix: 's', description: 'd', key: { strategy: 'natural', fields: ['id'] },
      fields: [{ name: 'id' }, { name: 'tags', type: 'list', items: 'string', facet: true }],
    });
    sprigr.collections.ingest({ collection: 'c', records: [], dry_run: true });
    sprigr.collections.history({ collection: 'c', limit: 50, page: 2 });
  });

  it('schedules is the API typed beside its own request and results', () => {
    expectTypeOf(sprigr.schedules).toEqualTypeOf<SprigrSchedulesApi>();
  });

  it('usage.report takes a string dedupId only', () => {
    sprigr.usage.report({ billedTokens: 10, dedupId: 'render_1' });
    // @ts-expect-error null is refused by the route
    sprigr.usage.report({ billedTokens: 10, dedupId: null });
  });

  it('store values are strings, get resolves null for a miss, and a call can be cut short', () => {
    expectTypeOf(sprigr.store.get('k')).resolves.toEqualTypeOf<string | null>();
    expectTypeOf(sprigr.store.list()).resolves.toEqualTypeOf<string[]>();
    // @ts-expect-error the store holds strings only
    sprigr.store.put('k', { a: 1 });
    sprigr.store.get('k', { timeoutMs: 2000, signal: new AbortController().signal });
    sprigr.store.put('k', 'v', { ttlSeconds: 60, timeoutMs: 2000 });
  });

  it('ftp and connect use the wire spellings', () => {
    sprigr.ftp.upload({ host: 'h', protocol: 'ftps', username: 'u', password: 'p', filename: 'f', content_base64: 'YQ==' });
    // @ts-expect-error sftp is not supported
    sprigr.ftp.upload({ host: 'h', protocol: 'sftp', username: 'u', password: 'p', filename: 'f', content_base64: 'YQ==' });
    sprigr.connect.complete({ viewer_token: 'v', bind: { kind: 'agent', agent_id: 'a' }, account: { email: 'e' } });
    // @ts-expect-error an agent bind needs agent_id
    sprigr.connect.complete({ viewer_token: 'v', bind: { kind: 'agent', agentId: 'a' }, account: { email: 'e' } });
    sprigr.connect.restored('u:1');
    sprigr.connect.checkAgentBind('agt', 'e', { recheck: true });
  });

  it('run_workflow resolves a result instead of throwing', () => {
    expectTypeOf(sprigr.run_workflow('wf', { timeout_ms: 500 })).resolves.toHaveProperty('ok');
    expectTypeOf(sprigr.run_workflow('wf')).resolves.toHaveProperty('timedOut');
  });

  it('run_workflow status is a word on a 2xx and the HTTP status on a refusal', () => {
    type Result = Awaited<ReturnType<typeof sprigr.run_workflow>>;
    expectTypeOf<Result['status']>().toEqualTypeOf<string | number | undefined>();
    expectTypeOf<Result['detail']>().toEqualTypeOf<string | undefined>();
  });

  it('collections.define has no acl.company_fields, which the route refuses from an app', () => {
    type Acl = NonNullable<Parameters<typeof sprigr.collections.define>[0]['acl']>;
    expectTypeOf<Acl>().toHaveProperty('user_fields');
    // Not a ts-expect-error: vitest's typecheck does not fail an unused one.
    expectTypeOf<Acl>().not.toHaveProperty('company_fields');
  });

  it('every store call can hand over its call ref', () => {
    const onCallRef = (ref: string) => { void ref; };
    sprigr.store.get('k', { onCallRef });
    sprigr.store.put('k', 'v', { onCallRef });
    sprigr.store.delete('k', { onCallRef });
    sprigr.store.list({ onCallRef });
  });
});
