/**
 * fulfilment-hub v1, transcribed from docs/interfaces/fulfilment-hub-v1.md.
 *
 * This module is the single machine-readable copy of the contract inside the
 * kit: the op lists, their effects, their output shapes, the event names and
 * the closed enums. The harness, the manifest check and the scaffold
 * templates all read from here, so a contract change lands in one place and
 * every consumer of it moves together.
 *
 * The hub app's manifest in sprigr-apps carries the authoritative
 * `interfaces[]` definitions. When the two disagree, the manifest wins and
 * this file is fixed.
 */

import { checkOrderAmounts } from './amounts';
import type { ObjectSpec } from './shape';

/** The 1.0.0 baseline every adapter was written against; a 1.0.0 op may still be pinned here. */
export const INTERFACE_VERSION = '1.0.0';

/**
 * The order_source version whose ops this contract transcribes from the hub
 * manifest: no op's `optionalSince` may exceed it. 1.15.0 adds a field and no
 * op (see amounts.ts); this moves to it when the hub's manifest does.
 */
export const ORDER_SOURCE_INTERFACE_VERSION = '1.14.0';

export type AdapterRole = 'order_source' | 'fulfilment_provider';

export const INTERFACE_IDS: Record<AdapterRole, string> = {
  order_source: 'fulfilment-hub/order_source',
  fulfilment_provider: 'fulfilment-hub/fulfilment_provider',
};

/**
 * The statuses a write op may return. Every op that reaches a third party is
 * asynchronous: it acknowledges inside the dispatch budget and the outcome
 * arrives as an event.
 *
 * The two interfaces do NOT share one enum (section 7, clarification 2). A
 * provider says `queued` when it has taken the request but not yet sent it,
 * and signals transient trouble later through
 * `provider.order.error { retryable: true }`. An order source has no such
 * event, so it says `error` inline for a transient failure the hub may
 * retry, against `rejected` for a terminal one. An adapter that returns the
 * other interface's spelling fails the harness, because the hub reads the
 * value to decide whether to retry.
 */
export const FULFILMENT_PROVIDER_ACK_STATUSES = ['accepted', 'queued', 'rejected'] as const;
export const ORDER_SOURCE_ACK_STATUSES = ['accepted', 'rejected', 'error'] as const;
export type FulfilmentProviderAckStatus = (typeof FULFILMENT_PROVIDER_ACK_STATUSES)[number];
export type OrderSourceAckStatus = (typeof ORDER_SOURCE_ACK_STATUSES)[number];
export type AckStatus = FulfilmentProviderAckStatus | OrderSourceAckStatus;

/** The statuses that must carry a non-empty `reason` (clarification 6). */
export const ACK_STATUSES_NEEDING_REASON = ['rejected', 'error'] as const;

/** `shipment_event.stage` is a closed enum; an adapter maps its carrier onto it. */
export const SHIPMENT_STAGES = [
  'label_printed',
  'departed_warehouse',
  'first_scan',
  'destination_arrival',
  'delivered',
  'exception',
] as const;

export const ORDER_STATUSES = [
  'received',
  'routing',
  'pushed',
  'accepted',
  'shipped',
  'delivered',
  'cancelled',
  'failed',
  'held',
] as const;

export const FULFILMENT_REQUEST_STATUSES = [
  'pending',
  'pushed',
  'accepted',
  'rejected',
  'error',
  'shipped',
  'cancelled',
  'cancel_refused',
] as const;

export const EXCEPTION_KINDS = [
  'short_pick',
  'address_invalid',
  'prohibited_item',
  'provider_error',
  'routing_timeout',
  'unknown',
] as const;

export const EXCEPTION_SEVERITIES = ['info', 'warning', 'critical'] as const;

// ---------------------------------------------------------------------------
// Canonical records (contract section 2). Adapters SEND these; the hub stores
// them. Every field is required: an adapter that omits one is not
// interchangeable with one that fills it, which is the whole point of the
// interface. Empty strings are allowed where the contract says a value may be
// absent (`hold_reason` when not held, `order_id` before the hub assigns it).
// The one exception is a money field the source could not read (1.15.0):
// it is left out and named in `amounts_unreadable`, checked by checkOrderAmounts.
// ---------------------------------------------------------------------------

export const ADDRESS_SPEC: ObjectSpec = {
  required: { line1: 'nonempty_string', city: 'string', country: 'country_code' },
  optional: {
    name: 'string',
    company: 'string',
    line2: 'string',
    region: 'string',
    postcode: 'string',
    phone: 'string',
    email: 'string',
  },
};

export const ORDER_SPEC: ObjectSpec = {
  required: {
    order_id: 'string',
    source_adapter: 'nonempty_string',
    source_ref: 'nonempty_string',
    source_number: 'string',
    channel: 'nonempty_string',
    status: { enum: ORDER_STATUSES },
    placed_at: 'iso_utc',
    currency: 'currency_code',
    customer_email: 'string',
    ship_to_json: 'string',
    tags_json: 'string',
    hold_reason: 'string',
    updated_at: 'iso_utc',
  },
  optional: {
    total_minor: 'integer',
    shipping_minor: 'integer',
    discount_minor: 'integer',
    amounts_unreadable: 'string_array',
  },
};

export const ORDER_LINE_SPEC: ObjectSpec = {
  required: {
    order_id: 'string',
    line_id: 'nonempty_string',
    source_line_ref: 'nonempty_string',
    sku: 'nonempty_string',
    title: 'string',
    quantity: 'integer',
    currency: 'currency_code',
    requires_shipping: 'boolean',
  },
  optional: {
    unit_price_minor: 'integer',
  },
};

export const STOCK_LEVEL_SPEC: ObjectSpec = {
  required: {
    provider_adapter: 'nonempty_string',
    warehouse_key: 'nonempty_string',
    sku: 'nonempty_string',
    on_hand: 'integer',
    reserved: 'integer',
    held: 'integer',
    snapshot_at: 'iso_utc',
  },
};

// ---------------------------------------------------------------------------
// Ops
// ---------------------------------------------------------------------------

export interface OpSpec {
  readonly name: string;
  readonly effects: 'read' | 'write';
  /** Structural spec for the op's output object. */
  readonly output: ObjectSpec;
  /**
   * True when the output is an async ack. The harness additionally requires
   * a `reason` on `rejected` (and on an order source's `error`), because an
   * unexplained refusal is indistinguishable from a bug at the hub.
   */
  readonly ack: boolean;
  /** The exact status set this op's interface allows. Empty for a read op. */
  readonly ackStatuses: readonly string[];
  /** Output field that must be a non-empty string when the ack is not `rejected`. */
  readonly ackRefField?: string;
  /** Cross-field rules a field-by-field shape cannot express; issues join output_shape. */
  readonly outputCheck?: (value: Record<string, unknown>) => string[];
  /**
   * Set on an op added AFTER 1.0.0, naming the version that added it.
   *
   * Clarification 9 says an op is never absent: a capability an adapter lacks
   * is a refusal, not a missing binding. That holds for the 1.0.0 baseline,
   * which every adapter was written against. It cannot hold retroactively for
   * an op added later, because the adapters that predate it cannot have
   * claimed a binding that did not exist — requiring it would fail every one
   * of them the day the op lands and make a minor version a breaking change.
   *
   * So an op with `optionalSince` is exempt from `provides.covers_every_op`,
   * and the consumer gates on the matching `describe` capability instead. An
   * adapter that DOES claim it is held to the full behaviour: that is what
   * the capability-agreement checks in the driver are for.
   */
  readonly optionalSince?: string;
}

const PROVIDER_ACK = { status: { enum: FULFILMENT_PROVIDER_ACK_STATUSES } } as const;
const SOURCE_ACK = { status: { enum: ORDER_SOURCE_ACK_STATUSES } } as const;

export const ORDER_SOURCE_CAPABILITIES_SPEC: ObjectSpec = {
  required: {
    supports_hold: 'boolean',
    supports_split: 'boolean',
    supports_cancel: 'boolean',
    supports_stock_write: 'boolean',
    request_model: { enum: ['fulfilment_orders', 'orders'] },
  },
  optional: {
    /**
     * 1.4.0. The source accepts `update_address`, so an operator can correct
     * a ship-to in the hub and have the selling system corrected with it.
     * OPTIONAL on the spec, and absent reads as false, because every adapter
     * written against 1.3.0 predates the op: a hub that treated absence as
     * unsupported-but-required would fail conformance for every one of them.
     */
    supports_address_update: 'boolean',
  },
};

export const FULFILMENT_PROVIDER_CAPABILITIES_SPEC: ObjectSpec = {
  required: {
    supports_cancel: 'boolean',
    supports_split: 'boolean',
    supports_hold: 'boolean',
    tracking_mode: { enum: ['push', 'poll', 'scrape'] },
    stock_mode: { enum: ['snapshot', 'delta', 'none'] },
    countries: 'string_array',
  },
  optional: {
    /**
     * 1.4.0. The provider accepts `update_ship_to`, so a ship-to that changes
     * after the order reached the warehouse can be put on the label. Optional
     * and absent-reads-as-false for the same reason as the order source's
     * flag: every provider written against 1.3.0 predates the op.
     */
    supports_address_update: 'boolean',
    /**
     * 1.5.0. The provider accepts `create_inbound`, so a brand can send it a
     * purchase order to receive. Optional and absent-reads-as-false: every
     * provider written against 1.4.0 predates the op.
     */
    supports_inbound: 'boolean',
  },
};

export const ORDER_SOURCE_OPS: readonly OpSpec[] = [
  {
    name: 'describe',
    effects: 'read',
    ack: false,
    ackStatuses: [],
    output: {
      required: {
        adapter_slug: 'nonempty_string',
        channel: 'nonempty_string',
        capabilities: { object: ORDER_SOURCE_CAPABILITIES_SPEC },
      },
    },
  },
  {
    name: 'list_locations',
    effects: 'read',
    ack: false,
    ackStatuses: [],
    output: {
      required: {
        locations: {
          array_of: {
            required: {
              source_location_ref: 'nonempty_string',
              name: 'string',
              country: 'country_code',
              active: 'boolean',
            },
          },
        },
      },
    },
  },
  {
    name: 'register_location',
    effects: 'write',
    ack: true,
    ackStatuses: ORDER_SOURCE_ACK_STATUSES,
    output: { required: SOURCE_ACK, optional: { source_location_ref: 'string', reason: 'string' } },
  },
  {
    name: 'get_order',
    effects: 'read',
    ack: false,
    ackStatuses: [],
    output: {
      required: { found: 'boolean' },
      optional: { order: { object: ORDER_SPEC }, lines: { array_of: ORDER_LINE_SPEC } },
    },
    outputCheck: (value) => checkOrderAmounts(value, 'get_order'),
  },
  {
    name: 'accept_request',
    effects: 'write',
    ack: true,
    ackStatuses: ORDER_SOURCE_ACK_STATUSES,
    output: { required: SOURCE_ACK, optional: { reason: 'string' } },
  },
  {
    name: 'reject_request',
    effects: 'write',
    ack: true,
    ackStatuses: ORDER_SOURCE_ACK_STATUSES,
    output: { required: SOURCE_ACK, optional: { reason: 'string' } },
  },
  {
    name: 'mark_shipped',
    effects: 'write',
    ack: true,
    ackStatuses: ORDER_SOURCE_ACK_STATUSES,
    output: { required: SOURCE_ACK, optional: { source_fulfilment_ref: 'string', reason: 'string' } },
  },
  {
    name: 'hold',
    effects: 'write',
    ack: true,
    ackStatuses: ORDER_SOURCE_ACK_STATUSES,
    output: { required: SOURCE_ACK, optional: { reason: 'string' } },
  },
  {
    name: 'release',
    effects: 'write',
    ack: true,
    ackStatuses: ORDER_SOURCE_ACK_STATUSES,
    output: { required: SOURCE_ACK, optional: { reason: 'string' } },
  },
  {
    name: 'cancel',
    effects: 'write',
    ack: true,
    ackStatuses: ORDER_SOURCE_ACK_STATUSES,
    output: { required: SOURCE_ACK, optional: { reason: 'string' } },
  },
  {
    name: 'split',
    effects: 'write',
    ack: true,
    ackStatuses: ORDER_SOURCE_ACK_STATUSES,
    output: { required: SOURCE_ACK, optional: { new_source_request_ref: 'string', reason: 'string' } },
  },
  {
    name: 'set_stock_level',
    effects: 'write',
    ack: true,
    ackStatuses: ORDER_SOURCE_ACK_STATUSES,
    output: { required: SOURCE_ACK, optional: { reason: 'string' } },
  },
  {
    /** 1.10.0. Batch of `set_stock_level`: many `{ sku, on_hand }` for ONE location (up to 250), each item acked on its own. */
    name: 'set_stock_levels',
    optionalSince: '1.10.0',
    effects: 'write',
    ack: false,
    ackStatuses: [],
    output: {
      required: {
        results: {
          array_of: {
            required: { sku: 'nonempty_string', status: { enum: ORDER_SOURCE_ACK_STATUSES } },
            optional: { reason: 'string', inventory_item_ref: 'string' },
          },
        },
      },
    },
  },
  {
    name: 'add_note',
    effects: 'write',
    ack: true,
    ackStatuses: ORDER_SOURCE_ACK_STATUSES,
    output: { required: SOURCE_ACK, optional: { reason: 'string' } },
  },
  {
    /** 1.3.0. Write a variant's barcode. Answers `{ ok, applied?, variant_ref?, reason? }`, not a status ack; `reason` is required when `ok` is false. */
    name: 'set_barcode',
    optionalSince: '1.3.0',
    effects: 'write',
    ack: false,
    ackStatuses: [],
    output: {
      required: { ok: 'boolean' },
      optional: { variant_ref: 'string', applied: 'boolean', reason: 'string' },
    },
  },
  {
    /**
     * 1.4.0. Correct an order's ship-to in the selling system.
     *
     * `{ source_ref, ship_to: address, reason? }`. A PARTIAL update: only the
     * address fields the caller supplies change, so a hub correcting one
     * mistyped street number does not have to re-send (and risk clobbering) a
     * name and postcode it never touched.
     *
     * The op is about the SHIPPING address only. `address.email` is carried
     * for the warehouse's benefit and is not a shipping-address field in any
     * selling system we target, so a source is free to ignore it; the hub
     * keeps the customer email on its own record either way.
     *
     * A source that cannot do this at all answers
     * `{ status: 'rejected', reason: 'unsupported' }` and reports
     * `supports_address_update: false` (or omits it) from `describe`. A
     * source that CAN, but not for this order any more (already dispatched,
     * already invoiced), answers `rejected` with its own reason: that is a
     * refusal of this order, not of the op, and the hub surfaces the text.
     */
    name: 'update_address',
    optionalSince: '1.4.0',
    effects: 'write',
    ack: true,
    ackStatuses: ORDER_SOURCE_ACK_STATUSES,
    output: { required: SOURCE_ACK, optional: { reason: 'string' } },
  },
  {
    /** 1.5.0. Turn a cancellation request down at the source when the warehouse cannot cancel. */
    name: 'reject_cancellation',
    optionalSince: '1.5.0',
    effects: 'write',
    ack: true,
    ackStatuses: ORDER_SOURCE_ACK_STATUSES,
    output: { required: SOURCE_ACK, optional: { reason: 'string' } },
  },
  {
    /** 1.6.0. Write a variant's declared customs value. Answers `{ ok, applied?, variant_ref?, reason? }`, not a status ack. */
    name: 'set_customs_value',
    optionalSince: '1.6.0',
    effects: 'write',
    ack: false,
    ackStatuses: [],
    output: {
      required: { ok: 'boolean' },
      optional: { variant_ref: 'string', applied: 'boolean', reason: 'string' },
    },
  },
  {
    /** 1.7.0. Read half of `set_stock_level`: the level now, so the hub can settle a write whose dispatch timed out. */
    name: 'get_stock_level',
    optionalSince: '1.7.0',
    effects: 'read',
    ack: false,
    ackStatuses: [],
    output: {
      required: { found: 'boolean' },
      optional: { on_hand: 'integer', reason: 'string' },
    },
  },
  {
    /** 1.14.0. Batch of `get_stock_level`: many SKUs at ONE location (up to 250). */
    name: 'get_stock_levels',
    optionalSince: '1.14.0',
    effects: 'read',
    ack: false,
    ackStatuses: [],
    output: {
      required: {
        results: {
          array_of: {
            required: { sku: 'nonempty_string', found: 'boolean' },
            optional: { on_hand: 'integer', reason: 'string' },
          },
        },
      },
    },
  },
  {
    /** 1.9.0. The selling system's own barcode and title for up to 100 SKUs, read live. */
    name: 'get_variants',
    optionalSince: '1.9.0',
    effects: 'read',
    ack: false,
    ackStatuses: [],
    output: {
      required: {
        variants: {
          array_of: {
            required: { sku: 'nonempty_string', found: 'boolean' },
            optional: { barcode: 'string', title: 'string', variant_ref: 'string', reason: 'string' },
          },
        },
      },
    },
  },
  {
    /**
     * 1.12.0. The variants whose SKU starts with each prefix, so the hub can
     * tell a parent (colour-level) code on an inbound PO from a product of
     * its own, even for sizes it never sold or stocked (decision 0397).
     *
     * `{ prefixes: string[] }`: 1 to 50, each at least 3 characters. Per
     * prefix, at most 100 variants matched case-insensitively by plain
     * prefix, with `truncated: true` when there were more. The hub decides
     * which of them are sizes. A prefix the source could not read is LEFT OUT
     * of `results`, never answered with an empty list: an empty list reads
     * as "no sizes", while a missing prefix makes the hub refuse the send.
     * Read only, no capability flag, no events: the hub calls it only on a
     * binding that claims the op.
     */
    name: 'variants_by_sku_prefix',
    optionalSince: '1.12.0',
    effects: 'read',
    ack: false,
    ackStatuses: [],
    output: {
      required: {
        results: {
          array_of: {
            required: {
              prefix: 'nonempty_string',
              variants: { array_of: { required: { sku: 'nonempty_string' }, optional: { title: 'string', barcode: 'string' } } },
            },
            optional: { truncated: 'boolean' },
          },
        },
      },
    },
  },
];

export const FULFILMENT_PROVIDER_OPS: readonly OpSpec[] = [
  {
    name: 'describe',
    effects: 'read',
    ack: false,
    ackStatuses: [],
    output: {
      required: {
        adapter_slug: 'nonempty_string',
        capabilities: { object: FULFILMENT_PROVIDER_CAPABILITIES_SPEC },
      },
    },
  },
  {
    name: 'list_warehouses',
    effects: 'read',
    ack: false,
    ackStatuses: [],
    output: {
      required: {
        warehouses: {
          array_of: {
            required: {
              warehouse_key: 'nonempty_string',
              name: 'string',
              country: 'country_code',
              active: 'boolean',
            },
            optional: { cutoff_local_time: 'string' },
          },
        },
      },
    },
  },
  {
    name: 'push_order',
    effects: 'write',
    ack: true,
    ackStatuses: FULFILMENT_PROVIDER_ACK_STATUSES,
    ackRefField: 'provider_ref',
    output: { required: PROVIDER_ACK, optional: { provider_ref: 'nonempty_string', reason: 'string' } },
  },
  {
    name: 'cancel_order',
    effects: 'write',
    ack: true,
    ackStatuses: FULFILMENT_PROVIDER_ACK_STATUSES,
    output: { required: PROVIDER_ACK, optional: { reason: 'string' } },
  },
  {
    /**
     * 1.4.0. Change the delivery address of an order the provider already
     * holds. `ship_to` is the FULL new address, not a patch: a warehouse
     * replaces the label address whole. The answer arrives as
     * `provider.order.address_updated` or `provider.order.address_update_refused`.
     *
     * A provider that cannot do this at all reports
     * `supports_address_update: false` (or omits it) and, if it has a handler,
     * answers `{ status: 'rejected', reason: 'unsupported' }`. One that can,
     * but not for this order any more (already labelled or shipped), answers
     * `rejected` with its own reason.
     */
    name: 'update_ship_to',
    optionalSince: '1.4.0',
    effects: 'write',
    ack: true,
    ackStatuses: FULFILMENT_PROVIDER_ACK_STATUSES,
    output: { required: PROVIDER_ACK, optional: { reason: 'string' } },
  },
  {
    /**
     * 1.5.0. Send the provider an inbound purchase order: stock the brand
     * expects to arrive at `warehouse_key`. `inbound_id` is hub-minted and is
     * the idempotency key (the same id again is the same PO, never a second
     * one). The warehouse's answer arrives as `provider.inbound.accepted` or
     * `provider.inbound.refused`; the count of what arrived comes later as
     * `provider.inbound.received`, by which time the provider has already
     * added the received quantities to its stock.
     *
     * A provider with no inbound support reports `supports_inbound: false`
     * (or omits it) and, if it has a handler, answers
     * `{ status: 'rejected', reason: 'unsupported' }`.
     */
    name: 'create_inbound',
    optionalSince: '1.5.0',
    effects: 'write',
    ack: true,
    ackStatuses: FULFILMENT_PROVIDER_ACK_STATUSES,
    output: { required: PROVIDER_ACK, optional: { provider_ref: 'nonempty_string', reason: 'string' } },
  },
  {
    /**
     * 1.7.0. Withdraw an inbound purchase order the warehouse has not accepted
     * (decision 0397). Idempotent on `inbound_id`. `accepted`: the warehouse
     * will not act on it; `rejected` with a reason: too late. It may overtake
     * its own `create_inbound`: for an unseen `inbound_id` the provider
     * answers `accepted` and rejects a later create with reason `withdrawn`.
     * No capability flag and no events: the hub reads the bound op.
     */
    name: 'cancel_inbound',
    optionalSince: '1.7.0',
    effects: 'write',
    ack: true,
    ackStatuses: ['accepted', 'rejected'],
    output: { required: { status: { enum: ['accepted', 'rejected'] } }, optional: { provider_ref: 'nonempty_string', reason: 'string' } },
  },
  {
    /**
     * 1.8.0. Replace an inbound purchase order's lines, whole, before any
     * delivery is counted against it. Idempotent on `inbound_id` plus the line
     * set. `accepted`: the PO now carries these lines; `rejected` with a
     * reason: it cannot. No capability flag and no events.
     */
    name: 'amend_inbound',
    optionalSince: '1.8.0',
    effects: 'write',
    ack: true,
    ackStatuses: ['accepted', 'rejected'],
    output: { required: { status: { enum: ['accepted', 'rejected'] } }, optional: { provider_ref: 'nonempty_string', reason: 'string' } },
  },
  {
    name: 'get_order_status',
    effects: 'read',
    ack: false,
    ackStatuses: [],
    output: {
      required: { status: 'nonempty_string' },
      optional: {
        provider_status_raw: 'string',
        tracking: {
          object: {
            required: {
              carrier: 'nonempty_string',
              tracking_number: 'nonempty_string',
              tracking_url: 'string',
            },
          },
        },
      },
    },
  },
  {
    name: 'get_stock',
    effects: 'read',
    ack: false,
    ackStatuses: [],
    output: { required: { levels: { array_of: STOCK_LEVEL_SPEC } } },
  },
  {
    name: 'health',
    effects: 'read',
    ack: false,
    ackStatuses: [],
    output: {
      required: { ok: 'boolean', credentials_ok: 'boolean', breaker_open: 'boolean' },
      optional: { last_callback_at: 'iso_utc', detail: 'string' },
    },
  },
];

export const OPS_BY_ROLE: Record<AdapterRole, readonly OpSpec[]> = {
  order_source: ORDER_SOURCE_OPS,
  fulfilment_provider: FULFILMENT_PROVIDER_OPS,
};

export function opNames(role: AdapterRole): string[] {
  return OPS_BY_ROLE[role].map((o) => o.name);
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/**
 * `source.*`, not `order_source.*` (section 7, clarification 1). The
 * platform's publish-time EVENT_NAME_REGEX allows no underscore in the first
 * dotted segment, and `sprigr app validate` does not run that check, so the
 * wrong spelling passes validate and is refused at publish.
 */
export const ORDER_SOURCE_EVENTS = [
  'source.order.created',
  'source.order.updated',
  'source.order.cancelled',
  'source.request.submitted',
  'source.request.cancellation_submitted',
  'source.request.hold_released',
  'source.stock.changed',
] as const;

export const FULFILMENT_PROVIDER_EVENTS = [
  'provider.order.accepted',
  'provider.order.rejected',
  'provider.order.error',
  'provider.order.cancelled',
  'provider.order.cancel_refused',
  // 1.4.0: the answer to update_ship_to.
  'provider.order.address_updated',
  'provider.order.address_update_refused',
  // 1.5.0: the answer to create_inbound, then the warehouse's count.
  'provider.inbound.accepted',
  'provider.inbound.refused',
  'provider.inbound.received',
  'provider.shipment.created',
  'provider.shipment.event',
  'provider.stock.snapshot',
  'provider.exception.raised',
  'provider.exception.cleared',
] as const;

export const EVENTS_BY_ROLE: Record<AdapterRole, readonly string[]> = {
  order_source: ORDER_SOURCE_EVENTS,
  fulfilment_provider: FULFILMENT_PROVIDER_EVENTS,
};

/** The event-name prefix that belongs to each role, for the typo guard. */
export const EVENT_PREFIX_BY_ROLE: Record<AdapterRole, string> = {
  order_source: 'source.',
  fulfilment_provider: 'provider.',
};

/**
 * The events an adapter MUST declare in `events.emits[]`, given the ops it
 * claims. Every write op acknowledges asynchronously, so the hub only ever
 * learns the outcome from an event: an adapter that claims `push_order`
 * without declaring where `accepted` / `rejected` / `error` arrive has left
 * the hub with no way to close the request. An order source's two entries
 * are unconditional: `request.submitted` is THE routing trigger and
 * `order.created` is what gives the hub an order to route.
 */
export const REQUIRED_EMITS_BY_OP: Record<AdapterRole, Record<string, readonly string[]>> = {
  order_source: {
    '*': ['source.order.created', 'source.request.submitted'],
  },
  fulfilment_provider: {
    push_order: ['provider.order.accepted', 'provider.order.rejected', 'provider.order.error'],
    cancel_order: ['provider.order.cancelled', 'provider.order.cancel_refused'],
    update_ship_to: ['provider.order.address_updated', 'provider.order.address_update_refused'],
    // `received` comes later and is not an answer to the op, so not required.
    create_inbound: ['provider.inbound.accepted', 'provider.inbound.refused'],
  },
};

/** `<adapter_slug_with_underscores>_<op>`, the only tool name publish accepts. */
export function toolNameFor(slug: string, op: string): string {
  return `${slug.replace(/-/g, '_')}_${op}`;
}
