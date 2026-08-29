/**
 * The beat library — workbook item 12, "don't build four templates, build a beat
 * library plus an allocator".
 *
 * Beats are **data**, the way lint rules and style profiles are data. Nothing in
 * this file branches; it is a table with a schema in front of it, and the whole
 * of the pacing model the workbook proposes lives in the numbers below.
 *
 * ## The four scaling classes, from the workbook verbatim
 *
 *   FIXED       "Hook, CTA, logo hold. A hook is 3 to 4 seconds at 30s and it's
 *               still 3 to 4 seconds at 120s." Comes off the top of the budget.
 *   ELASTIC     "Tension, reveal, escalation. These breathe within a min/max
 *               range and absorb leftover budget by weight."
 *   REPEATABLE  "Proof blocks. This is your main expansion mechanism."
 *   THRESHOLD   "Beats that don't exist below a certain runtime. Breath beat
 *               appears above ~45s. Social proof above ~60s. Re-hook above ~75s."
 *
 * ## Where this table disagrees with itself, and how that was resolved
 *
 * Two of the workbook's numbers cannot both hold, and both conflicts are
 * resolved in favour of the **validator rules**, because the plan gives those
 * `error` severity and severity is the strongest statement of intent available:
 *
 * 1. **CTA.** The scaling-class prose calls the CTA fixed; the percentage
 *    anchors say "CTA occupies 8 to 12% of runtime, minimum 2.5s absolute"; and
 *    the workbook's own rough 120s allocation gives it 108–120, which is 10% —
 *    not a fixed 3s. So the CTA carries `shareOfRuntime` and the allocator
 *    treats it as a percentage taken off the top. At 30s that lands on 3.0s,
 *    which is inside the "1 shot @ 2.5–4s" density row, so the two readings
 *    agree everywhere except the long tiers, where the anchor wins.
 *
 * 2. **Escalation shot length.** The density table asks for 0.4–0.8s shots;
 *    item 6 forbids anything under 32 frames / 1.08s outside a declared burst.
 *    Every escalation shot would be an error. The table is kept verbatim here
 *    because it drives shot *counts*; the floor is applied when counts become
 *    durations (see `allocator.ts`), and the resulting mismatch is reported by
 *    `shot.density-vs-content` rather than silently absorbed.
 *
 *    **Settled on 6 August: the 1.08s floor stands, and it is not lowered for
 *    proof or escalation.** This is a §14 calibration decision, made by the
 *    editor rather than derived, and it is the first one this project has
 *    actually taken rather than deferred.
 *
 *    It is worth being precise about what it costs, because the cost is not
 *    obvious. `VARIANCE_CYCLE`'s smallest multiplier is 0.82, so the shortest
 *    shot in a beat is 0.82 × its average, and for that shot to clear the floor
 *    the average cannot go below `1.08 / 0.82` = **1.317s**. Proof's tabulated
 *    band tops out at 1.2s and escalation's at 0.8s, so **neither beat can ever
 *    reach its band under this decision** — not by any allocation, not with any
 *    shot count. Fast beats run roughly 1.3–1.5s and the workbook's fastest
 *    cutting is out of reach except inside a declared burst.
 *
 *    The alternative was measured and rejected: keeping shot counts high and
 *    compressing the variance amplitude to fit under the floor inflated every
 *    tier by 10–20% (45s → 51.99s), because more shots each floored at 1.08s
 *    raises the floor total. Shedding shots is the protection, not the bug.
 *
 * Neither number was edited. Both readings are preserved and the arbitration is
 * in one place, which is the only way a later reader can disagree with it.
 */
import type { TemplateId } from '../schema/storyboard.js';

export const BEAT_IDS = [
  'hook',
  'tension',
  'reveal',
  'proof',
  'breath',
  'social-proof',
  're-hook',
  'escalation',
  'cta',
] as const;

export type BeatId = (typeof BEAT_IDS)[number];

export type BeatScaling = 'fixed' | 'elastic' | 'repeatable' | 'threshold';

/**
 * How a beat's cuts count towards the on-beat report.
 *
 * The workbook's replacement for `lint.minOnBeatRatio`, encoded at the source
 * rather than as a lookup in a rule:
 *   "Act boundaries (hook→tension, reveal, re-hook, CTA in): must land on grid.
 *    Hard error, no ratio.
 *    Cuts inside high-energy beats (proof, escalation): should land on grid.
 *    Warn per cut.
 *    Cuts inside breath, reveal, held CTA: excluded from the denominator."
 */
export type OnBeatClass = 'error' | 'warn' | 'excluded';

export interface ShotDensity {
  min: number;
  max: number;
  avgMinSec: number;
  avgMaxSec: number;
}

export interface Beat {
  id: BeatId;
  scaling: BeatScaling;
  /** FIXED only. Comes off the top of the budget. */
  idealSec?: number;
  /**
   * Percentage of total runtime this beat takes off the top, when it scales
   * with runtime rather than being fixed or elastic. CTA only — see the header.
   */
  shareOfRuntime?: { min: number; ideal: number; max: number; absoluteMinSec: number };
  minSec: number;
  maxSec: number;
  /** ELASTIC / THRESHOLD / REPEATABLE: share of leftover budget. */
  weight: number;
  /** THRESHOLD only: the runtime above which this beat exists at all. */
  appearsAboveSec?: number;
  shots: ShotDensity;
  allowedTemplates: TemplateId[];
  /**
   * Order beats are given up in when the budget is negative. Lower goes first.
   * The workbook: "drop by priority: social proof -> proof 3 -> breath 2 -> proof".
   */
  dropPriority: number;
  countsTowardOnBeat: OnBeatClass;
  /**
   * True when this beat is one of the re-engagement anchors item's rule
   * "never more than 20s between re-hooks or escalations" measures against.
   */
  reEngages: boolean;
  /** Consumes a distinct claim from the script. Drives `ContentTooThin`. */
  consumesClaim: boolean;
}

/**
 * Shot density, transcribed from the workbook's table without adjustment:
 *
 *   Hook        2 to 4    0.8 to 1.5s
 *   Tension     4 to 8    1.5 to 2.5s
 *   Reveal      1 to 2    3 to 5s
 *   Proof       4 to 8    0.6 to 1.2s   (per block)
 *   Breath      1 to 2    4 to 5s
 *   Escalation  6 to 12   0.4 to 0.8s
 *   CTA         1         2.5 to 4s
 *
 * `social-proof` and `re-hook` have no row in the table. Chosen here, and stated
 * as chosen: social proof is a proof block by another name and takes the proof
 * row; a re-hook is a hook and takes the hook row.
 */
export const BEATS: Record<BeatId, Beat> = {
  hook: {
    id: 'hook',
    scaling: 'fixed',
    // "A hook is 3 to 4 seconds at 30s and it's still 3 to 4 seconds at 120s."
    idealSec: 3.5,
    minSec: 3.0,
    maxSec: 4.0,
    weight: 0,
    shots: { min: 2, max: 4, avgMinSec: 0.8, avgMaxSec: 1.5 },
    allowedTemplates: ['title-card', 'broll-caption', 'stat-punch'],
    dropPriority: 100,
    countsTowardOnBeat: 'error',
    reEngages: true,
    consumesClaim: false,
  },

  tension: {
    id: 'tension',
    scaling: 'elastic',
    minSec: 4.0,
    maxSec: 20.0,
    weight: 3,
    shots: { min: 4, max: 8, avgMinSec: 1.5, avgMaxSec: 2.5 },
    allowedTemplates: ['broll-caption', 'talking-head', 'split-focus'],
    dropPriority: 90,
    countsTowardOnBeat: 'warn',
    reEngages: false,
    consumesClaim: false,
  },

  reveal: {
    id: 'reveal',
    scaling: 'elastic',
    minSec: 3.0,
    maxSec: 9.0,
    weight: 2,
    shots: { min: 1, max: 2, avgMinSec: 3.0, avgMaxSec: 5.0 },
    allowedTemplates: ['title-card', 'broll-caption', 'split-focus'],
    dropPriority: 95,
    // "Cuts inside breath, reveal, held CTA: excluded from the denominator."
    countsTowardOnBeat: 'excluded',
    reEngages: true,
    consumesClaim: false,
  },

  proof: {
    id: 'proof',
    scaling: 'repeatable',
    minSec: 4.0,
    maxSec: 14.0,
    weight: 2.5,
    shots: { min: 4, max: 8, avgMinSec: 0.6, avgMaxSec: 1.2 },
    allowedTemplates: ['stat-punch', 'broll-caption', 'split-focus'],
    dropPriority: 20,
    countsTowardOnBeat: 'warn',
    reEngages: false,
    consumesClaim: true,
  },

  breath: {
    id: 'breath',
    scaling: 'threshold',
    appearsAboveSec: 45,
    minSec: 4.0,
    maxSec: 5.0,
    weight: 1,
    shots: { min: 1, max: 2, avgMinSec: 4.0, avgMaxSec: 5.0 },
    allowedTemplates: ['broll-caption', 'title-card'],
    dropPriority: 30,
    countsTowardOnBeat: 'excluded',
    reEngages: false,
    consumesClaim: false,
  },

  'social-proof': {
    id: 'social-proof',
    scaling: 'threshold',
    appearsAboveSec: 60,
    minSec: 5.0,
    maxSec: 13.0,
    weight: 2,
    // No row in the table. A proof block by another name; takes the proof row.
    shots: { min: 4, max: 8, avgMinSec: 0.6, avgMaxSec: 1.2 },
    allowedTemplates: ['stat-punch', 'broll-caption', 'talking-head'],
    dropPriority: 10,
    countsTowardOnBeat: 'warn',
    reEngages: false,
    consumesClaim: true,
  },

  're-hook': {
    id: 're-hook',
    scaling: 'threshold',
    appearsAboveSec: 75,
    minSec: 3.0,
    maxSec: 7.0,
    weight: 1,
    // No row in the table. A re-hook is a hook; takes the hook row.
    shots: { min: 2, max: 4, avgMinSec: 0.8, avgMaxSec: 1.5 },
    allowedTemplates: ['title-card', 'stat-punch', 'broll-caption'],
    dropPriority: 60,
    countsTowardOnBeat: 'error',
    reEngages: true,
    consumesClaim: false,
  },

  escalation: {
    id: 'escalation',
    scaling: 'elastic',
    minSec: 4.0,
    maxSec: 18.0,
    weight: 2,
    shots: { min: 6, max: 12, avgMinSec: 0.4, avgMaxSec: 0.8 },
    allowedTemplates: ['stat-punch', 'broll-caption'],
    dropPriority: 70,
    countsTowardOnBeat: 'warn',
    reEngages: true,
    consumesClaim: false,
  },

  cta: {
    id: 'cta',
    scaling: 'fixed',
    // "CTA occupies 8 to 12% of runtime, minimum 2.5s absolute."
    shareOfRuntime: { min: 0.08, ideal: 0.10, max: 0.12, absoluteMinSec: 2.5 },
    minSec: 2.5,
    maxSec: 14.4,
    weight: 0,
    shots: { min: 1, max: 1, avgMinSec: 2.5, avgMaxSec: 4.0 },
    allowedTemplates: ['outro-cta'],
    dropPriority: 100,
    countsTowardOnBeat: 'excluded',
    reEngages: true,
    consumesClaim: false,
  },
};

/** Beat ids in a stable order. Never iterate `Object.keys(BEATS)` for output. */
export const ORDERED_BEAT_IDS: readonly BeatId[] = BEAT_IDS;

export const beatFor = (id: BeatId): Beat => BEATS[id];

/**
 * A beat *instance*. Tier D carries three proof blocks and two breaths, so the
 * id alone does not identify a span; the key does.
 *
 * Format `proof#1`, `proof#2`, … 1-based, assigned in running order. Stable, so
 * it can be written into a draft and read back after a round trip through JSON.
 */
export interface BeatInstance {
  key: string;
  id: BeatId;
  /** 1-based index among instances of the same id. */
  occurrence: number;
}

export function instanceKey(id: BeatId, occurrence: number): string {
  return `${id}#${occurrence}`;
}

/** Turn an ordered list of beat ids into keyed instances. */
export function toInstances(ids: readonly BeatId[]): BeatInstance[] {
  const seen: Partial<Record<BeatId, number>> = {};
  return ids.map(id => {
    const occurrence = (seen[id] ?? 0) + 1;
    seen[id] = occurrence;
    return { key: instanceKey(id, occurrence), id, occurrence };
  });
}

/** Parse `proof#2` back into its parts. Returns null on anything else. */
export function parseInstanceKey(key: string): BeatInstance | null {
  const at = key.lastIndexOf('#');
  if (at < 0) return null;
  const id = key.slice(0, at) as BeatId;
  const occurrence = Number(key.slice(at + 1));
  if (!BEAT_IDS.includes(id)) return null;
  if (!Number.isInteger(occurrence) || occurrence < 1) return null;
  return { key, id, occurrence };
}

/**
 * How many distinct claims a beat sequence needs from the script.
 *
 * The workbook's expansion rule read backwards: "30s carries 2 claims, 60s
 * carries 3, 120s carries 5 to 6 plus supporting material." Each proof block
 * and the social-proof block consume one.
 */
export function claimsRequired(ids: readonly BeatId[]): number {
  return ids.filter(id => BEATS[id].consumesClaim).length;
}
