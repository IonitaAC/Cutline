/**
 * The four tiers — workbook item 12.
 *
 * "Pick a tier from target duration, then let elastic beats interpolate inside
 * it."
 *
 * ## Boundaries are half-open and total (Gate 1 amendment A9)
 *
 * The workbook writes "Tier A, 15 to 30s / Tier B, 31 to 60s", which leaves
 * 30.5s matching nothing. The schema floor is now 30 and the ceiling 120
 * (workbook item 11), so the tiers are stated as half-open intervals that cover
 * `[30, 120]` with no gap:
 *
 *   A  30 <= t <  31
 *   B  31 <= t <  61
 *   C  61 <= t <  91
 *   D  91 <= t <= 120
 *
 * `tierFor(30.5)` is A, `tierFor(60.9)` is B. `tierFor(29)` and `tierFor(121)`
 * throw rather than clamping: a duration outside the supported band is a caller
 * bug, and silently rendering 121s as 120s is the kind of quiet correction that
 * makes a report untrustworthy.
 */
import type { BeatId } from './library.js';
import { BEATS } from './library.js';

export type Tier = 'A' | 'B' | 'C' | 'D';

/** The supported duration band. Mirrors `StoryboardMeta.targetDurationSec`. */
export const MIN_TARGET_SEC = 30;
export const MAX_TARGET_SEC = 120;

interface TierRow {
  tier: Tier;
  /** Inclusive. */
  fromSec: number;
  /** Exclusive, except for D which is inclusive at MAX_TARGET_SEC. */
  toSec: number;
  beats: readonly BeatId[];
}

/**
 * The tier tables, transcribed from the workbook:
 *
 *   A  Hook / Tension / Reveal / Proof x2 / CTA
 *   B  Hook / Tension / Reveal / Proof 1 / Breath / Proof 2 / Escalation / CTA
 *   C  Hook / Tension / Reveal / Proof 1 / Breath / Proof 2 / Social proof /
 *      Re-hook / Escalation / CTA
 *   D  Hook / Tension (two examples) / Reveal / Proof 1 / Breath / Proof 2 /
 *      Re-hook / Proof 3 or use case / Social proof / Breath / Vision-escalation
 *      / CTA
 *
 * Tier D's "Tension (two examples)" is one tension beat carrying two examples,
 * not two beats — the workbook's own 120s allocation gives tension a single
 * 4–18 span. Its "Vision-escalation" is the `escalation` beat.
 */
const TIERS: readonly TierRow[] = [
  {
    tier: 'A',
    fromSec: 30,
    toSec: 31,
    beats: ['hook', 'tension', 'reveal', 'proof', 'proof', 'cta'],
  },
  {
    tier: 'B',
    fromSec: 31,
    toSec: 61,
    beats: ['hook', 'tension', 'reveal', 'proof', 'breath', 'proof', 'escalation', 'cta'],
  },
  {
    tier: 'C',
    fromSec: 61,
    toSec: 91,
    beats: [
      'hook', 'tension', 'reveal', 'proof', 'breath', 'proof',
      'social-proof', 're-hook', 'escalation', 'cta',
    ],
  },
  {
    tier: 'D',
    fromSec: 91,
    toSec: MAX_TARGET_SEC + 1,
    beats: [
      'hook', 'tension', 'reveal', 'proof', 'breath', 'proof', 're-hook',
      'proof', 'social-proof', 'breath', 'escalation', 'cta',
    ],
  },
];

export class TargetOutOfBandError extends Error {
  readonly targetSec: number;

  constructor(targetSec: number) {
    super(
      `targetDurationSec ${targetSec} is outside the supported band ` +
      `${MIN_TARGET_SEC}–${MAX_TARGET_SEC}s (workbook item 11). ` +
      `Ask for a duration inside it — nothing here clamps silently.`,
    );
    this.name = 'TargetOutOfBandError';
    this.targetSec = targetSec;
  }
}

export function tierFor(targetSec: number): Tier {
  if (!Number.isFinite(targetSec)) throw new TargetOutOfBandError(targetSec);
  if (targetSec < MIN_TARGET_SEC || targetSec > MAX_TARGET_SEC) {
    throw new TargetOutOfBandError(targetSec);
  }
  for (const row of TIERS) {
    if (targetSec >= row.fromSec && targetSec < row.toSec) return row.tier;
  }
  // Unreachable given the band check above; kept so a table edit that opens a
  // gap fails loudly instead of returning undefined.
  throw new TargetOutOfBandError(targetSec);
}

/** The tier's tabulated beat sequence, in running order. */
export function requiredBeats(tier: Tier): BeatId[] {
  const row = TIERS.find(t => t.tier === tier);
  if (!row) throw new Error(`Unknown tier "${tier}"`);
  return [...row.beats];
}

/**
 * Threshold beats a runtime earns, independent of the tier table.
 *
 * "Breath beat appears above ~45s. Social proof above ~60s. Re-hook above ~75s."
 *
 * The tier tables already contain every one of these at the runtime where it
 * first applies, so on the shipped tables this returns nothing new — it is the
 * mechanism, not a second opinion, and it exists so that editing a tier table
 * cannot silently drop a threshold beat the runtime requires.
 */
export function thresholdBeats(targetSec: number): BeatId[] {
  const out: BeatId[] = [];
  for (const id of ['breath', 'social-proof', 're-hook'] as const) {
    const above = BEATS[id].appearsAboveSec;
    if (above !== undefined && targetSec > above) out.push(id);
  }
  return out;
}

/**
 * Step 2 of the allocator: `required_beats(tier) + threshold_beats(duration)`.
 *
 * The union is by *count per id*, not by set membership: tier D wants two
 * breaths and the threshold list wants one, and the answer is two, not three.
 * Beats added by the threshold list are inserted before the CTA, which is
 * always last.
 */
export function beatSequence(targetSec: number): BeatId[] {
  const tier = tierFor(targetSec);
  const beats = requiredBeats(tier);

  for (const id of thresholdBeats(targetSec)) {
    if (beats.includes(id)) continue;
    const ctaAt = beats.lastIndexOf('cta');
    if (ctaAt < 0) beats.push(id);
    else beats.splice(ctaAt, 0, id);
  }
  return beats;
}
