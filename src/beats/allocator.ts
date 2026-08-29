/**
 * The allocator — workbook item 12, the nine steps, in order.
 *
 *   1. tier = tier_for(target_duration)
 *   2. beats = required_beats(tier) + threshold_beats(target_duration)
 *   3. budget = target_duration
 *   4. assign FIXED beats their ideal; budget -= sum
 *   5. distribute budget across ELASTIC by weight, clamp to [min, max]
 *   6. if budget still positive: add a REPEATABLE proof block IF the script has
 *      an unused claim, else -> raise ContentTooThin
 *   7. if budget negative: drop by priority
 *   8. snap beat boundaries to music section boundaries
 *   9. distribute shots inside each beat per the density table
 *
 * ## Two things not softened
 *
 * **Step 6 refuses to pad.** `ContentTooThin` is thrown, never warned. "A tool
 * that silently stretches two ideas across two minutes produces garbage and the
 * user won't know why it feels bad." The honest output is a suggested duration,
 * which `suggestDuration()` in `src/plan/constraints.ts` computes by walking
 * this function down the candidate durations until it stops throwing.
 *
 * **Step 8 outranks cut quantization.** Beat boundaries get first claim on
 * `sectionBoundaries(music)`; individual cuts inside a beat quantize to whatever
 * grid is left, in `retime.ts`. "If your allocator hands the reveal a boundary
 * that isn't the drop, move the beat."
 *
 * ## Where it runs (Gate 1 amendment A1)
 *
 * At **plan** time, from `buildConstraints`, so `ContentTooThin` fires before a
 * credit is spent. The tier and the beat *sequence* it produces are recorded on
 * the draft (`SceneDraft.beatId`); `retime` then calls `allocateSequence()` with
 * that recorded sequence rather than choosing a new one, so the timeline it
 * lays out is the timeline the planner was constrained by. Steps 1–2 happen
 * once, at plan time; steps 3–9 are a pure function of (sequence, total, music)
 * and give the same answer in both places.
 *
 * Everything here is pure and deterministic: no clock, no `Math.random`, no
 * iteration over unsorted `Object.keys`. Every emitted number goes through
 * `round3`.
 */
import { round3 } from '../retime/pacing.js';
import type { MusicBed } from '../schema/music.js';
import { gridInterval, sectionBoundaries } from '../schema/music.js';
import {
  BEATS,
  claimsRequired,
  toInstances,
  type Beat,
  type BeatId,
  type BeatInstance,
} from './library.js';
import { beatSequence, tierFor, type Tier } from './tiers.js';

const EPSILON = 0.005;
const MAX_BALANCE_PASSES = 8;

/**
 * Deterministic shot-length variance pattern.
 *
 * Workbook item 8: "Never two adjacent shots within 10% of the same duration.
 * Identical lengths kill rhythm. Force at least 15% variance between
 * neighbors." A seeded RNG would satisfy that only on average and would make
 * the edit depend on a seed nobody can see; a fixed cycle satisfies it always
 * and reads the same way every run.
 *
 * Adjacent ratios, including the wrap: 1.37, 1.23, 1.18, 1.27, 1.39, 1.44 —
 * every neighbour pair is at least 18% apart before the beat's own average is
 * applied, which is above the 15% the rule wants and well clear of the 10% it
 * errors on.
 */
export const VARIANCE_CYCLE = [1.18, 0.86, 1.06, 0.90, 1.14, 0.82] as const;
const MIN_VARIANCE_MULTIPLIER = Math.min(...VARIANCE_CYCLE);

export class ContentTooThin extends Error {
  readonly targetSec: number;
  readonly claimsFound: number;
  readonly claimsNeeded: number;
  /** The largest duration this script does support, or null when even 30s is too much. */
  readonly suggestedSec: number | null;

  constructor(opts: {
    targetSec: number;
    claimsFound: number;
    claimsNeeded: number;
    suggestedSec: number | null;
    detail: string;
  }) {
    super(
      `ContentTooThin: ${opts.targetSec}s needs ${opts.claimsNeeded} distinct claim(s) and the ` +
      `script contains ${opts.claimsFound}. ${opts.detail}\n` +
      (opts.suggestedSec === null
        ? '  This script does not support even the 30s minimum. Add material to the brief.'
        : `  Your script supports ${opts.suggestedSec}s. Re-run with --duration ${opts.suggestedSec}, ` +
          'or add another distinct claim to the brief.'),
    );
    this.name = 'ContentTooThin';
    this.targetSec = opts.targetSec;
    this.claimsFound = opts.claimsFound;
    this.claimsNeeded = opts.claimsNeeded;
    this.suggestedSec = opts.suggestedSec;
  }
}

export interface AllocatedShot {
  /** 0-based index inside the beat. */
  index: number;
  durationSec: number;
  /** Start relative to the top of the timeline. */
  startSec: number;
  /** True when the floor had to be broken to fit the beat's tabulated count. */
  belowFloor: boolean;
}

export interface AllocatedBeat extends BeatInstance {
  startSec: number;
  durationSec: number;
  /** True when step 8 moved this beat's start onto a music section boundary. */
  snappedToSection: boolean;
  shots: AllocatedShot[];
  /** Shot count band the density table asked for, kept for the report. */
  densityBand: { min: number; max: number; avgMinSec: number; avgMaxSec: number };
}

export interface Allocation {
  tier: Tier;
  /** What the caller asked for. */
  targetSec: number;
  /**
   * What the timeline actually runs to.
   *
   * Gate 1 amendment A8: workbook item 14 ("last frame lands on a musical
   * resolution") outranks the round number. With a bed, this is the nearest
   * musical resolution within ±1.5s of `targetSec`; without one it equals
   * `targetSec` exactly.
   */
  totalSec: number;
  beats: AllocatedBeat[];
  totalShots: number;
  /** Non-fatal observations. Warnings, never a substitute for a thrown refusal. */
  notes: string[];
}

export interface AllocateOptions {
  targetSec: number;
  /** Distinct claims the script contains. See `extractClaims` in constraints.ts. */
  claimCount: number;
  music: MusicBed | null;
  /**
   * Shortest legal shot. `style.lint.minShotSec` — 32 frames / 1.08s at 30fps
   * per workbook item 6. A rule says what is wrong, the profile says how much.
   */
  minShotSec: number;
  /** How far a beat boundary may travel to reach a music section boundary. */
  sectionSnapToleranceSec: number;
}

/* ─────────────── item 14: the musical resolution ─────────────── */

/** How far from the requested duration a musical resolution may sit (A8). */
export const MUSICAL_RESOLUTION_WINDOW_SEC = 1.5;

/**
 * The runtime the last frame should land on.
 *
 * "Ending mid-phrase feels like the file got truncated." The candidates, in
 * descending order of musical weight: a section boundary, an annotated hit, a
 * bar line. The nearest candidate inside the window wins; ties break towards the
 * smaller absolute time so the answer does not depend on iteration order.
 *
 * With `musicBedId: null` there is no resolution to snap to and the target
 * stays exact — which is the other path A8 says needs a test.
 */
export function resolveTotalDuration(targetSec: number, music: MusicBed | null): number {
  if (!music) return round3(targetSec);

  const candidates: number[] = [...sectionBoundaries(music), ...music.hits];

  const bar = gridInterval(music, 'bar');
  if (bar !== null && bar > 0) {
    const origin = music.downbeatOffsetMs / 1000;
    const first = Math.floor((targetSec - MUSICAL_RESOLUTION_WINDOW_SEC - origin) / bar);
    const last = Math.ceil((targetSec + MUSICAL_RESOLUTION_WINDOW_SEC - origin) / bar);
    for (let n = first; n <= last; n++) {
      const t = origin + n * bar;
      if (t > 0) candidates.push(t);
    }
  }

  const inWindow = candidates
    .filter(t => Math.abs(t - targetSec) <= MUSICAL_RESOLUTION_WINDOW_SEC && t > 0)
    .sort((a, b) => Math.abs(a - targetSec) - Math.abs(b - targetSec) || a - b);

  return round3(inWindow[0] ?? targetSec);
}

/* ─────────────── the nine steps ─────────────── */

/** Steps 1–2, then 3–9 via `allocateSequence`. Throws `ContentTooThin`. */
export function allocate(options: AllocateOptions): Allocation {
  const tier = tierFor(options.targetSec);          // step 1
  const ids = beatSequence(options.targetSec);      // step 2
  return allocateSequence(ids, options, tier);
}

/**
 * Steps 3–9 over a beat sequence that is already fixed.
 *
 * This is the entry point `retime` uses: the sequence comes off the draft, so
 * the resolved timeline cannot disagree with the plan the draft was written to.
 */
/**
 * The longest runtime a given number of claims can honestly carry.
 *
 * Walks the tiers downward and returns the first whose beat sequence this many
 * claims can fill. `null` when even the 30s floor cannot be met — at which point
 * the answer is "add material to the brief", not a shorter video.
 *
 * Lives here rather than in `constraints.ts` so the refusal and the suggestion
 * are computed from one table. Two implementations of "what does this script
 * support" would drift, and the symptom would be a `ContentTooThin` that
 * recommends a duration which then also refuses.
 */
export function suggestedDurationFor(claimCount: number): number | null {
  if (claimCount <= 0) return null;
  for (const candidate of [120, 105, 90, 75, 60, 45, 30]) {
    if (claimsRequired(beatSequence(candidate)) <= claimCount) return candidate;
  }
  return null;
}

export function allocateSequence(
  ids: readonly BeatId[],
  options: AllocateOptions,
  tier: Tier = tierFor(options.targetSec),
): Allocation {
  const notes: string[] = [];
  const sequence = [...ids];

  /*
   * The refusal is up front, not a leftover-budget condition.
   *
   * This originally fired only when every elastic beat sat at its maximum and
   * budget still remained — which never happens: Tier A has 23.5s of budget
   * against 57s of elastic ceiling, Tier D 104.5s against 119s. The branch was
   * unreachable at every tier, so the workbook's central refusal was dead code
   * and a two-claim script asked to fill 120s was silently padded.
   *
   * What item 12 actually asks is a question about the *script*, answerable
   * before any arithmetic: "Beat count should be driven by how many distinct
   * claims the script actually contains, not by the duration slider. If the
   * prompt yields two selling points and the user asked for 120 seconds, the
   * honest output is 'your script supports 45 seconds'."
   */
  const needed = claimsRequired(sequence);
  if (options.claimCount < needed) {
    throw new ContentTooThin({
      targetSec: options.targetSec,
      claimsFound: options.claimCount,
      claimsNeeded: needed,
      suggestedSec: suggestedDurationFor(options.claimCount),
      detail:
        `Tier ${tier} is ${sequence.filter(id => BEATS[id].consumesClaim).length} proof-carrying ` +
        `beat(s) and each one needs its own claim to be about.`,
    });
  }

  /* ── step 3: budget ── */

  const totalSec = resolveTotalDuration(options.targetSec, options.music);
  if (Math.abs(totalSec - options.targetSec) > 1e-6) {
    notes.push(
      `total runtime snapped to ${totalSec.toFixed(3)}s, the nearest musical resolution within ` +
      `${MUSICAL_RESOLUTION_WINDOW_SEC}s of the ${options.targetSec}s target (workbook item 14)`,
    );
  }

  /* ── steps 4-7: the length of each beat ── */

  const durations = balance(sequence, totalSec, options, notes);

  /* ── step 8: snap beat boundaries to music section boundaries ── */

  const spans = layout(sequence, durations);
  const snapped = options.music
    ? snapToSections(spans, options, notes)
    : spans.map(s => ({ ...s, snappedToSection: false }));

  /* ── step 9: shots ── */

  let shotCursor = 0;
  const beats: AllocatedBeat[] = snapped.map(span => {
    const beat = BEATS[span.id];
    const shots = distributeShots(span.startSec, span.durationSec, beat, options.minShotSec, shotCursor);
    shotCursor += shots.length;
    if (shots.some(s => s.belowFloor)) {
      notes.push(
        `${span.key}: the density table's ${beat.shots.min}-${beat.shots.max} shots at ` +
        `${beat.shots.avgMinSec}-${beat.shots.avgMaxSec}s cannot fit ${span.durationSec.toFixed(2)}s ` +
        `above the ${options.minShotSec}s floor; shot.density-vs-content will report the gap`,
      );
    }
    return {
      key: span.key,
      id: span.id,
      occurrence: span.occurrence,
      startSec: span.startSec,
      durationSec: span.durationSec,
      snappedToSection: span.snappedToSection,
      shots,
      densityBand: { ...beat.shots },
    };
  });

  return {
    tier,
    targetSec: options.targetSec,
    totalSec,
    beats,
    totalShots: beats.reduce((sum, b) => sum + b.shots.length, 0),
    notes,
  };
}

/* ─────────────── steps 4-7 ─────────────── */

interface Slot {
  id: BeatId;
  beat: Beat;
  /** Off the top of the budget: FIXED beats and the CTA's runtime share. */
  fixedSec: number | null;
  min: number;
  max: number;
  weight: number;
  duration: number;
}

function makeSlots(ids: readonly BeatId[], totalSec: number): Slot[] {
  return ids.map(id => {
    const beat = BEATS[id];

    // Step 4: FIXED beats take their ideal off the top. The CTA's "ideal" is a
    // share of runtime rather than a constant — see library.ts for why.
    let fixedSec: number | null = null;
    if (beat.scaling === 'fixed') {
      if (beat.shareOfRuntime) {
        const share = beat.shareOfRuntime;
        const wanted = totalSec * share.ideal;
        const low = Math.max(totalSec * share.min, share.absoluteMinSec);
        const high = totalSec * share.max;
        fixedSec = clamp(Math.max(wanted, share.absoluteMinSec), low, Math.max(low, high));
      } else {
        fixedSec = beat.idealSec ?? beat.minSec;
      }
    }

    return {
      id,
      beat,
      fixedSec,
      min: fixedSec ?? beat.minSec,
      max: fixedSec ?? beat.maxSec,
      weight: beat.weight,
      duration: fixedSec ?? 0,
    };
  });
}

/**
 * Steps 4–7. Returns one duration per entry of `ids`, summing to `totalSec`.
 *
 * The redistribution is the same fixed-point loop `fitToTarget` in retime.ts
 * uses, and for the same reason: clamping a beat to its min or max frees or
 * consumes time, which changes the effective scale factor for everything else.
 */
function balance(
  ids: BeatId[],
  totalSec: number,
  options: AllocateOptions,
  notes: string[],
): number[] {
  for (let attempt = 0; ; attempt++) {
    const slots = makeSlots(ids, totalSec);
    const fixedTotal = slots.filter(s => s.fixedSec !== null).reduce((sum, s) => sum + s.duration, 0);
    const flexible = slots.filter(s => s.fixedSec === null);
    const budget = totalSec - fixedTotal;

    const weightTotal = flexible.reduce((sum, s) => sum + s.weight, 0);
    if (flexible.length === 0 || weightTotal <= 0) {
      // Only fixed beats. Nothing to stretch; report the mismatch honestly.
      if (Math.abs(budget) > EPSILON) {
        notes.push(`no elastic beat can absorb ${budget.toFixed(2)}s; the CTA takes the remainder`);
        const last = slots[slots.length - 1];
        if (last) last.duration = round3(last.duration + budget);
      }
      return slots.map(s => round3(s.duration));
    }

    /* step 5: by weight, clamped */
    for (const slot of flexible) {
      slot.duration = clamp((budget * slot.weight) / weightTotal, slot.min, slot.max);
    }

    let passes = 0;
    for (; passes < MAX_BALANCE_PASSES; passes++) {
      const sum = flexible.reduce((acc, s) => acc + s.duration, 0);
      const delta = budget - sum;
      if (Math.abs(delta) < EPSILON) break;

      const adjustable = flexible.filter(s =>
        delta > 0 ? s.duration < s.max - EPSILON : s.duration > s.min + EPSILON,
      );
      if (adjustable.length === 0) break;

      const adjustableSum = adjustable.reduce((acc, s) => acc + s.duration, 0);
      if (adjustableSum <= 0) break;

      for (const slot of adjustable) {
        slot.duration = clamp(slot.duration + delta * (slot.duration / adjustableSum), slot.min, slot.max);
      }
    }

    const leftover = budget - flexible.reduce((acc, s) => acc + s.duration, 0);

    /* step 6: surplus */
    if (leftover > EPSILON) {
      const needed = claimsRequired(ids) + 1;
      if (options.claimCount >= needed && attempt < ids.length) {
        insertProofBlock(ids);
        notes.push(
          `${leftover.toFixed(2)}s of budget left after every elastic beat hit its maximum; ` +
          `added a repeatable proof block (claim ${needed} of ${options.claimCount})`,
        );
        continue;
      }
      throw new ContentTooThin({
        targetSec: options.targetSec,
        claimsFound: options.claimCount,
        claimsNeeded: needed,
        suggestedSec: suggestedDurationFor(options.claimCount),
        detail:
          `${leftover.toFixed(2)}s cannot be filled without padding: every elastic beat is already ` +
          'at its maximum and there is no unused claim to build another proof block from.',
      });
    }

    /* step 7: deficit — drop by priority */
    if (leftover < -EPSILON) {
      const dropAt = lowestPriorityDroppable(ids);
      if (dropAt >= 0 && attempt < ids.length) {
        notes.push(
          `${(-leftover).toFixed(2)}s over budget with every beat at its minimum; ` +
          `dropped ${ids[dropAt]} (drop priority ${BEATS[ids[dropAt]!]!.dropPriority})`,
        );
        ids.splice(dropAt, 1);
        continue;
      }
      // Nothing left to drop. Absorb into the largest elastic beat rather than
      // shipping a timeline whose parts do not add up to its whole.
      const victim = [...flexible].sort((a, b) => b.duration - a.duration)[0];
      if (victim) victim.duration = Math.max(0.1, victim.duration + leftover);
      notes.push(
        `${(-leftover).toFixed(2)}s over budget and nothing further to drop; ` +
        'absorbed into the longest elastic beat',
      );
    }

    return slots.map(s => round3(s.duration));
  }
}

/**
 * Where an extra proof block goes: immediately after the last existing one, so
 * the running order stays hook → tension → reveal → proof… → CTA.
 */
function insertProofBlock(ids: BeatId[]): void {
  const lastProof = ids.lastIndexOf('proof');
  if (lastProof >= 0) ids.splice(lastProof + 1, 0, 'proof');
  else ids.splice(Math.max(0, ids.length - 1), 0, 'proof');
}

/**
 * "drop by priority: social proof -> proof 3 -> breath 2 -> proof"
 *
 * Encoded as `dropPriority` in the library. Among equal priorities the *last*
 * instance goes first — dropping proof 3 before proof 1 is what the workbook's
 * ordering means.
 */
function lowestPriorityDroppable(ids: readonly BeatId[]): number {
  let best = -1;
  let bestPriority = Number.POSITIVE_INFINITY;
  for (let i = ids.length - 1; i >= 0; i--) {
    const beat = BEATS[ids[i]!]!;
    // Never drop the structural spine.
    if (beat.dropPriority >= 90) continue;
    if (beat.dropPriority < bestPriority) {
      bestPriority = beat.dropPriority;
      best = i;
    }
  }
  return best;
}

/* ─────────────── step 8 ─────────────── */

interface Span extends BeatInstance {
  startSec: number;
  durationSec: number;
}

function layout(ids: readonly BeatId[], durations: readonly number[]): Span[] {
  const instances = toInstances(ids);
  let cursor = 0;
  return instances.map((instance, i) => {
    const durationSec = round3(durations[i] ?? 0);
    const span = { ...instance, startSec: round3(cursor), durationSec };
    cursor = round3(cursor + durationSec);
    return span;
  });
}

/**
 * Beat boundaries take first claim on music section boundaries.
 *
 * Only internal boundaries move, so the total is preserved exactly — the move
 * trades time between two adjacent beats. A move is refused when either
 * neighbour would leave its `[min, max]`, or when the nearest section boundary
 * is further away than the profile's tolerance.
 */
function snapToSections(
  spans: Span[],
  options: AllocateOptions,
  notes: string[],
): Array<Span & { snappedToSection: boolean }> {
  const music = options.music!;
  const marks = [...new Set([...sectionBoundaries(music), ...music.hits])].sort((a, b) => a - b);
  const out = spans.map(s => ({ ...s, snappedToSection: false }));
  if (marks.length === 0) return out;

  const total = out.reduce((sum, s) => sum + s.durationSec, 0);

  for (let i = 1; i < out.length; i++) {
    const prev = out[i - 1]!;
    const cur = out[i]!;
    const boundary = cur.startSec;

    let nearest = marks[0]!;
    for (const mark of marks) {
      if (Math.abs(mark - boundary) < Math.abs(nearest - boundary)) nearest = mark;
    }
    const move = nearest - boundary;
    if (move === 0 || Math.abs(move) > options.sectionSnapToleranceSec) continue;
    if (nearest <= prev.startSec || nearest >= total) continue;

    const newPrev = round3(nearest - prev.startSec);
    const newCur = round3(cur.startSec + cur.durationSec - nearest);
    const prevBeat = BEATS[prev.id]!;
    const curBeat = BEATS[cur.id]!;
    if (newPrev < beatFloor(prevBeat, total) - EPSILON || newPrev > beatCeiling(prevBeat, total) + EPSILON) continue;
    if (newCur < beatFloor(curBeat, total) - EPSILON || newCur > beatCeiling(curBeat, total) + EPSILON) continue;

    prev.durationSec = newPrev;
    cur.startSec = round3(nearest);
    cur.durationSec = newCur;
    cur.snappedToSection = true;
  }

  const moved = out.filter(s => s.snappedToSection).length;
  if (moved > 0) {
    notes.push(`${moved} beat boundary(ies) moved onto a music section boundary or hit (step 8)`);
  }
  return out;
}

const beatFloor = (beat: Beat, total: number): number =>
  beat.shareOfRuntime ? Math.max(total * beat.shareOfRuntime.min, beat.shareOfRuntime.absoluteMinSec) : beat.minSec;

const beatCeiling = (beat: Beat, total: number): number =>
  beat.shareOfRuntime ? total * beat.shareOfRuntime.max : beat.maxSec;

/* ─────────────── step 9 ─────────────── */

/**
 * Shot count and shot lengths inside one beat.
 *
 * The count comes from the density table's average band, not from its shot
 * band: `round(beatDuration / midAverage)`, then clamped. The upper clamp is
 * allowed to *stretch past* the tabulated maximum when holding to it would push
 * the average shot beyond `avgMaxSec` — which is the only way the CTA's "1 shot
 * @ 2.5–4s" row and the "CTA is 8–12% of runtime" anchor can both be true at
 * 120s. The lower clamp is allowed to shrink below the tabulated minimum when
 * holding to it would break the 32-frame floor.
 *
 * Lengths then vary around the average by the fixed cycle at the top of this
 * file, so no two neighbours land within 10% of each other.
 */
function distributeShots(
  startSec: number,
  durationSec: number,
  beat: Beat,
  minShotSec: number,
  globalShotIndex: number,
): AllocatedShot[] {
  const { min, max, avgMinSec, avgMaxSec } = beat.shots;
  const mid = (avgMinSec + avgMaxSec) / 2;

  const stretchedMax = Math.max(max, Math.ceil(durationSec / avgMaxSec));
  let count = clamp(Math.round(durationSec / mid), min, stretchedMax);
  count = Math.max(1, Math.round(count));

  // The floor is a hard rule (item 6); the tabulated count is a preference.
  // Shed shots until the shortest one clears the floor, but never go below one.
  const shortestAt = (n: number): number => (durationSec / n) * MIN_VARIANCE_MULTIPLIER;
  while (count > 1 && shortestAt(count) < minShotSec - 1e-6) count -= 1;

  const belowFloor = shortestAt(count) < minShotSec - 1e-6;

  const multipliers: number[] = [];
  for (let i = 0; i < count; i++) {
    multipliers.push(VARIANCE_CYCLE[(globalShotIndex + i) % VARIANCE_CYCLE.length]!);
  }
  const multiplierTotal = multipliers.reduce((a, b) => a + b, 0);

  const shots: AllocatedShot[] = [];
  let cursor = startSec;
  for (let i = 0; i < count; i++) {
    const raw = (durationSec * multipliers[i]!) / multiplierTotal;
    const duration = round3(raw);
    shots.push({ index: i, durationSec: duration, startSec: round3(cursor), belowFloor });
    cursor = round3(cursor + duration);
  }

  // Rounding residual goes on the longest shot, where a millisecond is least
  // visible and cannot push a short shot back under the floor.
  const sum = shots.reduce((acc, s) => acc + s.durationSec, 0);
  const residual = round3(durationSec - sum);
  if (Math.abs(residual) >= 0.001 && shots.length > 0) {
    let longest = 0;
    for (let i = 1; i < shots.length; i++) {
      if (shots[i]!.durationSec > shots[longest]!.durationSec) longest = i;
    }
    shots[longest]!.durationSec = round3(shots[longest]!.durationSec + residual);
    let re = startSec;
    for (const shot of shots) {
      shot.startSec = round3(re);
      re = round3(re + shot.durationSec);
    }
  }

  return shots;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);
