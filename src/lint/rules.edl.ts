/**
 * `validate(edl)` — workbook item 4.
 *
 * "Use EDL (list of clips with in/out, transitions, overlays, audio events), run
 * a deterministic validate(edl) -> list[Violation] with severity levels, then a
 * repair pass that nudges durations and cut points until violations clear while
 * total runtime stays locked at target."
 *
 * ## These rules do not autofix. Ever.
 *
 * Gate 1 amendment A4. `runLint` already does check → autofix → re-check, and
 * `repair()` does nudge → renormalise → re-check. Two loops mutating one
 * timeline fight: a rule extends a shot, repair takes the time back to hold the
 * total, the rule extends it again, and six passes are spent on a violation the
 * pair invented. So every rule here **reports**, and carries `suggest` — which
 * shot, and how many seconds it wants. Repair owns every mutation and is free to
 * grant none of it.
 *
 * ## Why a suggestion is a delta and not a duration
 *
 * Repair holds `totalDurationSec` constant, so time is conserved: a shot can only
 * be given seconds that another shot gives up. "This shot should be 1.4s" is not
 * actionable against that constraint; "+0.31s" can be weighed against every other
 * claim on the same budget.
 */
import type { SceneResolved } from '../schema/storyboard.js';
import type { StyleProfile } from '../schema/style.js';
import { DENSITY_BANDS } from '../schema/edl.js';
import { BEATS } from '../beats/library.js';
import { VARIANCE_CYCLE } from '../beats/allocator.js';
import { legibilityFloorSec } from '../retime/retime.js';
import { TEMPLATES } from '../compose/registry.js';
import { effectiveRange } from '../retime/pacing.js';
import { slotTextElements, wordCount, type Finding, type Rule } from './types.js';

/** Smallest multiplier in the allocator's variance cycle. See `densityVsContent`. */
const MIN_VARIANCE_MULTIPLIER = Math.min(...VARIANCE_CYCLE);

/** Shot `i`'s legal range under this profile, floor included. */
function rangeFor(scene: SceneResolved, style: StyleProfile): { min: number; max: number } {
  return effectiveRange(TEMPLATES[scene.template].manifest, style);
}

/**
 * The band a shot's length should sit in, from its information density.
 *
 * `text` is the one the workbook computes per shot rather than tabulating —
 * "readable text: read time plus buffer" — so it comes from the same
 * `legibilityFloorSec` the retime pass and `text.min-on-screen` use. One
 * definition of how fast a viewer reads, in one place.
 */
function bandFor(
  scene: SceneResolved,
  style: StyleProfile,
): { min: number; max: number } | null {
  if (scene.informationDensity === 'text') {
    const floor = legibilityFloorSec(scene.template, scene.slots, style);
    if (floor.words === 0) return null;
    return { min: floor.sec, max: floor.sec + style.lint.edl.text.maxHoldSec };
  }

  /*
   * The beat's own row wins over the density band where the two disagree.
   *
   * Item 7 tabulates length by information density; the shot-density table
   * tabulates it per beat. For most beats they agree. For **breath** they do
   * not, and flatly: a breath shot is atmospheric — nothing happens in it, that
   * is the point — but the density table gives breath 4–5s while `atmospheric`
   * says 0.8–1.5s. So every breath beat ever produced reported a violation, and
   * the rule was telling the pipeline off for obeying the workbook.
   *
   * The per-beat row is the more specific statement and the one the allocator
   * sized the beat from, so it is the authority here. `reveal` is the same shape
   * of case at 3–5s. This is why `shot.density-vs-content` fired 12 times on a
   * clean Tier D piece: not 12 defects, one modelling error.
   */
  const beat = BEATS[scene.beatId].shots;
  const density = DENSITY_BANDS[scene.informationDensity];
  if (!density) return { min: beat.avgMinSec, max: beat.avgMaxSec };
  return {
    min: Math.min(density.min, beat.avgMinSec),
    max: Math.max(density.max, beat.avgMaxSec),
  };
}

/**
 * Workbook item 7 — "Shot length scales with information density."
 *
 * Warn, not error, and with a tolerance, because two legitimate constraints
 * overrule this one and both are already enforced: the 32-frame floor from item
 * 6 lifts every escalation shot above its 0.4–0.8s band, and a `vo_driven` shot
 * is as long as the speech in it. Reporting those as errors would block renders
 * over decisions the pipeline made correctly. What this catches is the shot that
 * is long or short for no reason.
 */
const densityVsContent: Rule = {
  id: 'shot.density-vs-content',
  phase: 'edl',
  severity: 'warn',
  describe: 'Shot length outside the band its information density asks for',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb) return [];
    const tolerance = 1 + ctx.style.lint.edl.densityTolerancePct;
    const findings: Finding[] = [];

    for (const scene of sb.scenes) {
      // Speech decides its own length; §8 says the target loses to it, so this
      // rule certainly does.
      if (scene.durationPolicy === 'vo_driven') continue;
      const band = bandFor(scene, ctx.style);
      if (!band) continue;

      const range = rangeFor(scene, ctx.style);

      /*
       * The floor from item 6 outranks the band, at both ends.
       *
       * Calibration decision, 6 August: **the 1.08s floor stands, and it is not
       * lowered for proof or escalation.** That settles the three-way conflict
       * `src/beats/allocator.ts` documents — items 6, 7 and 8 cannot all hold —
       * in favour of item 6, and it has an arithmetic consequence that has to be
       * reflected here or this rule cries wolf.
       *
       * `VARIANCE_CYCLE`'s smallest multiplier is 0.82, so the shortest shot in a
       * beat is 0.82 × its average. For that shortest shot to clear the floor,
       * the *average* cannot be below `floor / 0.82` — 1.317s at a 1.08s floor.
       * A proof beat therefore cannot average anything inside its tabulated
       * 0.6–1.2s band, however it is allocated.
       *
       * So the ceiling rises to whatever the floor and the variance requirement
       * jointly force. Reporting a 1.32s proof shot as too long would be
       * reporting the deliberate consequence of a rule we chose to keep, on every
       * proof and escalation shot in every render — which is how a warning
       * becomes something people filter out. What still fires is a shot that is
       * long for a reason nobody asked for.
       */
      const min = Math.max(band.min, range.min);
      const forcedAverage = range.min / MIN_VARIANCE_MULTIPLIER;
      const max = Math.max(min, band.max, forcedAverage);

      if (scene.durationSec >= min / tolerance && scene.durationSec <= max * tolerance) continue;

      const wanted = scene.durationSec < min ? min : max;
      findings.push({
        ruleId: 'shot.density-vs-content',
        severity: 'warn',
        sceneId: scene.id,
        message:
          `${scene.id} is ${scene.durationSec.toFixed(2)}s; a ${scene.informationDensity} shot ` +
          `wants ${min.toFixed(2)}–${max.toFixed(2)}s`,
        values: { duration: scene.durationSec, min, max, density: scene.informationDensity },
        suggest: { sceneId: scene.id, deltaSec: wanted - scene.durationSec, priority: 2 },
      });
    }
    return findings;
  },
};

/**
 * Workbook item 8 — "Never two adjacent shots within 10% of the same duration.
 * Identical lengths kill rhythm. Force at least 15% variance between neighbours."
 *
 * This replaces `rhythm.monotony`, which measured the standard deviation of the
 * whole piece in grid units. That was the right idea in the wrong unit: beat
 * quantisation clusters durations on multiples of a beat, so the deviation
 * collapses even when the edit is genuinely varied, and a 2-3-4-3-2 beat pattern
 * scored as a slideshow. Comparing neighbours in real seconds does not have that
 * problem and is what the workbook actually asks for.
 */
const neighbourVariance: Rule = {
  id: 'shot.neighbour-variance',
  phase: 'edl',
  severity: 'warn',
  describe: 'Two adjacent shots are too close in length (profile: lint.edl.minNeighbourVariancePct)',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb) return [];
    const floorPct = ctx.style.lint.edl.neighbourVarianceFloorPct;
    const wantPct = ctx.style.lint.edl.minNeighbourVariancePct;
    const findings: Finding[] = [];

    for (let i = 1; i < sb.scenes.length; i++) {
      const prev = sb.scenes[i - 1]!;
      const scene = sb.scenes[i]!;
      // Both locked by speech: neither can move, so reporting it is noise.
      if (prev.durationPolicy === 'vo_driven' && scene.durationPolicy === 'vo_driven') continue;

      const larger = Math.max(prev.durationSec, scene.durationSec);
      const delta = Math.abs(prev.durationSec - scene.durationSec);
      if (larger <= 0 || delta / larger > floorPct) continue;

      // Push the shorter one further down, which is cheaper than growing the
      // longer one: time given back is time repair can spend elsewhere.
      const target = larger * (1 - wantPct);
      const victim = prev.durationSec <= scene.durationSec ? prev : scene;
      findings.push({
        ruleId: 'shot.neighbour-variance',
        severity: 'warn',
        sceneId: scene.id,
        message:
          `${prev.id} (${prev.durationSec.toFixed(2)}s) and ${scene.id} ` +
          `(${scene.durationSec.toFixed(2)}s) differ by ${((delta / larger) * 100).toFixed(0)}%; ` +
          `wants at least ${(wantPct * 100).toFixed(0)}%`,
        values: { previous: prev.durationSec, current: scene.durationSec, variancePct: delta / larger },
        suggest: { sceneId: victim.id, deltaSec: target - victim.durationSec, priority: 3 },
      });
    }
    return findings;
  },
};

/**
 * Workbook item 9 — "30s = 15 to 30 shots. Under 12 it drags, over 40 it's a
 * seizure. Same range roughly doubles for 60s."
 *
 * No suggestion attached: repair moves boundaries, it does not add or remove
 * shots. A piece with the wrong number of shots is a planning problem, and the
 * finding says so rather than pretending a nudge could fix it.
 */
const shotCountSanity: Rule = {
  id: 'shot.count-sanity',
  phase: 'edl',
  severity: 'warn',
  describe: 'Shot count outside the band for this runtime (profile: lint.edl.shotsPer30s)',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb) return [];
    const per30 = ctx.style.lint.edl.shotsPer30s;
    const units = sb.totalDurationSec / 30;
    const min = Math.round(per30.min * units);
    const max = Math.round(per30.max * units);
    const count = sb.scenes.length;
    if (count >= min && count <= max) return [];

    return [{
      ruleId: 'shot.count-sanity',
      severity: 'warn',
      message:
        `${count} shots across ${sb.totalDurationSec.toFixed(1)}s; the band is ${min}–${max}. ` +
        (count < min ? 'Under the floor it drags.' : 'Over the ceiling it reads as a seizure.'),
      values: { count, min, max, totalDurationSec: sb.totalDurationSec },
    }];
  },
};

/**
 * Workbook: "Hook ends by 4s absolute, always. Not 10% of runtime."
 *
 * Absolute is the whole point — a viewer's patience does not scale with the
 * runtime of the thing they are deciding whether to keep watching.
 */
const hookByFourSeconds: Rule = {
  id: 'beat.hook-by-4s',
  phase: 'edl',
  severity: 'error',
  describe: 'The hook beat runs past its absolute deadline (profile: lint.edl.hookEndsBySec)',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb) return [];
    const deadline = ctx.style.lint.edl.hookEndsBySec;
    const hook = sb.beats.find(b => b.beatId === 'hook');
    if (!hook) return [];

    const endsAt = hook.startSec + hook.durationSec;
    if (endsAt <= deadline + 1e-6) return [];

    const last = hook.sceneIds[hook.sceneIds.length - 1]!;
    return [{
      ruleId: 'beat.hook-by-4s',
      severity: 'error',
      sceneId: last,
      message:
        `the hook ends at ${endsAt.toFixed(2)}s; it must land by ${deadline.toFixed(1)}s absolute, ` +
        'at every runtime',
      values: { endsAt, deadline, shots: hook.sceneIds.length },
      suggest: { sceneId: last, deltaSec: deadline - endsAt, priority: 1 },
    }];
  },
};

/**
 * Workbook: "CTA occupies 8 to 12% of runtime, minimum 2.5s absolute."
 *
 * The percentage and the absolute floor are both binding, and at 30s they
 * disagree — 10% is 3.0s, which clears the floor, but 8% is 2.4s, which does
 * not. The floor wins, which is why it is written as an absolute.
 */
const ctaShare: Rule = {
  id: 'beat.cta-share',
  phase: 'edl',
  severity: 'error',
  describe: 'CTA is outside 8–12% of runtime or under its absolute floor (profile: lint.edl.ctaShare)',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb) return [];
    const share = ctx.style.lint.edl.ctaShare;
    const cta = sb.beats.find(b => b.beatId === 'cta');
    if (!cta) return [];

    const min = Math.max(sb.totalDurationSec * share.min, share.absoluteMinSec);
    const max = Math.max(sb.totalDurationSec * share.max, share.absoluteMinSec);
    if (cta.durationSec >= min - 1e-6 && cta.durationSec <= max + 1e-6) return [];

    const wanted = cta.durationSec < min ? min : max;
    const scene = cta.sceneIds[cta.sceneIds.length - 1]!;
    return [{
      ruleId: 'beat.cta-share',
      severity: 'error',
      sceneId: scene,
      message:
        `the CTA runs ${cta.durationSec.toFixed(2)}s of ${sb.totalDurationSec.toFixed(1)}s ` +
        `(${((cta.durationSec / sb.totalDurationSec) * 100).toFixed(1)}%); wants ` +
        `${min.toFixed(2)}–${max.toFixed(2)}s`,
      values: { durationSec: cta.durationSec, min, max, totalDurationSec: sb.totalDurationSec },
      suggest: { sceneId: scene, deltaSec: wanted - cta.durationSec, priority: 1 },
    }];
  },
};

/**
 * Workbook: "No single beat exceeds 20% of runtime (Tier A exempt)."
 *
 * Tier A is exempt because at 30s a single elastic beat legitimately carries a
 * fifth of the piece — there are only six beats and no room to spread.
 */
const beatMaxShare: Rule = {
  id: 'beat.max-share',
  phase: 'edl',
  severity: 'warn',
  describe: 'One beat swallows too much of the runtime (profile: lint.edl.maxBeatSharePct)',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb || sb.tier === 'A') return [];
    const cap = ctx.style.lint.edl.maxBeatSharePct;
    const findings: Finding[] = [];

    for (const beat of sb.beats) {
      const share = beat.durationSec / sb.totalDurationSec;
      if (share <= cap + 1e-6) continue;
      findings.push({
        ruleId: 'beat.max-share',
        severity: 'warn',
        sceneId: beat.sceneIds[0]!,
        message:
          `${beat.key} takes ${(share * 100).toFixed(1)}% of the runtime; the cap is ` +
          `${(cap * 100).toFixed(0)}% outside tier A`,
        values: { beatKey: beat.key, share, cap },
      });
    }
    return findings;
  },
};

/**
 * Workbook: "Never more than 20s between re-hooks or escalations. Attention
 * decays and one big hook at the top does not carry 120 seconds."
 */
const rehookGap: Rule = {
  id: 'beat.rehook-gap',
  phase: 'edl',
  severity: 'warn',
  describe: 'Too long between re-engagement beats (profile: lint.edl.maxRehookGapSec)',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb) return [];
    const maxGap = ctx.style.lint.edl.maxRehookGapSec;
    const anchors = sb.beats.filter(b => BEATS[b.beatId].reEngages);
    if (anchors.length === 0) return [];

    const findings: Finding[] = [];
    let cursor = 0;
    for (const anchor of anchors) {
      const gap = anchor.startSec - cursor;
      if (gap > maxGap + 1e-6) {
        findings.push({
          ruleId: 'beat.rehook-gap',
          severity: 'warn',
          sceneId: anchor.sceneIds[0]!,
          message:
            `${gap.toFixed(1)}s with nothing to re-engage on before ${anchor.key} ` +
            `(at ${anchor.startSec.toFixed(1)}s); the ceiling is ${maxGap}s`,
          values: { gapSec: gap, maxGap, beatKey: anchor.key },
        });
      }
      cursor = anchor.startSec + anchor.durationSec;
    }
    const tail = sb.totalDurationSec - cursor;
    if (tail > maxGap + 1e-6) {
      findings.push({
        ruleId: 'beat.rehook-gap',
        severity: 'warn',
        message: `${tail.toFixed(1)}s after the last re-engagement beat; the ceiling is ${maxGap}s`,
        values: { gapSec: tail, maxGap },
      });
    }
    return findings;
  },
};

/**
 * Workbook: "A breath beat every ~35s of runtime, minimum."
 *
 * "Note the reveal and the breath. Those are the two places you resist cutting,
 * and they're why the fast parts feel fast. If everything is quick, nothing is
 * quick."
 */
const breathCadence: Rule = {
  id: 'beat.breath-cadence',
  phase: 'edl',
  severity: 'warn',
  describe: 'Too long without a breath beat (profile: lint.edl.breathEverySec)',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb) return [];
    const every = ctx.style.lint.edl.breathEverySec;
    if (sb.totalDurationSec <= every) return [];

    const breaths = sb.beats.filter(b => b.beatId === 'breath').length;
    const wanted = Math.floor(sb.totalDurationSec / every);
    if (breaths >= wanted) return [];

    return [{
      ruleId: 'beat.breath-cadence',
      severity: 'warn',
      message:
        `${breaths} breath beat(s) across ${sb.totalDurationSec.toFixed(1)}s; ` +
        `one per ${every}s means at least ${wanted}. Contrast is what makes the fast parts read fast`,
      values: { breaths, wanted, breathEverySec: every },
    }];
  },
};

/**
 * Workbook item 15 — "max 42 chars per line, max 2 lines, min duration 5/6
 * second, max 7 seconds."
 *
 * The lower bound overlaps `text.min-on-screen`, which stays: that one is a
 * per-word reading rate and this is an absolute floor, and a two-word caption
 * clears the rate while still flashing past. The upper bound is new — text held
 * past 7s stops reading as a caption and starts reading as a mistake.
 */
const textReadTime: Rule = {
  id: 'text.read-time',
  phase: 'edl',
  severity: 'error',
  describe: 'On-screen text breaks the reading-speed caps (profile: lint.edl.text)',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb) return [];
    const caps = ctx.style.lint.edl.text;
    const findings: Finding[] = [];

    for (const scene of sb.scenes) {
      const declared = TEMPLATES[scene.template].manifest.textSlots;
      const filled = slotTextElements(declared, scene.slots);
      if (filled.length === 0) continue;

      for (const slot of filled) {
        const text = String(scene.slots[slot]);
        const lines = Math.ceil(text.length / caps.maxCharsPerLine);
        if (lines > caps.maxLines) {
          findings.push({
            ruleId: 'text.read-time',
            severity: 'error',
            sceneId: scene.id,
            message:
              `${scene.id}.${slot} is ${text.length} chars — ${lines} lines at ` +
              `${caps.maxCharsPerLine}/line, over the ${caps.maxLines}-line cap`,
            values: { slot, chars: text.length, lines, maxLines: caps.maxLines, words: wordCount(text) },
          });
        }
      }

      // Duration caps are per shot, not per slot: every slot shares the shot.
      if (scene.durationSec + 1e-6 < caps.minHoldSec) {
        findings.push({
          ruleId: 'text.read-time',
          severity: 'error',
          sceneId: scene.id,
          message:
            `${scene.id} holds text for ${scene.durationSec.toFixed(2)}s; the absolute floor is ` +
            `${caps.minHoldSec.toFixed(3)}s whatever the word count`,
          values: { duration: scene.durationSec, minHoldSec: caps.minHoldSec },
          suggest: { sceneId: scene.id, deltaSec: caps.minHoldSec - scene.durationSec, priority: 1 },
        });
      } else if (scene.durationSec > caps.maxHoldSec + 1e-6 && scene.durationPolicy !== 'vo_driven') {
        findings.push({
          ruleId: 'text.read-time',
          severity: 'error',
          sceneId: scene.id,
          message:
            `${scene.id} holds text for ${scene.durationSec.toFixed(2)}s; past ` +
            `${caps.maxHoldSec.toFixed(1)}s it reads as a mistake, not a caption`,
          values: { duration: scene.durationSec, maxHoldSec: caps.maxHoldSec },
          suggest: { sceneId: scene.id, deltaSec: caps.maxHoldSec - scene.durationSec, priority: 2 },
        });
      }
    }
    return findings;
  },
};

/**
 * Workbook item 20 — "Motion-matched transitions only. A whip pan out only works
 * into a whip pan in on the same axis and direction. **If you can't verify the
 * outgoing and incoming motion vectors agree, use a cut.**"
 *
 * The repo cannot verify motion vectors — it has tags, not optical flow. That
 * last sentence is therefore the operative one, and it makes this rule easy: a
 * directional transition is legal only when both sides carry a motion tag and
 * those tags agree. Everything else demotes to a cut.
 *
 * This is the one rule here that autofixes, because it is not a timing decision
 * and cannot fight repair: it rewrites `transitionIn.type`, which repair never
 * touches.
 */
const DIRECTIONAL = new Set(['push-left', 'zoom-through']);

const motionMatch: Rule = {
  id: 'transition.motion-match',
  phase: 'edl',
  severity: 'error',
  describe: 'A directional transition joins two shots whose motion does not agree',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb) return [];
    const findings: Finding[] = [];

    for (let i = 1; i < sb.scenes.length; i++) {
      const scene = sb.scenes[i]!;
      if (!DIRECTIONAL.has(scene.transitionIn.type)) continue;

      const outgoing = motionOf(sb.scenes[i - 1]!);
      const incoming = motionOf(scene);
      if (outgoing !== null && incoming !== null && outgoing === incoming) continue;

      findings.push({
        ruleId: 'transition.motion-match',
        severity: 'error',
        sceneId: scene.id,
        message:
          `${scene.transitionIn.type} into ${scene.id} joins ${outgoing ?? 'unknown'} → ` +
          `${incoming ?? 'unknown'} motion. Unverifiable or disagreeing motion means a cut`,
        values: { type: scene.transitionIn.type, outgoing, incoming },
      });
    }
    return findings;
  },
  autofix: (ctx, finding) => {
    const scene = ctx.resolved?.scenes.find(s => s.id === finding.sceneId);
    if (!scene) return null;
    const was = scene.transitionIn.type;
    scene.transitionIn = { type: 'cut', durationSec: 0 };
    return `${scene.id}: ${was} → cut (motion could not be verified to agree)`;
  },
};

/** The motion tag of a shot's primary visual, or null when it has none. */
function motionOf(scene: SceneResolved): string | null {
  const asset = scene.assets.find(a => a.kind === 'footage');
  if (!asset) return null;
  const tag = (asset as { motion?: string }).motion;
  return typeof tag === 'string' ? tag : null;
}

/**
 * Workbook item 1 — transitions of the same type running wildly different
 * lengths inside one piece, so "sometimes it's 2 seconds and other times 1
 * second which doesn't allow the viewer to read the text".
 *
 * Across one render, not across profiles: a corporate explainer is *supposed* to
 * dissolve slower than a trailer. What is not defensible is the same dissolve
 * taking 0.5s here and 0.2s forty frames later.
 */
const transitionDurationConsistency: Rule = {
  id: 'transition.duration-consistency',
  phase: 'edl',
  severity: 'warn',
  describe: 'One transition type runs inconsistent lengths (profile: lint.edl.transitionDurationVariancePct)',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb) return [];
    const tolerance = ctx.style.lint.edl.transitionDurationVariancePct;

    const byType = new Map<string, { id: string; sec: number }[]>();
    for (const scene of sb.scenes) {
      const t = scene.transitionIn;
      if (t.type === 'cut' || t.durationSec <= 0) continue;
      const list = byType.get(t.type) ?? [];
      list.push({ id: scene.id, sec: t.durationSec });
      byType.set(t.type, list);
    }

    const findings: Finding[] = [];
    for (const [type, uses] of [...byType.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (uses.length < 2) continue;
      const longest = uses.reduce((a, b) => (b.sec > a.sec ? b : a));
      const shortest = uses.reduce((a, b) => (b.sec < a.sec ? b : a));
      const spread = (longest.sec - shortest.sec) / longest.sec;
      if (spread <= tolerance + 1e-9) continue;

      findings.push({
        ruleId: 'transition.duration-consistency',
        severity: 'warn',
        sceneId: longest.id,
        message:
          `${type} runs ${shortest.sec.toFixed(2)}s (${shortest.id}) to ${longest.sec.toFixed(2)}s ` +
          `(${longest.id}), a ${(spread * 100).toFixed(0)}% spread; the ceiling is ` +
          `${(tolerance * 100).toFixed(0)}%`,
        values: { type, shortestSec: shortest.sec, longestSec: longest.sec, spread, uses: uses.length },
      });
    }
    return findings;
  },
};

/**
 * The act boundary, expressed so repair can act on it.
 *
 * `rhythm.act-boundary-on-grid` (post-retime) *reports* that a cut into an act
 * missed the grid. This is the same condition phrased as a suggestion, because
 * reporting alone left a real Tier D error with no mechanism behind it.
 *
 * The nudge goes on the **previous** shot, not this one: the boundary in
 * question is where the previous shot ends, so shortening or lengthening that
 * shot is what moves the cut. This is the workbook's "if your allocator hands
 * the reveal a boundary that isn't the drop, **move the beat**" — repair funds
 * the move from the beat's own neighbours, and the total stays locked.
 *
 * Reported at `warn` here because the post-retime rule already owns the error;
 * two errors for one condition would double-count in every report.
 */
const actBoundaryRepairable: Rule = {
  id: 'rhythm.act-boundary-nudge',
  phase: 'edl',
  severity: 'warn',
  describe: 'An act boundary is off the grid and could be moved onto it',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb || !sb.music || !ctx.music) return [];
    const { early, late } = ctx.style.lint.onBeat.toleranceFrames;
    const findings: Finding[] = [];

    sb.scenes.forEach((scene, i) => {
      if (i === 0 || scene.shotIndexInBeat !== 0) return;
      if (BEATS[scene.beatId].countsTowardOnBeat !== 'error') return;
      const off = scene.onBeatOffsetFrames;
      if (off === null || (off >= early && off <= late)) return;

      const previous = sb.scenes[i - 1]!;
      // A speech-bound boundary cannot move; §8 gives VO the last word.
      if (previous.durationPolicy === 'vo_driven') return;

      findings.push({
        ruleId: 'rhythm.act-boundary-nudge',
        severity: 'warn',
        sceneId: previous.id,
        message:
          `the cut into ${scene.beatKey} is ${Math.abs(off)} frame(s) ` +
          `${off < 0 ? 'early' : 'late'}; ${previous.id} can absorb the move`,
        values: { offsetFrames: off, boundaryScene: scene.id, beatKey: scene.beatKey },
        /*
         * Negative offset means the cut is early, so the previous shot is short.
         *
         * `fundFrom: 'after'` is load-bearing, not a hint. The thing being moved
         * is the boundary at the end of `previous`, and scene starts are a prefix
         * sum — so seconds taken from anywhere *before* that boundary cancel the
         * move exactly. Repair honoured this suggestion for two sessions while
         * funding it from earlier shots, reported a clean fix, and moved the cut
         * zero frames.
         */
        suggest: { sceneId: previous.id, deltaSec: -off / 30, priority: 1, fundFrom: 'after' },
      });
    });
    return findings;
  },
};

/** Every `edl`-phase rule, in a stable order. */
export const EDL_RULES: Rule[] = [
  hookByFourSeconds,
  actBoundaryRepairable,
  ctaShare,
  textReadTime,
  motionMatch,
  densityVsContent,
  neighbourVariance,
  shotCountSanity,
  beatMaxShare,
  rehookGap,
  breathCadence,
  transitionDurationConsistency,
];
