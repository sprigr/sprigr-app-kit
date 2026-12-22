import { describe, it, expect } from 'vitest';
import { expectedInbound } from '../src';

// Expected arrival, overdue flag and remaining inbound quantity for one open
// purchase order line (sprigr/sprigr-team#16139).

const AS_OF = '2026-11-01';
const LEAD = 30;

describe('expectedInbound', () => {
  it('arrives on eta_latest when it is after ordered_on', () => {
    const r = expectedInbound(
      { ordered_on: '2026-09-01', qty_ordered: 10, eta_original: '2026-11-10', eta_latest: '2026-11-20' },
      LEAD,
      AS_OF,
    );
    expect(r.expected_arrival).toBe('2026-11-20');
    expect(r.arrival_basis).toBe('eta_latest');
  });

  it('arrives on eta_original when it is the only ETA after ordered_on', () => {
    const r = expectedInbound({ ordered_on: '2026-09-01', qty_ordered: 10, eta_original: '2026-11-10' }, LEAD, AS_OF);
    expect(r.expected_arrival).toBe('2026-11-10');
    expect(r.arrival_basis).toBe('eta_original');
  });

  it('arrives on ordered_on plus the lead time with no ETA', () => {
    const r = expectedInbound({ ordered_on: '2026-10-20', qty_ordered: 10, eta_original: null, eta_latest: null }, LEAD, AS_OF);
    expect(r.expected_arrival).toBe('2026-11-19');
    expect(r.arrival_basis).toBe('lead_time');
  });

  it('skips an ETA on or before ordered_on', () => {
    // eta_latest on the order day falls through to a valid eta_original.
    const toOriginal = expectedInbound(
      { ordered_on: '2026-10-20T15:00:00Z', qty_ordered: 10, eta_original: '2026-11-25', eta_latest: '2026-10-20T01:00:00Z' },
      LEAD,
      AS_OF,
    );
    expect(toOriginal.expected_arrival).toBe('2026-11-25');
    expect(toOriginal.arrival_basis).toBe('eta_original');
    // Both on or before the order day, or unparseable: the lead time.
    const toLead = expectedInbound(
      { ordered_on: '2026-10-20', qty_ordered: 10, eta_original: '2026-10-01', eta_latest: 'not a date' },
      LEAD,
      AS_OF,
    );
    expect(toLead.expected_arrival).toBe('2026-11-19');
    expect(toLead.arrival_basis).toBe('lead_time');
  });

  it('flags a line past its expected arrival overdue and keeps it inbound', () => {
    const line = { ordered_on: '2026-09-01', qty_ordered: 10, qty_received: 4, eta_latest: '2026-10-15' };
    const late = expectedInbound(line, LEAD, '2026-10-16');
    expect(late.overdue).toBe(true);
    expect(late.inbound_qty).toBe(6);
    const due = expectedInbound(line, LEAD, '2026-10-15T23:00:00Z');
    expect(due.overdue).toBe(false);
    expect(due.inbound_qty).toBe(6);
  });

  it('counts ordered minus received, never below zero', () => {
    const base = { ordered_on: '2026-10-20', eta_latest: '2026-11-20' };
    expect(expectedInbound({ ...base, qty_ordered: 10, qty_received: 12 }, LEAD, AS_OF).inbound_qty).toBe(0);
    expect(expectedInbound({ ...base, qty_ordered: 10 }, LEAD, AS_OF).inbound_qty).toBe(10);
    expect(expectedInbound({ ...base, qty_ordered: 10, qty_received: null }, LEAD, AS_OF).inbound_qty).toBe(10);
    expect(expectedInbound({ ...base, qty_ordered: 10, qty_received: Number.NaN }, LEAD, AS_OF).inbound_qty).toBe(10);
  });

  it('throws on an unparseable ordered_on or asOf rather than inventing a date', () => {
    expect(() => expectedInbound({ ordered_on: 'garbage', qty_ordered: 1 }, LEAD, AS_OF)).toThrow(/ordered_on.*garbage/);
    expect(() => expectedInbound({ ordered_on: '2026-10-20', qty_ordered: 1 }, LEAD, 'nope')).toThrow(/asOf.*nope/);
  });

  it('throws on a missing or negative lead time only when the line needs it', () => {
    expect(() => expectedInbound({ ordered_on: '2026-10-20', qty_ordered: 1 }, Number.NaN, AS_OF)).toThrow(/leadTimeDays/);
    expect(() => expectedInbound({ ordered_on: '2026-10-20', qty_ordered: 1 }, -1, AS_OF)).toThrow(/leadTimeDays/);
    expect(expectedInbound({ ordered_on: '2026-10-20', qty_ordered: 1, eta_latest: '2026-11-20' }, Number.NaN, AS_OF).arrival_basis).toBe(
      'eta_latest',
    );
  });
});
