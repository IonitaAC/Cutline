/**
 * The repair pass — workbook item 4.
 *
 * "…then a repair pass that nudges durations and cut points until violations
 * clear **while total runtime stays locked at target**."
 *
 * ## Why this is not `Rule.autofix`
 *
 * The linter already has a validate-then-repair loop, and `runLint` runs it:
 * check → autofix → re-check → demote anything the fix did not resolve. That
 * loop is right for what it does, and wrong for this, because every autofix is
 * *local*. `text.min-on-screen` lengthens the scene it is looking at and stops
 * thinking. Nothing conserves time, so the piece silently grows.
 *
 * Repair has a global invariant — `totalDurationSec` does not move — so granting
 * one shot 0.3s means finding 0.3s somewhere else, and the somewhere else has
 * its own floors. That is a different shape of problem and it needs its own loop.
 *
 * Gate 1 amendment A4 follows from the same fact: running both loops over one
 * timeline makes them fight. `edl`-phase rules therefore never define `autofix`
 * (except `transition.motion-match`, which rewrites a transition *type* and so
 * cannot contend for time). Here, **repair owns every duration change**.
 *
 * ## The invariant, precisely
 *
 * `totalDurationSec` is preserved to within `TOTAL_EPSILON`, and scene starts are
 * always recomputed as a prefix sum — so the timeline can never develop a gap or
 * an overlap no matter how badly a pass behaves. What is *not* preserved is the
 * beat grid: a repaired boundary may fall off it, and `retime`'s snapped offsets
 * are recomputed afterwards so the report tells the truth about where cuts
 * actually landed.
 */
import type { StoryboardResolved, SceneResolved } from '../schema/storyboard.js';
import type { StyleProfile } from '../schema/style.js';
import type { MusicBed } from '../schema/music.js';
import { nearestGridTime } from '../schema/music.js';
import { secToFrames } from '../schema/edl.js';
import { BEATS } from '../beats/library.js';
import { TEMPLATES } from '../compose/registry.js';
import { EDL_RULES } from '../lint/rules.edl.js';
import type { Finding, LintContext, RepairSuggestion } from '../lint/types.js';
import { legibilityFloorSec } from './retime.js';
import { effectiveRange, round3 } from './pacing.js';

/**
 * Six.
 *
 * Each pass can only move time between shots, so the sequence either converges
 * or oscillates between two states that each satisfy different rules. Six is
 * enough to settle the first and cheap enough to abandon the second — the same
 * reasoning as `fitToTarget`'s five-pass fixed point, which this deliberately
 * mirrors rather than inventing a new convergence story.
 */
export const MAX_REPAIR_PASSES = 6;

/** Total runtime may drift by this much across the whole pass. Half a frame. */
const TOTAL_EPSILON = 1 / 60;

export interface AppliedRepair {
  pass: number;
  sceneId: string;
  ruleId: string;
  fromSec: number;
  toSec: number;
  /** Where the time came from, or went to. */
  donors: { sceneId: string; deltaSec: number }[];
}

export interface RepairResult {
  storyboard: StoryboardResolved;
  applied: AppliedRepair[];
  /** Findings still standing when the loop stopped. */
  unresolved: Finding[];
  passes: number;
  converged: boolean;
  warnings: string[];
}

/** The shortest this shot may legally be: template floor and legibility floor. */
function floorFor(scene: SceneResolved, style: StyleProfile): number {
  const range = effectiveRange(TEMPLATES[scene.template].manifest, style);
  const legibility = legibilityFloorSec(scene.template, scene.slots, style);
  return Math.max(range.min, legibility.words > 0 ? legibility.sec : 0);
}

function ceilingFor(scene: SceneResolved, style: StyleProfile): number {
  return effectiveRange(TEMPLATES[scene.template].manifest, style).max;
}

/**
 * Can this shot's length be changed at all?
 *
 * A `vo_driven` shot is as long as the speech measured in it. §8: "VO is never
 * truncated. If a vo_driven scene does not fit the target duration, the target
 * loses." Repair does not get to overrule that — it is the one thing in the
 * pipeline that outranks the runtime.
 */
function movable(scene: SceneResolved): boolean {
  return scene.durationPolicy !== 'vo_driven';
}

/**
 * Find `needed` seconds among the donors, nearest first.
 *
 * Nearest first because a boundary that moves inside one beat disturbs one beat.
 * Taking the time from the far end of the piece would satisfy the arithmetic and
 * wreck the pacing somewhere nobody was looking — the kind of fix that passes a
 * check and fails a viewing.
 */
function collect(
  scenes: SceneResolved[],
  targetIndex: number,
  needed: number,
  style: StyleProfile,
  touched: ReadonlySet<string>,
  /**
   * Shots a rule has already fixed. They do not fund anyone else's fix.
   *
   * Protecting a claimed shot from being a *target* was not enough: it could
   * still be raided as a *donor*, and repair spent passes undoing itself. On a
   * 75s piece `rhythm.act-boundary-nudge` gave s31 0.17s in pass 1 and
   * `beat.cta-share` took exactly that 0.17s back out of s31 in pass 2. Both are
   * priority 1, so neither outranked the other — the loop simply had no memory
   * that the seconds were spoken for.
   */
  claimed: ReadonlyMap<string, number>,
  /**
   * `'after'` restricts donors to shots later in the piece. See
   * `RepairSuggestion.fundFrom` — for a suggestion that is really moving the
   * boundary at the end of the target, funding it from earlier in the timeline
   * cancels the move exactly and the cut does not budge.
   */
  fundFrom: 'either' | 'after' = 'either',
): { sceneId: string; deltaSec: number }[] {
  const donors: { sceneId: string; deltaSec: number }[] = [];
  let outstanding = needed;

  const order = scenes
    .map((scene, index) => ({ scene, index }))
    .filter(({ index }) => index !== targetIndex)
    .filter(({ index }) => (fundFrom === 'after' ? index > targetIndex : true))
    .sort((a, b) => Math.abs(a.index - targetIndex) - Math.abs(b.index - targetIndex));

  for (const { scene } of order) {
    if (Math.abs(outstanding) < 1e-6) break;
    if (!movable(scene) || touched.has(scene.id) || claimed.has(scene.id)) continue;

    // Taking time (outstanding > 0) is bounded by the donor's floor; giving it
    // back is bounded by the donor's ceiling.
    const room = outstanding > 0
      ? scene.durationSec - floorFor(scene, style)
      : scene.durationSec - ceilingFor(scene, style);
    if (outstanding > 0 ? room <= 1e-6 : room >= -1e-6) continue;

    const take = outstanding > 0
      ? Math.min(outstanding, room)
      : Math.max(outstanding, room);
    donors.push({ sceneId: scene.id, deltaSec: -take });
    outstanding -= take;
  }

  return Math.abs(outstanding) < 1e-6 ? donors : [];
}

/**
 * Rebuild starts as a prefix sum, so a gap or overlap is structurally impossible,
 * and re-clamp every movable shot to its own floor on the way through.
 *
 * The clamp is a safety net rather than the primary guarantee: `collect` already
 * refuses to take a donor below its floor. But the floor was being enforced only
 * at the moment time is *taken*, and `round3` afterwards could still land a
 * shot a few milliseconds under — observed as a 1.076s shot reported by
 * `shot.min-duration` as "under the 1.08s minimum", which is a confusing way for
 * a repair pass to fail. Making it structural here means no arithmetic anywhere
 * upstream can produce a sub-floor shot, whatever it does.
 *
 * Clamping upward adds time, so it can move the total. It is bounded by a few
 * milliseconds per shot and the caller's `TOTAL_EPSILON` check catches anything
 * larger.
 */
/**
 * Puts act boundaries back on the grid, after the repair loop has stopped
 * moving things.
 *
 * ## Why this is here and not only in `retime`
 *
 * `retime` aligns act boundaries between `fitToTarget` and `quantize`, which is
 * the only place the *first* alignment can work — see `alignActBoundaries`. That
 * gets the boundary onto the grid, and then this file takes it off again: the
 * header two hundred lines up says so outright — *"what is not preserved is the
 * beat grid: a repaired boundary may fall off it"*.
 *
 * Measured on `partnership-announcement`, which is what turned this from a
 * prediction into a fix: `retime` moved s34's boundary exactly onto the grid
 * (`delta=-0.0970`, compensated to the millisecond), the repair loop then moved
 * it to **+4 frames**, and the case failed `rhythm.act-boundary-on-grid` by one
 * frame outside a -3..+1 window. Both halves were behaving correctly and the
 * result was still wrong, which is why `SESSION-LOG-2026-08-28.md` §9 names
 * surviving repair as a constraint in its own right rather than a detail.
 *
 * So the alignment runs again, last, once the rules have finished arguing.
 *
 * ## Why it cannot undo the repairs it follows
 *
 * It moves time only between **movable** shots and only inside
 * `floorFor`..`ceilingFor` — the same bounds every repair above respects, and
 * `floorFor` already includes the legibility floor that `text.min-on-screen`
 * repairs to. A shot repair just lengthened for legibility therefore cannot be
 * shortened past that floor to buy a beat.
 *
 * Total runtime is conserved the same way `retime` conserves it: the flexible
 * run before the boundary grows by exactly what the run after it gives up. The
 * invariant check at the end of `repair` covers this pass too, deliberately —
 * if this drifts, that warning fires.
 */
function realignActBoundaries(
  sb: StoryboardResolved,
  style: StyleProfile,
  music: MusicBed,
  warnings: string[],
): boolean {
  const scenes = sb.scenes;

  /* The cut *into* an act beat — the same test retime and quantize use. */
  const targets: number[] = [];
  for (let i = 1; i < scenes.length; i++) {
    if (BEATS[scenes[i]!.beatId].countsTowardOnBeat !== 'error') continue;
    if (scenes[i]!.beatId === scenes[i - 1]!.beatId) continue;
    targets.push(i);
  }
  if (targets.length === 0) return false;

  const EPS = 0.005;
  const roomOf = (scene: SceneResolved, up: boolean): number => {
    if (!movable(scene)) return 0;
    return up
      ? Math.max(0, ceilingFor(scene, style) - scene.durationSec)
      : Math.max(0, scene.durationSec - floorFor(scene, style));
  };

  /** Moves `want` seconds into `pool`, in proportion to room. Returns what moved. */
  const shift = (pool: SceneResolved[], want: number): number => {
    let remaining = want;
    for (let pass = 0; pass < MAX_REPAIR_PASSES && Math.abs(remaining) > EPS; pass++) {
      const up = remaining > 0;
      const room = pool.map(scene => roomOf(scene, up));
      const total = room.reduce((a, b) => a + b, 0);
      if (total <= EPS) break;
      const step = up ? Math.min(remaining, total) : Math.max(remaining, -total);
      for (let k = 0; k < pool.length; k++) {
        if (room[k]! <= 0) continue;
        const scene = pool[k]!;
        const wanted = scene.durationSec + step * (room[k]! / total);
        const next = Math.min(Math.max(wanted, floorFor(scene, style)), ceilingFor(scene, style));
        remaining -= next - scene.durationSec;
        scene.durationSec = next;
      }
    }
    return want - remaining;
  };

  /*
   * The opening hook never pays for this.
   *
   * `pacing.hook-timing` puts a hard deadline on where the hook ends — 1.5s on
   * `rapid-trailer` — so its shots are not spare time even when their ranges say
   * they are. Funding a boundary out of them is how `event-recap`'s hook went
   * from 1.475s to 1.529s and tripped that rule while fixing the boundary: one
   * rule paying for another, which is the trade this pass is supposed to refuse.
   *
   * So donors start after it. Everything downstream of the opening hook is still
   * available, which in practice is all but two or three shots.
   */
  let openingHookEnd = 0;
  while (openingHookEnd < scenes.length && scenes[openingHookEnd]!.beatId === scenes[0]!.beatId) {
    openingHookEnd += 1;
  }

  let changed = false;
  let donorFloor = openingHookEnd;
  for (const i of targets) {
    const scene = scenes[i]!;
    const boundary = scenes.slice(0, i).reduce((sum, s) => sum + s.durationSec, 0);
    const nearest = nearestGridTime(music, style.pacing.quantizeTo, boundary);
    if (!nearest) continue;

    const delta = nearest.deltaSec;
    if (Math.abs(delta) < EPS) {
      donorFloor = i;
      continue;
    }

    const before = scenes.slice(donorFloor, i).filter(movable);
    const after = scenes.slice(i).filter(movable);
    const need = Math.abs(delta);
    const room = Math.min(
      before.reduce((sum, s) => sum + roomOf(s, delta > 0), 0),
      after.reduce((sum, s) => sum + roomOf(s, delta < 0), 0),
    );

    if (room < need - EPS) {
      warnings.push(
        `${scene.id}: act boundary into ${scene.beatId} sits ${secToFrames(-delta)} frame(s) off the grid ` +
        `after repair and was left there — moving it needs ${need.toFixed(2)}s and the movable shots either ` +
        `side have ${room.toFixed(2)}s inside their floors`,
      );
      donorFloor = i;
      continue;
    }

    const moved = shift(before, delta);
    shift(after, -moved);
    donorFloor = i;
    if (Math.abs(moved) > EPS) changed = true;
  }

  return changed;
}

function resequence(scenes: SceneResolved[], style: StyleProfile): number {
  let cursor = 0;
  for (const scene of scenes) {
    if (movable(scene)) {
      scene.durationSec = Math.min(
        Math.max(scene.durationSec, floorFor(scene, style)),
        ceilingFor(scene, style),
      );
    }
    scene.startSec = round3(cursor);
    scene.durationSec = round3(scene.durationSec);
    cursor += scene.durationSec;
  }
  return round3(cursor);
}

/** Recompute beat spans and signed on-beat offsets after boundaries have moved. */
function refresh(sb: StoryboardResolved, music: MusicBed | null, style: StyleProfile): void {
  for (const span of sb.beats) {
    const members = span.sceneIds
      .map(id => sb.scenes.find(s => s.id === id))
      .filter((s): s is SceneResolved => Boolean(s));
    if (members.length === 0) continue;
    span.startSec = members[0]!.startSec;
    span.durationSec = round3(
      members[members.length - 1]!.startSec + members[members.length - 1]!.durationSec - span.startSec,
    );
  }

  sb.scenes.forEach((scene, i) => {
    if (i === 0 || !music || BEATS[scene.beatId].countsTowardOnBeat === 'excluded') {
      scene.onBeatOffsetFrames = i === 0 ? null : scene.onBeatOffsetFrames;
      if (BEATS[scene.beatId].countsTowardOnBeat === 'excluded' || i === 0) {
        scene.onBeatOffsetFrames = null;
      }
      return;
    }
    const nearest = nearestGridTime(music, style.pacing.quantizeTo, scene.startSec);
    scene.onBeatOffsetFrames = nearest ? secToFrames(scene.startSec - nearest.time) : null;
  });
}

/**
 * Nudge the timeline until `validate(edl)` stops complaining, or give up loudly.
 *
 * Runs **inside** the resolve step (Gate 1 amendment A5), never as a later patch
 * on a written file: `storyboard.v{N}.json` is regenerated by every recompose, so
 * a repair applied afterwards would be silently discarded the next time anyone
 * touched the run.
 */
export function repair(
  storyboard: StoryboardResolved,
  style: StyleProfile,
  music: MusicBed | null,
): RepairResult {
  const sb = structuredClone(storyboard);
  const applied: AppliedRepair[] = [];
  const warnings: string[] = [];
  const originalTotal = sb.totalDurationSec;

  /*
   * The best priority that has claimed each shot, across the whole run.
   *
   * `touched` stops two rules fighting inside one pass; this stops them
   * alternating between passes, which is the same oscillation one level up and
   * is what burned the 6-pass cap on a 75s piece: `rhythm.act-boundary-nudge`
   * (priority 1) moved s31 to 2.37s to pull a cut onto the grid, and
   * `shot.density-vs-content` (priority 2) moved it back to 2.20s on the next
   * pass, forever.
   *
   * The `priority` field already says which of those matters more. Honouring it
   * across passes rather than only within one means a lower-priority rule cannot
   * undo a higher-priority fix — it simply keeps reporting, which is the honest
   * outcome: the shot is outside its density band *because* the act boundary
   * needed it there, and both facts belong in the report.
   */
  const claimed = new Map<string, number>();

  /*
   * One attempt per rule per shot, for the whole run.
   *
   * Each pass re-runs every rule, so a rule that fires on the same shot again
   * asks again, and repair obliges. Individually every step is legitimate and
   * signed correctly; together they walk in a circle. Measured on the 75s case:
   * s31 went 2.20 -> 2.37 -> 2.30 -> 2.23 -> 2.20 across four passes and ended
   * exactly where it started, burning most of the cap.
   *
   * The pass cap already bounds the damage, but it bounds it by exhaustion —
   * which is why that run reported "hit its 6-pass cap with 17 findings
   * standing" when the real answer was "one boundary cannot be fixed". A rule
   * that has had its go at a shot and left the finding standing is not going to
   * do better on the fourth ask; letting it try is how a converged timeline gets
   * reported as an unconverged one.
   */
  const attempted = new Set<string>();

  let pass = 0;
  let unresolved: Finding[] = [];
  let converged = false;

  for (; pass < MAX_REPAIR_PASSES; pass++) {
    const ctx: LintContext = { phase: 'edl', style, resolved: sb, music };
    const findings = EDL_RULES.flatMap(rule => rule.check(ctx));
    unresolved = findings;

    // Highest priority first, then the largest ask — a rule that wants 2s is
    // reporting a worse problem than one that wants 40ms.
    const suggestions = findings
      .map(f => f.suggest)
      .filter((s): s is RepairSuggestion => Boolean(s) && Math.abs(s!.deltaSec) > 1e-3)
      .sort((a, b) => (a.priority ?? 5) - (b.priority ?? 5) || Math.abs(b.deltaSec) - Math.abs(a.deltaSec));

    if (suggestions.length === 0) {
      converged = true;
      break;
    }

    let changedThisPass = false;

    /*
     * One shot moves at most once per pass, and a shot that moved cannot also
     * fund someone else's move in the same pass.
     *
     * Without this the rules fight each other inside a single pass, which is the
     * same failure A4 describes between the autofix loop and this one, one level
     * down. Observed on a 75s piece:
     *
     *   repair(rhythm.act-boundary-nudge): s31 2.20s -> 2.37s, funded by s42
     *   repair(shot.density-vs-content):   s31 2.37s -> 2.20s, funded by s30
     *
     * The act boundary was fixed and then un-fixed four lines later, and the
     * pass reported both as applied while the timeline ended where it started —
     * so the finding survived to the report looking like repair had never tried.
     *
     * Suggestions are already sorted by priority, so the highest-priority claim
     * on a shot wins the pass and the rest wait. A later pass re-runs every rule
     * against the new timeline, so nothing is silently dropped — it is deferred,
     * and if it still matters it will be asked for again.
     */
    const touched = new Set<string>();

    for (const suggestion of suggestions) {
      if (touched.has(suggestion.sceneId)) continue;
      const ruleId = findings.find(f => f.suggest === suggestion)?.ruleId ?? 'unknown';
      /*
       * Keyed by **direction**, not just rule and scene.
       *
       * One attempt per rule per shot was meant to stop the loop re-trying a fix
       * that did not take. It also stopped a rule correcting its **own
       * overshoot**, which is a different thing and a real one: on `event-recap`,
       * `rhythm.act-boundary-nudge` moved a cut that was 5 frames early, landed
       * it 5 frames *late*, and was then refused on both of the next two passes —
       *
       *   pass4  asks +0.167  applied
       *   pass5  asks -0.133  skipped, already attempted
       *   pass6  asks -0.167  skipped, already attempted
       *
       * — so the pass finished having made the boundary worse than it found it,
       * and `rhythm.act-boundary-on-grid` blocked the render over damage repair
       * had done itself.
       *
       * Including the sign gives each direction one attempt, so a fix may be
       * corrected exactly once and never ping-pong: at most two applications per
       * rule per shot, and the second can only be the reverse of the first.
       */
      const attemptKey = `${ruleId}:${suggestion.sceneId}:${Math.sign(suggestion.deltaSec)}`;
      if (attempted.has(attemptKey)) continue;
      const priority = suggestion.priority ?? 5;
      const heldBy = claimed.get(suggestion.sceneId);
      if (heldBy !== undefined && heldBy < priority) continue;
      const index = sb.scenes.findIndex(s => s.id === suggestion.sceneId);
      if (index < 0) continue;
      const scene = sb.scenes[index]!;
      if (!movable(scene)) continue;

      // Clamp the ask against this shot's own limits before asking anyone to
      // fund it. A suggestion is advisory; the floors are not.
      const floor = floorFor(scene, style);
      const ceiling = ceilingFor(scene, style);
      const wanted = Math.min(Math.max(scene.durationSec + suggestion.deltaSec, floor), ceiling);
      const delta = wanted - scene.durationSec;
      if (Math.abs(delta) < 1e-3) continue;

      /*
       * Refuse a change the clamp has turned around.
       *
       * A suggestion is a direction as much as a size. When a shot already sits
       * below its own floor, clamping "shorten by 67ms" against that floor
       * produces "lengthen by 170ms" — the opposite of what the rule asked, and
       * in the one case this was found on, it moved the cut *further* off the
       * grid while reporting itself as a fix.
       *
       * Measured on a 75s piece: s31 sat at 2.20s under a legibility floor of
       * 2.37s, `rhythm.act-boundary-nudge` asked for -0.067s, and repair applied
       * +0.17s. Nothing downstream could tell that the fix had been inverted,
       * because `applied` only records that a change happened.
       *
       * The honest outcome is to leave the finding standing: this shot cannot
       * move the way the rule needs, and saying so is more useful than a change
       * in the wrong direction.
       */
      if (Math.sign(delta) !== Math.sign(suggestion.deltaSec)) continue;

      const donors = collect(sb.scenes, index, delta, style, touched, claimed, suggestion.fundFrom ?? 'either');
      if (donors.length === 0) continue;   // nobody can fund it; the finding stands

      const from = scene.durationSec;
      scene.durationSec = wanted;
      for (const donor of donors) {
        const d = sb.scenes.find(s => s.id === donor.sceneId)!;
        d.durationSec += donor.deltaSec;
      }

      attempted.add(attemptKey);
      applied.push({ pass: pass + 1, sceneId: scene.id, ruleId, fromSec: from, toSec: wanted, donors });
      touched.add(scene.id);
      claimed.set(scene.id, Math.min(priority, claimed.get(scene.id) ?? priority));
      for (const donor of donors) touched.add(donor.sceneId);
      changedThisPass = true;
    }

    if (!changedThisPass) break;

    sb.totalDurationSec = resequence(sb.scenes, style);
    refresh(sb, music, style);
  }

  /*
   * Last: put the act boundaries back where the loop above knocked them from.
   *
   * After the rules have stopped arguing, so nothing re-breaks it, and before
   * the invariant check below, so this pass is held to the same conservation
   * rule as everything else in this file.
   */
  if (music && realignActBoundaries(sb, style, music, warnings)) {
    sb.totalDurationSec = resequence(sb.scenes, style);
    refresh(sb, music, style);
  }

  /*
   * The invariant, checked rather than asserted.
   *
   * Every path above conserves time by construction, so a drift here means a
   * bug in this file — and a timeline that quietly ran long is precisely the
   * class of failure `renderFinal`'s duration assertion exists to catch after
   * 80 seconds of Chrome. Better to say so now.
   */
  const drift = sb.totalDurationSec - originalTotal;
  if (Math.abs(drift) > TOTAL_EPSILON) {
    warnings.push(
      `repair changed total runtime by ${drift.toFixed(3)}s (${originalTotal.toFixed(3)}s → ` +
      `${sb.totalDurationSec.toFixed(3)}s); it is supposed to conserve time exactly`,
    );
  }

  if (!converged && pass >= MAX_REPAIR_PASSES) {
    warnings.push(
      `repair hit its ${MAX_REPAIR_PASSES}-pass cap with ${unresolved.length} finding(s) standing; ` +
      'the timeline is the best it reached, not a clean one',
    );
  }

  return { storyboard: sb, applied, unresolved, passes: pass, converged, warnings };
}
