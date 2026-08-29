/**
 * The scrim's shape, as CSS — and nothing else.
 *
 * A leaf module on purpose. `src/render/scrim.ts` *solves* for the alpha and
 * `src/qa/contrast.ts` *grades* what gets painted, so both need to agree on the
 * gradient this emits; importing it from either of them would put those two in a
 * cycle. It depends on nothing in the project, which is what makes it safe for
 * both to reach for.
 */

/**
 * Smoothstep, the falloff the workbook asks for.
 *
 * "Hold full alpha to ~40% of radius, ease to zero at 100% with smoothstep or
 * cosine. Linear falloff bands visibly."
 */
const FULL_ALPHA_UNTIL = 0.4;

/** Enough stops that the eased curve does not re-introduce the banding. */
const GRADIENT_STOPS = 9;

function smoothstep(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
}

/**
 * Alpha at a normalised distance from the scrim's centre (radial) or from its
 * start (linear). Held flat to `FULL_ALPHA_UNTIL`, then eased to `edgeAlpha`.
 */
export function scrimAlphaAtDistance(centreAlpha: number, edgeAlpha: number, t: number): number {
  if (t <= FULL_ALPHA_UNTIL) return centreAlpha;
  const eased = smoothstep((t - FULL_ALPHA_UNTIL) / (1 - FULL_ALPHA_UNTIL));
  return centreAlpha + (edgeAlpha - centreAlpha) * eased;
}

/**
 * The CSS a shot's `--hf-scrim` / `--hf-scrim-radial` gets.
 *
 * Multi-stop, because two stops *is* a linear ramp, and the workbook is explicit
 * that a large soft gradient rendered linearly bands visibly at 8-bit — which
 * matters more now than it did at 0.06, since solved alphas are an order of
 * magnitude larger and the ramp is correspondingly longer.
 *
 * Stops are emitted at fixed precision so composed HTML stays byte-identical
 * across runs; golden frames depend on that. `src/qa/contrast.ts` parses this
 * back generically, stop by stop, rather than pattern-matching a two-stop form.
 */
export function scrimCss(
  shape: 'radial' | 'linear',
  centreAlpha: number,
  edgeAlpha: number,
  centrePct = 45,
): string {
  const stops: string[] = [];
  for (let i = 0; i < GRADIENT_STOPS; i++) {
    const t = i / (GRADIENT_STOPS - 1);
    const alpha = scrimAlphaAtDistance(centreAlpha, edgeAlpha, t);
    stops.push(`rgba(0,0,0,${alpha.toFixed(4)}) ${(t * 100).toFixed(1)}%`);
  }
  return shape === 'radial'
    ? `radial-gradient(circle at 50% ${centrePct}%, ${stops.join(', ')})`
    : `linear-gradient(to bottom, ${stops.join(', ')})`;
}
