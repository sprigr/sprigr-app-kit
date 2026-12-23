/**
 * #303 (sprigr-team decision 0414): a dispatcher action's rule says with
 * `deliversMessage: false` that it never sends anything to a person.
 * `noMessage` stamps it, and the check flags the shapes publish refuses.
 */
import { describe, expect, it } from 'vitest';
import { buildConfirmationPolicy, checkConfirmationPolicy, commonDestructiveVerbs, deriveConfirmationPolicy } from '../../src/index';
import type { ConfirmRule, ConfirmationPolicy } from '../../src/index';

describe('noMessage on buildConfirmationPolicy (#303)', () => {
  it('stamps the named action only', () => {
    const p = buildConfirmationPolicy({
      irreversible: { refund_order: 'Refund an order' },
      always: { send_note: 'Send a note' },
      noMessage: ['refund_order'],
    });
    expect(p.actions).toEqual({
      refund_order: { always: true, describe: 'Refund an order', irreversible: true, deliversMessage: false },
      send_note: { always: true, describe: 'Send a note' },
    });
  });

  it('copies a `rules` entry rather than writing into the caller\'s object', () => {
    const rule: ConfirmRule = { when: { count: 'input.ids', atLeast: 10 }, describe: 'Update many' };
    const p = buildConfirmationPolicy({ rules: { update_items: rule }, noMessage: ['update_items'] });
    expect(p.actions!.update_items).toEqual({ ...rule, deliversMessage: false });
    expect(rule).toEqual({ when: { count: 'input.ids', atLeast: 10 }, describe: 'Update many' });
  });

  it('puts the key after `attended`, so a regenerated manifest only adds lines', () => {
    const p = buildConfirmationPolicy({
      irreversible: { delete_item: 'Delete an item' },
      approval: { covered: ['delete_item'], conditional: [] },
      noMessage: ['delete_item'],
    });
    expect(Object.keys(p.actions!.delete_item!)).toEqual(['always', 'describe', 'irreversible', 'attended', 'deliversMessage']);
  });

  it('refuses a name with no rule, which would declare nothing', () => {
    expect(() => buildConfirmationPolicy({ always: { a: 'A' }, noMessage: ['refund_ordr'] })).toThrow(/noMessage.*"refund_ordr".*no rule/);
  });

  it('refuses a name whose own rule says it does deliver', () => {
    expect(() => buildConfirmationPolicy({
      rules: { send_note: { always: true, describe: 'Send', deliversMessage: true } },
      noMessage: ['send_note'],
    })).toThrow(/"send_note".*deliversMessage: true/);
  });

  it('deriveConfirmationPolicy passes it through, and refuses an exempt name', () => {
    const rules = commonDestructiveVerbs('in Acme');
    const { policy } = deriveConfirmationPolicy(['delete_item', 'void_bill'], { rules, noMessage: ['delete_item'] });
    expect(policy.actions.delete_item!.deliversMessage).toBe(false);
    expect(policy.actions.void_bill).not.toHaveProperty('deliversMessage');
    expect(() => deriveConfirmationPolicy(['delete_item'], { rules, exempt: ['delete_item'], noMessage: ['delete_item'] })).toThrow(/no rule/);
  });
});

describe('checkConfirmationPolicy reads deliversMessage (#303)', () => {
  const check = (policy: unknown) => checkConfirmationPolicy({ policy: policy as ConfirmationPolicy, registry: ['refund_order'] });
  const rule = { always: true, describe: 'Refund an order' };

  it('flags the key on the tool-level rule', () => {
    expect(check({ deliversMessage: false, actions: { refund_order: rule } })).toEqual([expect.stringMatching(/deliversMessage.*action rule.*delivers_message/)]);
  });

  it('flags a value that is not a boolean', () => {
    expect(check({ actions: { refund_order: { ...rule, deliversMessage: 'no' } } })).toEqual([expect.stringMatching(/refund_order: deliversMessage must be a boolean/)]);
  });

  it('passes true, false and undeclared', () => {
    for (const extra of [{}, { deliversMessage: true }, { deliversMessage: false }]) {
      expect(check({ actions: { refund_order: { ...rule, ...extra } } })).toEqual([]);
    }
  });
});
