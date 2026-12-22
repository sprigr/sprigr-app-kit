/** The typed halves of #303 and #411. Run by `vitest run` (typecheck enabled). */
import { describe, expectTypeOf, it } from 'vitest';
import type { AiBlock, ConfirmRule, ConfirmationPolicy, ManifestLike } from '../src/index';

describe('manifest types', () => {
  it('an action rule takes deliversMessage (#303)', () => {
    expectTypeOf<ConfirmRule['deliversMessage']>().toEqualTypeOf<boolean | undefined>();
  });

  it('a flat tool\'s ConfirmRule is still a ConfirmationPolicy, as apps pass it', () => {
    expectTypeOf<ConfirmRule>().toMatchTypeOf<ConfirmationPolicy>();
  });

  it('the manifest type takes ai.models (#411)', () => {
    expectTypeOf<ManifestLike['ai']>().toEqualTypeOf<AiBlock | undefined>();
    expectTypeOf<AiBlock>().toEqualTypeOf<{ models: string[] }>();
  });
});
