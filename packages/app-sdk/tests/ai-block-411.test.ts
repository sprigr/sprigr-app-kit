/**
 * #411: the manifest `ai` block (sprigr-team decision 0524). Same messages as
 * the platform's validateManifestAi, so a test here fails as publish would.
 */
import { describe, expect, it } from 'vitest';
import { validateAi } from '../src/index';

describe('validateAi (#411)', () => {
  const cases: Array<[string, { ai?: unknown }, string | null]> = [
    ['no block', {}, null],
    ['one model', { ai: { models: ['gpt-4o-mini'] } }, null],
    ['twenty models', { ai: { models: Array.from({ length: 20 }, (_, i) => `m-${i}`) } }, null],
    ['a null block', { ai: null }, 'ai must be an object, e.g. { "models": ["gpt-4o-mini"] }'],
    ['a bare list', { ai: ['gpt-4o-mini'] }, 'ai must be an object, e.g. { "models": ["gpt-4o-mini"] }'],
    ['an unknown key', { ai: { models: ['gpt-4o-mini'], routes: [] } }, 'unknown ai field "routes" (allowed: models)'],
    ['no models key', { ai: {} }, 'ai.models must list at least one model'],
    ['an empty list', { ai: { models: [] } }, 'ai.models must list at least one model'],
    ['a string for models', { ai: { models: 'gpt-4o-mini' } }, 'ai.models must list at least one model'],
    ['twenty-one models', { ai: { models: Array.from({ length: 21 }, (_, i) => `m-${i}`) } }, 'ai.models lists at most 20 models'],
    ['a number entry', { ai: { models: ['gpt-4o-mini', 42] } }, 'ai.models[1] must be a model id string'],
    ['an empty entry', { ai: { models: [''] } }, 'ai.models[0] must be a model id string'],
  ];
  it.each(cases)('%s', (_name, manifest, expected) => {
    expect(validateAi(manifest)).toBe(expected);
  });
});
