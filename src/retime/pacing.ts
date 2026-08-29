/**
 * Pacing primitives for the retime pass.
 */
import type { CurvePoint, StyleProfile } from '../schema/style.js';
import type { TemplateManifest } from '../schema/template.js';

/** Piecewise-linear sample of the pacing curve at a normalised position 0..1. */
export function sampleCurve(curve: CurvePoint[], pos: number): number {
  const points = [...curve].sort((a, b) => a[0] - b[0]);
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) return 1;
  if (pos <= first[0]) return first[1];
  if (pos >= last[0]) return last[1];

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (!a || !b) break;
    if (pos >= a[0] && pos <= b[0]) {
      const span = b[0] - a[0];
      const t = span === 0 ? 0 : (pos - a[0]) / span;
      return a[1] + (b[1] - a[1]) * t;
    }
  }
  return last[1];
}

export interface EffectiveRange {
  min: number;
  max: number;
  overridden: boolean;
}

/**
 * The duration range actually in force for a template under a given profile.
 *
 * The manifest states what the *layout* can survive — below some length a
 * two-line caption cannot be read at all. How long a shot should be is taste,
 * and taste lives in the style profile. Without the override a trailer profile
 * cannot reach its own pacing: `broll-caption`'s 2.5s manifest minimum floors
 * 22 scenes at 55s against a 30s target.
 */
export function effectiveRange(manifest: TemplateManifest, style: StyleProfile): EffectiveRange {
  const override = style.pacing.durationRangeOverrides[manifest.id];
  const declared = override?.min ?? manifest.durationRange.min;
  const max = override?.max ?? manifest.durationRange.max;

  /*
   * The 32-frame floor binds here, not only in the linter.
   *
   * Workbook item 6: "There should be a minimum shot length of 32 frames or
   * 1.08s (at 30 fps) below that it's a flash frame, not a shot." A rule that
   * only *reports* the violation leaves retime free to produce it and then
   * blocks the render — which is what happened: manifest minimums came down to
   * match the beat density table, retime clamped shots to 0.60s, and twelve
   * `shot.min-duration` errors landed after the work was done.
   *
   * Floored rather than an error, because the beat allocator legitimately asks
   * for 0.4–0.8s escalation shots (the density table) while item 6 forbids them
   * outside a declared burst. `library.ts` records that conflict; this is where
   * it is settled — counts come from the density table, lengths obey the floor.
   * A shot that wants to be shorter than the floor is a shot that is going to be
   * exactly the floor.
   */
  const min = Math.max(declared, style.lint.minShotSec);

  if (min > max) {
    throw new Error(
      `Style "${style.id}" puts ${manifest.id}'s minimum (${min}s — declared ${declared}s, ` +
      `floored by lint.minShotSec ${style.lint.minShotSec}s) above its maximum ${max}s. ` +
      `Check durationRangeOverrides and lint.minShotSec.`,
    );
  }
  return { min, max, overridden: Boolean(override) };
}

/** Energy band for the transition table's `whenEnergy` rows. */
export function energyBand(energy: number): 'low' | 'medium' | 'high' {
  if (energy < 0.4) return 'low';
  if (energy > 0.7) return 'high';
  return 'medium';
}

export const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

/** Millisecond precision, so composed HTML stays byte-identical across runs. */
export const round3 = (value: number): number => Math.round(value * 1000) / 1000;
