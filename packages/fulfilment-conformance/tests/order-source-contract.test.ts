import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { INTERFACE_VERSION, ORDER_SOURCE_INTERFACE_VERSION, ORDER_SOURCE_OPS } from '../src/contract';
import type { FieldKind, ObjectSpec } from '../src/shape';

interface HubOp {
  name: string;
  effects: 'read' | 'write';
  output_schema: { properties?: Record<string, unknown>; required?: string[] };
}

const hub = JSON.parse(readFileSync(new URL('./hub-order-source-ops.json', import.meta.url), 'utf8')) as {
  version: string;
  ops: HubOp[];
};

const NEW_OPS: [string, string][] = [
  ['set_barcode', '1.3.0'],
  ['reject_cancellation', '1.5.0'],
  ['set_customs_value', '1.6.0'],
  ['get_stock_level', '1.7.0'],
  ['get_variants', '1.9.0'],
  ['set_stock_levels', '1.10.0'],
  ['get_stock_levels', '1.14.0'],
];

function minor(v: string): number {
  return Number(v.split('.')[1]);
}

describe('ORDER_SOURCE_OPS', () => {
  it.each(NEW_OPS)('carries %s with optionalSince %s', (name, since) => {
    const spec = ORDER_SOURCE_OPS.find((o) => o.name === name);
    expect(spec, `${name} missing from ORDER_SOURCE_OPS`).toBeDefined();
    expect(spec!.optionalSince).toBe(since);
  });

  it('declares the hub effects on the new write ops and none on the reads', () => {
    const effects = (n: string) => ORDER_SOURCE_OPS.find((o) => o.name === n)!.effects;
    for (const n of ['set_barcode', 'set_customs_value', 'set_stock_levels', 'reject_cancellation']) {
      expect(effects(n), n).toBe('write');
    }
    for (const n of ['get_stock_level', 'get_stock_levels', 'get_variants']) expect(effects(n), n).toBe('read');
  });

  it('claims no op newer than the contract version it states', () => {
    for (const o of ORDER_SOURCE_OPS) {
      if (o.optionalSince) expect(minor(o.optionalSince), o.name).toBeLessThanOrEqual(minor(ORDER_SOURCE_INTERFACE_VERSION));
    }
    expect(INTERFACE_VERSION).toBe('1.0.0');
  });

  // The fixture is a copy of the hub's own order_source ops (sprigr-apps,
  // apps/fulfilment-hub/sprigr-app.json). When the hub moves, refresh it and
  // this fails until the contract catches up.
  it('matches every op the hub manifest declares, in the same order', () => {
    expect(hub.version).toBe(ORDER_SOURCE_INTERFACE_VERSION);
    expect(ORDER_SOURCE_OPS.map((o) => o.name)).toEqual(hub.ops.map((o) => o.name));
  });

  const POST_1_0_0 = ORDER_SOURCE_OPS.filter((o) => o.optionalSince).map((o) => o.name);

  it.each(hub.ops.map((o) => [o.name, o] as const))('%s agrees with the hub on effects', (_n, hubOp) => {
    expect(ORDER_SOURCE_OPS.find((o) => o.name === hubOp.name)!.effects).toBe(hubOp.effects);
  });

  // Output fields are compared for the ops added after 1.0.0, which were
  // transcribed from the hub manifest; the 1.0.0 ops predate that and are
  // checked looser on purpose (they carry fields the hub schema omits).
  it.each(hub.ops.filter((o) => POST_1_0_0.includes(o.name)).map((o) => [o.name, o] as const))('%s output fields match the hub schema', (_n, hubOp) => {
    const spec = ORDER_SOURCE_OPS.find((o) => o.name === hubOp.name)!;
    const walk = (s: ObjectSpec, schema: HubOp['output_schema'], path: string) => {
      const props = Object.keys(schema.properties ?? {});
      const declared = { ...(s.required ?? {}), ...(s.optional ?? {}) } as Record<string, FieldKind>;
      expect(Object.keys(declared).sort(), `${path} fields`).toEqual([...props].sort());
      expect(Object.keys(s.required ?? {}).sort(), `${path} required`).toEqual([...(schema.required ?? [])].sort());
      for (const [k, kind] of Object.entries(declared)) {
        const sub = (schema.properties as Record<string, HubOp['output_schema'] & { items?: HubOp['output_schema'] }>)[k]!;
        if (typeof kind === 'object' && 'array_of' in kind) walk(kind.array_of, sub.items!, `${path}.${k}[]`);
        if (typeof kind === 'object' && 'object' in kind) walk(kind.object, sub, `${path}.${k}`);
      }
    };
    walk(spec.output, hubOp.output_schema, hubOp.name);
  });
});
