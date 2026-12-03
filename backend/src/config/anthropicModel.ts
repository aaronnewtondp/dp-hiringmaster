// The ONE place that names an Anthropic model. Nothing else in backend/src or backend/api may contain a raw
// `claude-<family>-<digit>` id (config/anthropicModel.guard.test.ts fails the build if one does).
//
// Why this exists: Anthropic retired `claude-sonnet-4-5` on 2026-11-30. Every messages.create call with it began to answer
// 404 not_found_error, and because runResumeIQScoring() only console.error()s a failure, no application was scored from
// 2026-11-28 until someone noticed the "unscored" count. The id was a literal in seven places; the next retirement must be a
// one-line change (or an environment variable), not a hunt.
//
// Resolution order (resolveModel): the feature's own variable (PORTFOLIO_ANALYSIS_MODEL for both portfolio analyzers,
// SOURCING_ADVICE_MODEL for the sourcing advisor) -> ANTHROPIC_MODEL (every call site) -> DEFAULT_ANTHROPIC_MODEL.
// A blank or whitespace-only value counts as unset: Vercel can hold an empty variable.

/**
 * claude-sonnet-4-6: the closest behavioural successor of claude-sonnet-4-5 (scoring scale stays comparable, `temperature` is
 * still accepted, base64 PDF `document` blocks work, zero prompt changes). Verified against the live API on 2026-12-03 with
 * the pinned @anthropic-ai/sdk 0.24.3.
 */
export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-4-6';

function envValue(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const v = process.env[name];
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t === '' ? undefined : t;
}

/** The model id a call site should send. Read the environment when called (call it per request unless a module needs a constant). */
export function resolveModel(featureEnvVar?: string): string {
  return envValue(featureEnvVar) ?? envValue('ANTHROPIC_MODEL') ?? DEFAULT_ANTHROPIC_MODEL;
}

/**
 * Model families known to ACCEPT a `temperature` parameter: claude-sonnet-4-* and claude-haiku-4-* (dated ids included).
 *
 * Finding of 2026-12: claude-sonnet-5-5 (and later models) answer 400 "`temperature` is deprecated for this model." to ANY
 * request that carries the parameter. So the parameter is sent only to models known to take it; anything else, including a model
 * id nobody has seen yet, gets none, so switching ANTHROPIC_MODEL never turns every call into a 400.
 */
const TEMPERATURE_MODELS = /^claude-(?:sonnet|haiku)-4(?:-|$)/;

export function acceptsTemperature(model: string): boolean {
  return TEMPERATURE_MODELS.test(model);
}

/** Spread into a messages.create body: `{ temperature: value }` for a model that accepts it, `{}` otherwise. */
export function temperatureParams(model: string, value: number): { temperature?: number } {
  return acceptsTemperature(model) ? { temperature: value } : {};
}
