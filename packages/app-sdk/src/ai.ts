/**
 * The manifest `ai` block (sprigr-team decision 0524): the models an app calls
 * through the platform AI passthrough. Twin of the platform's
 * validateManifestAi, without its listing check: only the platform holds the
 * model list.
 */
export interface AiBlock {
  /** 1 to 20 model ids on the platform's list. The passthrough refuses any other. */
  models: string[];
}

const MAX_MODELS = 20;

/** The first refusal for a manifest's `ai` block, or null. Absent passes. */
export function validateAi(manifest: { ai?: unknown }): string | null {
  const block = manifest.ai;
  if (block === undefined) return null;
  if (typeof block !== 'object' || block === null || Array.isArray(block)) {
    return 'ai must be an object, e.g. { "models": ["gpt-4o-mini"] }';
  }
  const extra = Object.keys(block).find((k) => k !== 'models');
  if (extra !== undefined) return `unknown ai field "${extra}" (allowed: models)`;
  const { models } = block as { models?: unknown };
  if (!Array.isArray(models) || models.length === 0) return 'ai.models must list at least one model';
  if (models.length > MAX_MODELS) return `ai.models lists at most ${MAX_MODELS} models`;
  const bad = models.findIndex((m) => typeof m !== 'string' || m === '');
  return bad === -1 ? null : `ai.models[${bad}] must be a model id string`;
}
