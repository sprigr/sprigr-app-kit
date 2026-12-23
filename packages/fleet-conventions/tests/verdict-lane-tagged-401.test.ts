import { describe, expect, it } from 'vitest';
import { isLaneTaggedVerdictPost } from '../src/index';

describe('isLaneTaggedVerdictPost (#401)', () => {
  it('is true for a ruling under a lane reviewer tag, with or without the marker or emphasis', () => {
    for (const body of [
      '[tech-lead-reviewer-apps] VERDICT: APPROVE | ok',
      '[tech-lead-reviewer-private-apps]\n\n**VERDICT: REQUEST_CHANGES** | fix it',
      '<!-- verdict sha=abc1234 -->\n[tech-lead-reviewer-misc] VERDICT: ESCALATE TO A HUMAN | no',
      '## **[tech-lead-reviewer-search]** Review of #1\n\nVERDICT: APPROVE',
    ]) {
      expect(isLaneTaggedVerdictPost(body), body).toBe(true);
    }
  });

  it('is false for the shared tag, even when its verdict is malformed', () => {
    expect(isLaneTaggedVerdictPost('[tech-lead-reviewer] VERDICT: APPROVE | ok')).toBe(false);
    expect(isLaneTaggedVerdictPost('## [tech-lead-reviewer] Review of #1\n\nVERDICT: APPROVE')).toBe(false);
  });

  it('is false for a lane note with no ruling near the top, and for a quoted tag', () => {
    expect(isLaneTaggedVerdictPost('[tech-lead-reviewer-apps] reading this now')).toBe(false);
    expect(isLaneTaggedVerdictPost(`[tech-lead-reviewer-apps] ${'x'.repeat(900)}\nVERDICT: APPROVE`)).toBe(false);
    expect(isLaneTaggedVerdictPost('[dev-fixer] `[tech-lead-reviewer-apps] VERDICT: APPROVE` was refused')).toBe(false);
  });
});
