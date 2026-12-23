import { describe, expect, it } from 'vitest';
import { ORDER_SOURCE_OPS } from '../src/contract';
import { checkAdapterManifest } from '../src/manifest';
import { formatReport } from '../src/report';
import { providerManifest } from './fixtures';

function failed(report: { checks: { name: string; ok: boolean }[] }): string[] {
  return report.checks.filter((c) => !c.ok).map((c) => c.name);
}

describe('checkAdapterManifest', () => {
  it('passes a conforming provider manifest', () => {
    const report = checkAdapterManifest(providerManifest(), 'fulfilment_provider');
    expect(failed(report), formatReport(report)).toEqual([]);
  });

  it('fails a tool name that does not carry the slug prefix', () => {
    const m = providerManifest();
    (m.cross_tenant_tools as { tool_name: string }[])[2]!.tool_name = 'push_order';
    (m.tools as { name: string }[])[2]!.name = 'push_order';
    // The two halves agree, so the tool IS declared; only the naming rule breaks.
    expect(failed(checkAdapterManifest(m, 'fulfilment_provider'))).toEqual(['provides.push_order.tool_name']);
  });

  it('fails a provides tag whose tool is missing from tools[]', () => {
    const m = providerManifest();
    m.tools = (m.tools as { name: string }[]).filter((t) => t.name !== 'tiny_wh_push_order');
    const report = checkAdapterManifest(m, 'fulfilment_provider');
    expect(failed(report)).toEqual(['provides.push_order.in_tools']);
  });

  it('fails a provides tag pinned at the wrong version', () => {
    const m = providerManifest();
    (m.cross_tenant_tools as { provides: { version: string } }[])[0]!.provides.version = '1.1.0';
    expect(failed(checkAdapterManifest(m, 'fulfilment_provider'))).toEqual(['provides.describe.version']);
  });

  // An op added after 1.0.0 cannot honestly be pinned 1.0.0, so it may carry
  // the version that introduced it (or a later 1.x). Never an earlier one,
  // and the 1.0.0 ops keep their exact pin (the test above).
  function withUpdateShipTo(version: string): Record<string, unknown> {
    const m = providerManifest();
    (m.tools as Record<string, unknown>[]).push({
      name: 'tiny_wh_update_ship_to',
      handler: 'src/handlers/provider.ts',
      effects: 'write',
    });
    (m.cross_tenant_tools as Record<string, unknown>[]).push({
      tool_name: 'tiny_wh_update_ship_to',
      resource_type: 'fulfilment',
      action: 'write',
      description: 'op update_ship_to',
      input_schema: { type: 'object', properties: {} },
      provides: { interface: 'fulfilment-hub/fulfilment_provider', op: 'update_ship_to', version },
    });
    (m.events as { emits: Record<string, unknown>[] }).emits.push(
      { name: 'provider.order.address_updated', scope: 'per_install' },
      { name: 'provider.order.address_update_refused', scope: 'per_install' },
    );
    return m;
  }

  it('accepts update_ship_to pinned at 1.4.0 (when it was added), a later 1.x, or 1.0.0', () => {
    for (const v of ['1.4.0', '1.5.2', '1.0.0']) {
      expect(failed(checkAdapterManifest(withUpdateShipTo(v), 'fulfilment_provider')), v).toEqual([]);
    }
  });

  it('fails update_ship_to pinned before it existed, or outside 1.x', () => {
    for (const v of ['1.3.0', '2.0.0', '1.4', 'latest']) {
      expect(failed(checkAdapterManifest(withUpdateShipTo(v), 'fulfilment_provider')), v).toEqual([
        'provides.update_ship_to.version',
      ]);
    }
  });

  // create_inbound (1.5.0) follows the same rules as update_ship_to: pinned at
  // 1.5.0 or later, and claiming it requires the two answer events (but not
  // `received`, which arrives later and answers nothing).
  function withCreateInbound(version: string, emits: string[]): Record<string, unknown> {
    const m = providerManifest();
    (m.tools as Record<string, unknown>[]).push({
      name: 'tiny_wh_create_inbound',
      handler: 'src/handlers/provider.ts',
      effects: 'write',
    });
    (m.cross_tenant_tools as Record<string, unknown>[]).push({
      tool_name: 'tiny_wh_create_inbound',
      resource_type: 'fulfilment',
      action: 'write',
      description: 'op create_inbound',
      input_schema: { type: 'object', properties: {} },
      provides: { interface: 'fulfilment-hub/fulfilment_provider', op: 'create_inbound', version },
    });
    (m.events as { emits: Record<string, unknown>[] }).emits.push(
      ...emits.map((name) => ({ name, scope: 'per_install' })),
    );
    return m;
  }
  const INBOUND_EMITS = ['provider.inbound.accepted', 'provider.inbound.refused', 'provider.inbound.received'];

  it('accepts create_inbound pinned at 1.5.0 or later with its events declared', () => {
    for (const v of ['1.5.0', '1.6.1', '1.0.0']) {
      const report = checkAdapterManifest(withCreateInbound(v, INBOUND_EMITS), 'fulfilment_provider');
      expect(failed(report), `${v}\n${formatReport(report)}`).toEqual([]);
    }
    // `received` is not required by the op.
    const m = withCreateInbound('1.5.0', ['provider.inbound.accepted', 'provider.inbound.refused']);
    expect(failed(checkAdapterManifest(m, 'fulfilment_provider'))).toEqual([]);
  });

  it('fails create_inbound pinned before it existed', () => {
    for (const v of ['1.4.0', '2.0.0']) {
      expect(failed(checkAdapterManifest(withCreateInbound(v, INBOUND_EMITS), 'fulfilment_provider')), v).toEqual([
        'provides.create_inbound.version',
      ]);
    }
  });

  it('fails create_inbound claimed without its answer events', () => {
    const m = withCreateInbound('1.5.0', ['provider.inbound.accepted']);
    expect(failed(checkAdapterManifest(m, 'fulfilment_provider'))).toEqual(['events.required_emits_declared']);
  });

  // cancel_inbound (1.7.0, decision 0397) and amend_inbound (1.8.0) answer
  // synchronously and emit nothing, so claiming one needs no events; neither
  // may be pinned earlier.
  function withInboundOp(op: string, version: string): Record<string, unknown> {
    const m = withCreateInbound('1.6.0', INBOUND_EMITS);
    (m.tools as Record<string, unknown>[]).push({
      name: `tiny_wh_${op}`,
      handler: 'src/handlers/provider.ts',
      effects: 'write',
    });
    (m.cross_tenant_tools as Record<string, unknown>[]).push({
      tool_name: `tiny_wh_${op}`,
      resource_type: 'fulfilment',
      action: 'write',
      description: `op ${op}`,
      input_schema: { type: 'object', properties: {} },
      provides: { interface: 'fulfilment-hub/fulfilment_provider', op, version },
    });
    return m;
  }
  const withCancelInbound = (version: string) => withInboundOp('cancel_inbound', version);

  it('accepts amend_inbound pinned at 1.8.0 or later, with no events of its own (#289)', () => {
    for (const v of ['1.8.0', '1.9.1', '1.0.0']) {
      const report = checkAdapterManifest(withInboundOp('amend_inbound', v), 'fulfilment_provider');
      expect(failed(report), `${v}\n${formatReport(report)}`).toEqual([]);
    }
  });

  it('fails amend_inbound pinned before it existed', () => {
    for (const v of ['1.7.0', '2.0.0']) {
      expect(failed(checkAdapterManifest(withInboundOp('amend_inbound', v), 'fulfilment_provider')), v).toEqual([
        'provides.amend_inbound.version',
      ]);
    }
  });

  it('still passes a 1.7.0 provider that does not claim amend_inbound', () => {
    const report = checkAdapterManifest(withCancelInbound('1.7.0'), 'fulfilment_provider');
    expect(failed(report), formatReport(report)).toEqual([]);
  });

  it('accepts cancel_inbound pinned at 1.7.0 or later, with no events of its own', () => {
    for (const v of ['1.7.0', '1.8.2', '1.0.0']) {
      const report = checkAdapterManifest(withCancelInbound(v), 'fulfilment_provider');
      expect(failed(report), `${v}\n${formatReport(report)}`).toEqual([]);
    }
  });

  it('fails cancel_inbound pinned before it existed', () => {
    for (const v of ['1.6.0', '2.0.0']) {
      expect(failed(checkAdapterManifest(withCancelInbound(v), 'fulfilment_provider')), v).toEqual([
        'provides.cancel_inbound.version',
      ]);
    }
  });

  it('still passes a 1.6.0 provider that does not claim cancel_inbound', () => {
    const report = checkAdapterManifest(withCreateInbound('1.6.0', INBOUND_EMITS), 'fulfilment_provider');
    expect(failed(report), formatReport(report)).toEqual([]);
  });

  // variants_by_sku_prefix (order_source 1.12.0, decision 0397) is a read the
  // hub's parent-SKU check asks; it may not be pinned before it existed.
  const SOURCE_UNCLAIMED = [
    'list_locations', 'register_location', 'get_order', 'accept_request', 'reject_request',
    'mark_shipped', 'hold', 'release', 'cancel', 'split', 'set_stock_level', 'add_note',
  ];
  function sourceManifest(prefixOpVersion?: string): Record<string, unknown> {
    const ops: [string, string][] = [['describe', '1.0.0']];
    if (prefixOpVersion) ops.push(['variants_by_sku_prefix', prefixOpVersion]);
    return {
      metadata: { slug: 'tiny-src' },
      tools: ops.map(([op]) => ({ name: `tiny_src_${op}`, handler: 'src/handlers/source.ts' })),
      cross_tenant_tools: ops.map(([op, version]) => ({
        tool_name: `tiny_src_${op}`,
        resource_type: 'orders',
        action: 'read',
        description: `op ${op}`,
        input_schema: { type: 'object', properties: {} },
        provides: { interface: 'fulfilment-hub/order_source', op, version },
      })),
      events: { emits: [{ name: 'source.order.created' }, { name: 'source.request.submitted' }] },
    };
  }

  it('accepts variants_by_sku_prefix pinned at 1.12.0 or later', () => {
    for (const v of ['1.12.0', '1.13.4']) {
      const report = checkAdapterManifest(sourceManifest(v), 'order_source', { allowUnclaimedOps: SOURCE_UNCLAIMED });
      expect(failed(report), `${v}\n${formatReport(report)}`).toEqual([]);
    }
  });

  it('fails variants_by_sku_prefix pinned before it existed', () => {
    for (const v of ['1.11.0', '2.0.0']) {
      expect(
        failed(checkAdapterManifest(sourceManifest(v), 'order_source', { allowUnclaimedOps: SOURCE_UNCLAIMED })),
        v,
      ).toEqual(['provides.variants_by_sku_prefix.version']);
    }
  });

  it('still passes an order source that does not claim variants_by_sku_prefix', () => {
    const report = checkAdapterManifest(sourceManifest(), 'order_source', { allowUnclaimedOps: SOURCE_UNCLAIMED });
    expect(failed(report), formatReport(report)).toEqual([]);
  });

  // A real order source (the Shopify adapter) pins every op at the hub's
  // current minor, 1.0.0 ops included. The hub accepts ^1.
  const SOURCE_EMITS = ['source.order.created', 'source.request.submitted'];
  function fullSourceManifest(
    pin: (op: string) => unknown,
    claims: (op: string) => boolean = () => true,
  ): Record<string, unknown> {
    const SOURCE_OPS = ORDER_SOURCE_OPS.map((o) => o.name).filter(claims);
    const writes = new Set(ORDER_SOURCE_OPS.filter((o) => o.effects === 'write').map((o) => o.name));
    return {
      metadata: { slug: 'tiny-src' },
      tools: SOURCE_OPS.map((op) => ({
        name: `tiny_src_${op}`,
        handler: 'src/handlers/source.ts',
        ...(writes.has(op) ? { effects: 'write' } : {}),
      })),
      cross_tenant_tools: SOURCE_OPS.map((op) => ({
        tool_name: `tiny_src_${op}`,
        resource_type: 'orders',
        action: writes.has(op) ? 'write' : 'read',
        description: `op ${op}`,
        input_schema: { type: 'object', properties: {} },
        provides: { interface: 'fulfilment-hub/order_source', op, version: pin(op) },
      })),
      events: { emits: SOURCE_EMITS.map((name) => ({ name })) },
    };
  }

  it('passes an order source pinning every op it has at 1.12.0 (the Shopify shape)', () => {
    const minor = (v: string) => Number(v.split('.')[1]);
    const exists = (op: string) => minor(ORDER_SOURCE_OPS.find((o) => o.name === op)!.optionalSince ?? '1.0.0') <= 12;
    const report = checkAdapterManifest(fullSourceManifest(() => '1.12.0', exists), 'order_source');
    expect(failed(report), formatReport(report)).toEqual([]);
  });

  it('passes an order source pinning every 1.0.0 op at exactly 1.0.0', () => {
    const report = checkAdapterManifest(
      fullSourceManifest((op) => ORDER_SOURCE_OPS.find((o) => o.name === op)!.optionalSince ?? '1.0.0'),
      'order_source',
    );
    expect(failed(report), formatReport(report)).toEqual([]);
  });

  it('fails a 1.0.0 op pinned below 1.0.0, outside 1.x, as a range, or as a non-string', () => {
    for (const v of ['0.9.0', '2.0.0', '1.x', '^1', '1.2', 1, null, undefined]) {
      const report = checkAdapterManifest(
        fullSourceManifest((op) => (op === 'describe' ? v : '1.14.0')),
        'order_source',
      );
      expect(failed(report), String(v)).toEqual(['provides.describe.version']);
    }
  });

  it('still demands the exact 1.0.0 pin from a fulfilment provider', () => {
    const m = providerManifest();
    (m.cross_tenant_tools as { provides: { version: string } }[])[0]!.provides.version = '1.12.0';
    expect(failed(checkAdapterManifest(m, 'fulfilment_provider'))).toEqual(['provides.describe.version']);
  });

  it('fails an optionalSince op pinned below its version', () => {
    const report = checkAdapterManifest(
      fullSourceManifest((op) => (op === 'get_stock_levels' ? '1.13.0' : '1.14.0')),
      'order_source',
    );
    expect(failed(report)).toEqual(['provides.get_stock_levels.version']);
  });

  it('passes an order source that claims none of the optional ops', () => {
    const optional = new Set(ORDER_SOURCE_OPS.filter((o) => o.optionalSince).map((o) => o.name));
    const m = fullSourceManifest(() => '1.0.0');
    m.tools = (m.tools as { name: string }[]).filter((t) => !optional.has(t.name.replace('tiny_src_', '')));
    m.cross_tenant_tools = (m.cross_tenant_tools as { tool_name: string }[]).filter(
      (t) => !optional.has(t.tool_name.replace('tiny_src_', '')),
    );
    const report = checkAdapterManifest(m, 'order_source');
    expect(failed(report), formatReport(report)).toEqual([]);
  });

  it('fails a write op with no effects: write', () => {
    const m = providerManifest();
    delete (m.tools as Record<string, unknown>[])[2]!.effects;
    expect(failed(checkAdapterManifest(m, 'fulfilment_provider'))).toEqual(['provides.push_order.effects_write']);
  });

  it('fails an unclaimed op, and passes when the caller allows it', () => {
    const m = providerManifest();
    (m.cross_tenant_tools as unknown[]).pop(); // drop `health`
    expect(failed(checkAdapterManifest(m, 'fulfilment_provider'))).toEqual(['provides.covers_every_op']);
    expect(failed(checkAdapterManifest(m, 'fulfilment_provider', { allowUnclaimedOps: ['health'] }))).toEqual([]);
  });

  it('fails an op name that is not in the contract', () => {
    const m = providerManifest();
    (m.cross_tenant_tools as { provides: { op: string } }[])[0]!.provides.op = 'describe_v2';
    const report = checkAdapterManifest(m, 'fulfilment_provider');
    expect(failed(report)).toContain('provides.describe_v2.is_a_contract_op');
    expect(failed(report)).toContain('provides.covers_every_op');
  });

  it('fails a mistyped event name and a missing required emit', () => {
    const m = providerManifest();
    m.events = { emits: [{ name: 'provider.order.acepted' }, { name: 'provider.order.error' }] };
    const report = checkAdapterManifest(m, 'fulfilment_provider');
    expect(failed(report)).toContain('events.names_are_contract_events');
    const emits = report.checks.find((c) => c.name === 'events.required_emits_declared');
    expect(emits?.ok).toBe(false);
    expect(emits?.detail).toContain('provider.order.accepted');
    expect(emits?.detail).toContain('provider.order.cancelled');
  });

  it('does not demand cancel events from an adapter that never claims cancel_order', () => {
    const m = providerManifest();
    m.cross_tenant_tools = (m.cross_tenant_tools as { provides: { op: string } }[]).filter(
      (t) => t.provides.op !== 'cancel_order',
    );
    m.events = {
      emits: ['provider.order.accepted', 'provider.order.rejected', 'provider.order.error'].map((name) => ({ name })),
    };
    expect(failed(checkAdapterManifest(m, 'fulfilment_provider', { allowUnclaimedOps: ['cancel_order'] }))).toEqual([]);
  });

  it('fails a provider manifest checked as an order source', () => {
    const report = checkAdapterManifest(providerManifest(), 'order_source');
    expect(failed(report)).toContain('provides.any');
    expect(failed(report)).toContain('provides.covers_every_op');
    expect(failed(report)).toContain('events.required_emits_declared');
  });

  it('refuses the order_source.* event spelling the platform rejects at publish', () => {
    const m = {
      metadata: { slug: 'tiny-src' },
      tools: [{ name: 'tiny_src_describe', handler: 'h.ts' }],
      cross_tenant_tools: [
        {
          tool_name: 'tiny_src_describe',
          resource_type: 'orders',
          action: 'read',
          description: 'd',
          input_schema: {},
          provides: { interface: 'fulfilment-hub/order_source', op: 'describe', version: '1.0.0' },
        },
      ],
      events: {
        emits: [{ name: 'order_source.order.created' }, { name: 'order_source.request.submitted' }],
      },
    };
    const report = checkAdapterManifest(m, 'order_source', {
      allowUnclaimedOps: [
        'list_locations', 'register_location', 'get_order', 'accept_request', 'reject_request',
        'mark_shipped', 'hold', 'release', 'cancel', 'split', 'set_stock_level', 'add_note',
      ],
    });
    // order_source.* is outside the role's `source.` prefix, so the typo guard
    // cannot see it; the required-emits check is what catches the spelling.
    const emits = report.checks.find((c) => c.name === 'events.required_emits_declared');
    expect(emits?.ok).toBe(false);
    expect(emits?.detail).toContain('source.order.created');
    expect(emits?.detail).toContain('source.request.submitted');

    m.events.emits = [{ name: 'source.order.created' }, { name: 'source.request.submitted' }];
    expect(
      checkAdapterManifest(m, 'order_source', {
        allowUnclaimedOps: [
          'list_locations', 'register_location', 'get_order', 'accept_request', 'reject_request',
          'mark_shipped', 'hold', 'release', 'cancel', 'split', 'set_stock_level', 'add_note',
        ],
      }).ok,
    ).toBe(true);
  });

  it('fails a manifest that is not an object', () => {
    expect(failed(checkAdapterManifest(null, 'order_source'))).toEqual(['manifest.parsed']);
  });
});
