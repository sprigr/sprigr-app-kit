import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { isMalformedVerdictPost, wouldPostInvisibleVerdict } from '../src/index';

// sprigr-app-kit#402: a reviewer consult note whose prose says "verdict:"
// is not a verdict attempt. Both bodies are real, marker-less comments.
const fixture = (id: string) => readFileSync(new URL(`./fixtures/comment-${id}.md`, import.meta.url), 'utf8');
const NOT_A_VERDICT = fixture('6105728441');
const CORRECTION = fixture('6116272155');

describe('#402: "verdict:" inside a consult note\'s prose', () => {
  it('posts the "Not a verdict:" follow-up note (comment 6105728441)', () => {
    expect(NOT_A_VERDICT.indexOf('Not a verdict:')).toBeLessThan(800);
    expect(isMalformedVerdictPost(NOT_A_VERDICT)).toBe(false);
    expect(wouldPostInvisibleVerdict(NOT_A_VERDICT)).toBe(false);
  });

  it('posts the "A correction to my verdict:" note (comment 6116272155)', () => {
    expect(CORRECTION.indexOf('my verdict:')).toBeLessThan(800);
    expect(isMalformedVerdictPost(CORRECTION)).toBe(false);
    expect(wouldPostInvisibleVerdict(CORRECTION)).toBe(false);
  });
});

describe('#402: every malformed verdict shape is still refused', () => {
  const refused: Array<[string, string]> = [
    ['a VERDICT line under a prose line', '[tech-lead-reviewer] Review of head abc1234.\n\nVERDICT: APPROVE | ok'],
    ['a lower-case bold verdict line', '[tech-lead-reviewer] Re-review.\n\n**verdict: approve**'],
    ['a heading verdict line', '[tech-lead-reviewer]\n\n## VERDICT: REQUEST_CHANGES | fix it'],
    ['a list-item verdict line', '[tech-lead-reviewer] Review.\n\n- VERDICT: APPROVE | ok'],
    ['the headered form (#6173)', '## [tech-lead-reviewer] Re-review of PR #6173 @ `c72280b`\n\n**VERDICT: REQUEST_CHANGES** | blocker'],
    ['the headered decorated form (#7494)', '## [tech-lead-reviewer] Review of #7494\n\n**VERDICT: APPROVE WITH NITS**'],
    ['a bare lane tag on the verdict line', '[tech-lead-reviewer-apps] VERDICT: REQUEST_CHANGES | (apps) fix it'],
    ['the lane-tagged sprigr-apps#4830 shape', '[tech-lead-reviewer-apps]\n<!-- verdict sha=c39fdf5 -->\nVERDICT: APPROVE | (apps) ok'],
    ['an upper-case VERDICT mid-line', '[tech-lead-reviewer] Re-review of abc. VERDICT: APPROVE | ok'],
    ['a numbered-list VERDICT', '[tech-lead-reviewer] Review\n\n1. VERDICT: APPROVE'],
    ['a table-cell VERDICT', '[tech-lead-reviewer] Review\n\n| VERDICT: APPROVE |'],
    ['a prefixed bold VERDICT', '[tech-lead-reviewer] Review\n\n**Final VERDICT:** APPROVE'],
  ];

  it.each(refused)('refuses %s', (_name, body) => {
    expect(isMalformedVerdictPost(body)).toBe(true);
    expect(wouldPostInvisibleVerdict(body)).toBe(true);
  });

  it('still refuses a marker line followed by a bare VERDICT line, through the marker path', () => {
    const body = '<!-- verdict sha=abc1234 -->\nVERDICT: APPROVE | ok';
    expect(isMalformedVerdictPost(body)).toBe(false);
    expect(wouldPostInvisibleVerdict(body)).toBe(true);
  });

  it('still posts every verdict the reader parses', () => {
    for (const body of [
      '<!-- verdict sha=dc2ae3b -->\n[tech-lead-reviewer]\n\n**VERDICT: APPROVE** | ok',
      '[tech-lead-reviewer] VERDICT: REQUEST_CHANGES | fix the thing',
      '<!-- verdict sha=63daa40 -->\n[tech-lead-reviewer] VERDICT: ESCALATE TO A HUMAN | why',
    ]) {
      expect(isMalformedVerdictPost(body)).toBe(false);
      expect(wouldPostInvisibleVerdict(body)).toBe(false);
    }
  });
});
