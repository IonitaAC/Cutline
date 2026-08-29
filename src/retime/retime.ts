/**
 * Retime pass — implementation plan §8.
 *
 * "This is the piece that will cause the most bugs if it is written casually.
 * Order of operations matters."
 *
 * Replaced the Phase 1 placeholder that estimated durations from word counts.
 * Durations now come from ffprobe on real assets, and boundaries are quantised
 * to a music beat grid.
 *
 * Rules this implementation respects, from §8:
 *   - VO is never truncated. If a vo_driven scene does not fit, the target loses.
 *   - Overflow redistribution runs to a fixed point or a pass cap, never unbounded.
 *   - Snapping only moves a boundary if the move is within tolerance; otherwise
 *     the boundary stays off-beat and `onBeat` records that honestly.
 *   - Transition duration is subtracted from the outgoing scene, not added to
 *     the total, so the video does not creep longer with every transition.
 */
import {
  StoryboardResolved,
  type Caption,
  type GenerationRequest,
  type ResolvedAsset,
  type SceneDraft,
  type SceneResolved,
  type StoryboardDraft,
  type TemplateId,
  type Transition,
} from '../schema/storyboard.js';
import type { StyleProfile } from '../schema/style.js';
import type { MusicBed } from '../schema/music.js';
import { energyAtTime, gridInterval, isBoundary, nearestGridTime, sectionBoundaries } from '../schema/music.js';
import type { AudioEvent, BeatSpan } from '../schema/edl.js';
import { secToFrames } from '../schema/edl.js';
import type { BeatId } from '../beats/library.js';
import { BEATS, instanceKey } from '../beats/library.js';
import { tierFor } from '../beats/tiers.js';
import { allocateSequence, resolveTotalDuration, VARIANCE_CYCLE } from '../beats/allocator.js';
import { repair, type AppliedRepair } from './repair.js';
import type { Finding } from '../lint/types.js';
import type { TemplateManifest } from '../schema/template.js';
import { TEMPLATES } from '../compose/registry.js';
import { buildCaptions } from './captions.js';
import { clamp, effectiveRange, energyBand, round3, sampleCurve, type EffectiveRange } from './pacing.js';
import { parseOrThrow } from '../util/zod.js';

/**
 * How far a musical accent may be from a cut and still be punctuated by it.
 *
 * Mirrors the constant of the same name in `src/audio/graph.ts`, which is the
 * consumer of these events. Duplicated rather than imported because retime must
 * not depend on the audio graph — the dependency runs the other way, and the
 * graph asserts against this list rather than recomputing it.
 */
const SFX_SNAP_TOLERANCE_SEC = 1.0;

const EPSILON = 0.005;
const MAX_REDISTRIBUTE_PASSES = 5;

/** Fallback only, when a vo_driven scene has no measured VO asset. */
const FALLBACK_WORDS_PER_SEC = 2.4;

/**
 * How long the text in a scene needs to be on screen to be readable.
 *
 * `sec` is a *floor on the shot*, not a note for later. Pacing decides how long
 * a shot wants to be; legibility decides how short it is allowed to be, and
 * legibility wins — a caption nobody can finish reading is worse than a slightly
 * slower cut. Without this the pacing curve happily produced 0.5s shots with
 * four words on them.
 *
 * `settleSec` is the second half of the same question and is **advisory**: how
 * much of the shot the text spends arriving rather than being read. See the
 * comment on the return, and `text.readable-after-entrance` in
 * `src/lint/rules.ts`, which is the rule that acts on it.
 *
 * The rate comes from `type.minOnScreenSec` in the style profile, because how
 * fast a viewer reads is a property of the audience, not of the template.
 */
export function legibilityFloorSec(
  template: TemplateId,
  slots: Record<string, unknown>,
  style: StyleProfile,
): { sec: number; words: number; settleSec: number } {
  // Only slots the manifest declares as text are on screen. `captionPosition`,
  // `layout` and `avatarSide` are enum configuration, and counting them as
  // words inflated every floor by one or two.
  const textSlots = TEMPLATES[template].manifest.textSlots;

  let words = 0;
  for (const [key, value] of Object.entries(slots)) {
    if (!(key in textSlots)) continue;
    if (typeof value === 'string' && value.trim().length > 0) {
      words += value.trim().split(/\s+/).filter(Boolean).length;
    }
  }
  if (words === 0) return { sec: 0, words: 0, settleSec: 0 };

  /*
   * Animation time is not read time — workbook item 16, **measured but not
   * charged**.
   *
   * "If the text takes 8 frames to animate in, hold time starts after that."
   * That is true, and `settleSec` below is what it costs: a caption that
   * finishes rising 0.32s in is legible for `duration − 0.32`, not `duration`.
   *
   * It was briefly added to `sec` — made a hard floor on the shot — and that
   * does not survive contact with the duration contract. Every text shot in a
   * long piece went floor-bound and `fitToTarget` had nothing left to compress:
   * a 60s target landed at 65.4s and a 120s target at 127.8s, against a schema
   * that caps `targetDurationSec` at 120 and a workbook (item 11) that says two
   * minutes maximum. With the term removed both land on **exactly** 60.00s and
   * 120.00s. Halving every entrance animation first — which was worth doing on
   * its own and was kept — recovered under a third of the overshoot.
   *
   * So the harder promise wins. Duration is schema-enforced and is the whole
   * pitch of the tool; legibility is a heuristic, so the heuristic yields and
   * *reports* instead: `text.readable-after-entrance` names every caption whose
   * readable window is short and by how much. The information item 16 exists to
   * surface is still there and still actionable — it just no longer silently
   * rewrites the edit.
   *
   * The per-template number lives beside the tweens that produce it, in each
   * `templates/*\/render.ts`.
   */
  const { floor, perWord } = style.type.minOnScreenSec;
  return {
    sec: round3(floor + perWord * words),
    words,
    settleSec: TEMPLATES[template].textSettleSec,
  };
}

export interface RetimeOptions {
  runId: string;
  version?: number;
}

export interface RetimeResult {
  storyboard: StoryboardResolved;
  warnings: string[];
  /**
   * What `validate(edl)` still reported when repair stopped, and what repair did.
   *
   * Returned rather than written: retime is a pure function of its inputs and
   * must stay one — every byte it emits has to be reproducible or the composed
   * HTML stops being byte-identical and golden frames die. The caller owns the
   * filesystem, so `scripts/generate.ts` writes `report.edl.json`.
   */
  edlFindings: Finding[];
  repairs: AppliedRepair[];
}

interface Entry {
  scene: SceneDraft;
  manifest: TemplateManifest;
  range: EffectiveRange;
  locked: boolean;
  raw: number;
  duration: number;
  assets: ResolvedAsset[];
}

export function retime(
  draft: StoryboardDraft,
  assets: Map<string, ResolvedAsset[]>,
  style: StyleProfile,
  music: MusicBed | null,
  options: RetimeOptions,
): RetimeResult {
  const warnings: string[] = [];

  /* 1. Classify. Locked scenes are dictated by reality, not by the plan. */
  const entries = classify(draft, assets, style, warnings);

  /*
   * 2. Flexible shot lengths.
   *
   * From the beat allocation when the draft carries one — that is the whole
   * point of the beat model, and it is what puts the workbook's density table
   * into the output rather than only into the shot count. The pacing curve
   * remains as the fallback for drafts written before the model existed.
   */
  const resolvedTargetForBeats = resolveTotalDuration(draft.meta.targetDurationSec, music);
  const allocated = applyAllocation(entries, draft, style, music, resolvedTargetForBeats, warnings);
  if (!allocated) computeFlexible(entries, style, music);

  /*
   * 3-4. Fit to target, clamp, redistribute to a fixed point.
   *
   * The target is the **resolved** duration, not the requested one. Workbook
   * item 14 wants the last frame on a musical resolution, and Gate 1 (A8) gave
   * that priority over the round number: a 30s request against a bed may land
   * at 30.968s on purpose. `resolveTotalDuration` returns the request unchanged
   * when there is no bed, or when no resolution sits inside the window.
   */
  const resolvedTarget = resolvedTargetForBeats;
  if (resolvedTarget !== draft.meta.targetDurationSec) {
    warnings.push(
      `total pulled from ${draft.meta.targetDurationSec}s to ${resolvedTarget.toFixed(3)}s so the last ` +
      `frame lands on a musical resolution (workbook item 14)`,
    );
  }
  fitToTarget(entries, resolvedTarget, warnings);

  /*
   * 4.5. Land the act boundaries, now that the target is met and before
   * `quantize` looks at them. See `alignActBoundaries` for why it can only be
   * here — three earlier attempts put it earlier and were no-ops.
   */
  if (music) alignActBoundaries(entries, music, style, warnings);

  /* 5. Quantise boundaries to the beat grid, within tolerance. */
  const boundaries = toBoundaries(entries);
  const snapped = music
    ? quantize(boundaries, entries, music, style, warnings)
    : { times: boundaries, offsetFrames: entries.map(() => null) };

  /* 6-8. Transitions, captions, assembly. */
  const scenes = assemble(entries, snapped, style, music, warnings);
  const totalDurationSec = round3(scenes.reduce((sum, s) => sum + s.durationSec, 0));

  const drift = totalDurationSec - resolvedTarget;
  if (Math.abs(drift) > 0.5) {
    warnings.push(
      `total ${totalDurationSec.toFixed(2)}s misses target ${resolvedTarget.toFixed(2)}s by ${drift.toFixed(2)}s ` +
      `(locked VO cannot be compressed — §8: "if a vo_driven scene does not fit the target, the target loses")`,
    );
  }

  const storyboard = parseOrThrow(
    StoryboardResolved,
    {
      schemaVersion: 1,
      runId: options.runId,
      version: options.version ?? 1,
      /*
       * The **effective** profile, not the one the draft was written with.
       *
       * `npm run compose -- --style corporate-clean` is a documented command:
       * it retimes and composes with that profile, but `draft.meta.styleProfile`
       * still names whatever the draft asked for. Copying the draft's value
       * through meant the resolved storyboard recorded a profile that had not
       * been used — and `scripts/render.ts` reloads the profile from exactly
       * this field, so `build-video` would then mix the audio with the wrong
       * gains, ducking and SFX set while the picture had been composed with the
       * right ones.
       *
       * Same family as the picture/sound version binding in HANDOFF §5: two
       * artefacts of one build chosen by different rules. Found 6 August, while
       * checking that `sfxSet: null` profiles place no SFX — the render placed
       * them anyway, because it had loaded `rapid-trailer` for a composition
       * built as `corporate-clean`.
       */
      meta: { ...draft.meta, styleProfile: style.id },
      totalDurationSec,
      music: music
        ? {
            bedId: music.id,
            path: music.path,
            gainDb: style.audio.musicGainDb,
            duckUnderVo: true,
          }
        : null,
      scenes,

      /* EDL */
      tier: tierFor(draft.meta.targetDurationSec),
      beats: beatSpans(scenes, music, style),
      // Authored again after repair, below. Placed here so the schema always
      // sees the field; these values are provisional.
      audioEvents: audioEvents(scenes, style, music),
    },
    'resolved storyboard',
  );

  /*
   * Step 9: repair, inside the resolve step (A5).
   *
   * Not a later patch on `storyboard.v{N}.json` — every recompose regenerates
   * that file from the draft, so a repair applied afterwards would be discarded
   * the next time anyone touched the run, silently and with the picture still
   * matching the manifest.
   */
  const repaired = repair(storyboard, style, music);
  warnings.push(...repaired.warnings);

  /*
   * Re-author the audio events against the repaired timeline.
   *
   * They are derived from scene *start times*, and repair moves those — so
   * authoring them before it runs pins them to a layout that no longer exists.
   * Measured: a third SFX claimed s18 at 24.677s when the accent at 24.0s
   * actually belongs to s17 at 23.443s, because s17 sat elsewhere when the
   * event was written. That survived into the mix and pushed the true peak from
   * -1.5 dBTP to -0.8, over the delivery ceiling.
   *
   * Cheap to recompute and pure, so recomputing is the fix rather than trying to
   * migrate the events inside repair alongside the beat spans and the on-beat
   * offsets — one more thing repair has to remember to update is one more thing
   * it can forget.
   */
  repaired.storyboard.audioEvents = audioEvents(repaired.storyboard.scenes, style, music);
  for (const fix of repaired.applied) {
    warnings.push(
      `repair(${fix.ruleId}): ${fix.sceneId} ${fix.fromSec.toFixed(2)}s → ${fix.toSec.toFixed(2)}s, ` +
      `funded by ${fix.donors.map(d => `${d.sceneId} ${d.deltaSec >= 0 ? '+' : ''}${d.deltaSec.toFixed(2)}s`).join(', ')}`,
    );
  }

  return {
    storyboard: repaired.storyboard,
    warnings,
    edlFindings: repaired.unresolved,
    repairs: repaired.applied,
  };
}

/* ─────────────── step 1 ─────────────── */

function classify(
  draft: StoryboardDraft,
  assets: Map<string, ResolvedAsset[]>,
  style: StyleProfile,
  warnings: string[],
): Entry[] {
  // Collected rather than reported per scene: one line per template is
  // information, twenty identical lines is noise that hides the real warnings.
  const overridden = new Set<string>();

  const entries = draft.scenes.map(scene => {
    const manifest = TEMPLATES[scene.template].manifest;
    const declared = effectiveRange(manifest, style);
    const sceneAssets = assets.get(scene.id) ?? [];

    if (declared.overridden) overridden.add(`${scene.template} ${declared.min}-${declared.max}s`);

    // Legibility raises the floor, never lowers it.
    const legibility = legibilityFloorSec(scene.template, { ...scene.slots }, style);
    let min = declared.min;
    if (legibility.sec > min) {
      min = Math.min(legibility.sec, declared.max);
      if (legibility.sec > declared.max) {
        warnings.push(
          `${scene.id}: ${legibility.words} words need ${legibility.sec.toFixed(2)}s to read, over ` +
          `${scene.template}'s ${declared.max}s ceiling. Shorten the copy — the shot cannot grow.`,
        );
      }
    }
    const range = { ...declared, min };

    switch (manifest.durationPolicy) {
      case 'vo_driven': {
        // The VO clip's measured length, not the requested one. This is the
        // whole reason the measure-and-retime pass exists.
        const vo = sceneAssets.find(a => a.kind === 'voice') ?? sceneAssets.find(a => a.kind === 'avatar');
        if (!vo) {
          const words = (scene.vo ?? voTextOf(scene) ?? '').trim().split(/\s+/).filter(Boolean).length;
          const estimated = words > 0 ? words / FALLBACK_WORDS_PER_SEC + style.pacing.voPadSec : range.min;
          warnings.push(`${scene.id}: vo_driven but no measured VO asset; estimating ${estimated.toFixed(2)}s from word count`);
          return { scene, manifest, range, locked: true, raw: Math.max(estimated, range.min), duration: 0, assets: sceneAssets };
        }

        const raw = vo.durationSec + style.pacing.voPadSec;
        if (raw > range.max) {
          warnings.push(
            `${scene.id}: measured VO implies ${raw.toFixed(2)}s, over the ${range.max}s range. VO wins.`,
          );
        }
        return { scene, manifest, range, locked: true, raw: Math.max(raw, range.min), duration: 0, assets: sceneAssets };
      }

      case 'asset_driven': {
        const footage = sceneAssets.find(a => a.kind === 'footage');
        // Trimmable, not locked: a 7s clip in a 2s slot is cut down, not honoured.
        const raw = footage ? Math.min(footage.durationSec, range.max) : range.max;
        if (footage && footage.durationSec < range.min) {
          warnings.push(
            `${scene.id}: footage is only ${footage.durationSec.toFixed(2)}s, shorter than the ${range.min}s minimum; it will be held or looped`,
          );
        }
        return { scene, manifest, range, locked: false, raw, duration: 0, assets: sceneAssets };
      }

      case 'fixed_range':
        return { scene, manifest, range, locked: false, raw: 0, duration: 0, assets: sceneAssets };
    }
  });

  if (overridden.size > 0) {
    warnings.push(
      `style "${style.id}" overrides duration ranges: ${[...overridden].sort().join(', ')}`,
    );
  }
  return entries;
}

function voTextOf(scene: SceneDraft): string | null {
  const requests: GenerationRequest[] = scene.generate;
  for (const request of requests) {
    if (request.kind === 'avatar') return request.script;
    if (request.kind === 'voice') return request.text;
  }
  return null;
}

/* ─────────────── step 2 ─────────────── */

/**
 * Beat instances in running order, read back off the draft.
 *
 * A run of scenes sharing a `beatId` is one instance — the same rule
 * `assignBeatInstances` uses when the timeline is finished. Reading the sequence
 * off the draft rather than recomputing it from the tier table is what makes the
 * laid-out timeline the one the planner was constrained by (A1): the allocator
 * ran once at plan time and decided this sequence, and re-deriving it here could
 * silently disagree.
 */
function beatRuns(entries: Entry[]): { beatId: BeatId; members: Entry[] }[] {
  const runs: { beatId: BeatId; members: Entry[] }[] = [];
  for (const entry of entries) {
    const last = runs[runs.length - 1];
    if (last && last.beatId === entry.scene.beatId) last.members.push(entry);
    else runs.push({ beatId: entry.scene.beatId, members: [entry] });
  }
  return runs;
}

/**
 * Step 2, the beat-model version: shot lengths come from the allocation.
 *
 * This is the half of workbook items 4 and 12 that the first cut of this work
 * missed. The allocator decided the *sequence* and the shot *counts* at plan
 * time, but `computeFlexible` below still set every shot *length* from
 * `baseShotSec × weight × pacing curve × energy` — so the density table
 * ("proof 4–8 shots @ 0.6–1.2s, escalation 6–12 @ 0.4–0.8s") never reached the
 * output, and the piece was still paced by the curve the workbook replaced.
 *
 * Now each beat gets the duration the allocator gave it, and that duration is
 * split across the beat's actual shots. Locked speech is subtracted first — §8
 * gives VO the last word — and what remains is distributed with
 * `VARIANCE_CYCLE`, the same fixed pattern the allocator uses, so item 8's
 * "never two adjacent shots within 10%" holds inside a beat as well as across
 * beats.
 *
 * Returns false when the draft carries no usable beat structure — a hand-written
 * storyboard predating the beat model, whose scenes all default to `proof`. That
 * is one enormous beat and the allocation would be meaningless, so the caller
 * falls back to the pacing curve rather than pretending.
 */
function applyAllocation(
  entries: Entry[],
  draft: StoryboardDraft,
  style: StyleProfile,
  music: MusicBed | null,
  totalSec: number,
  warnings: string[],
): boolean {
  const runs = beatRuns(entries);
  if (runs.length < 2) return false;

  let allocation;
  try {
    allocation = allocateSequence(
      runs.map(r => r.beatId),
      {
        targetSec: draft.meta.targetDurationSec,
        // The claim gate already ran at plan time, and this draft exists, so it
        // passed. Re-asking here could only refuse work already approved.
        claimCount: Number.MAX_SAFE_INTEGER,
        music,
        minShotSec: style.lint.minShotSec,
        sectionSnapToleranceSec: style.pacing.beatSectionSnapToleranceSec,
      },
    );
  } catch (error) {
    warnings.push(
      `beat allocation failed (${error instanceof Error ? error.message : String(error)}); ` +
      'falling back to the pacing curve',
    );
    return false;
  }

  // The allocator's own beat count can differ from the draft's if a threshold
  // beat was added or dropped. Pair positionally and scale to the real total.
  const scale = allocation.totalSec > 0 ? totalSec / allocation.totalSec : 1;

  /*
   * Price each beat's overflow into the budgets, rather than letting
   * `fitToTarget` skim it off the whole piece.
   *
   * A beat whose locked speech exceeds its allocation used to compute
   * `share = max(0, budget - lockedSec) / flexible.length` - exactly 0 - so
   * every flexible shot in it clamped to its floor, `VARIANCE_CYCLE` stopped
   * applying, and the beat quietly ran long. `fitToTarget` then took the
   * overrun out of everything else, which is why the total always came out
   * exact and nothing ever looked wrong. Workbook item 8, silently off in the
   * one beat holding the talking head.
   *
   * The fix makes the compensation explicit and local: work out what each beat
   * actually needs (locked speech plus the floors of its flexible shots), and
   * fund the shortfall from the beats that have slack, in proportion to how
   * much slack they have. A beat that genuinely cannot be compressed still runs
   * long - but the beats paying for it are chosen here, where the beat model can
   * see them, rather than by a global rescale that cannot.
   *
   * `SESSION-LOG-2026-08-25.md` §3, change 2 of 3. It moves the compensation, not
   * the variance, and it is not the act-boundary fix.
   *
   * **Change 3 does not belong here, and was tried.** Aiming the act boundary at
   * the grid from inside this function is a no-op: `fitToTarget` runs nineteen
   * lines later and rescales every duration to hit the target exactly, so any
   * alignment computed here is gone before `quantize` ever sees it. The attempt
   * was measured on `annual-report` - boundary 18 frames late with the aiming
   * code in, and 18 frames late with it removed - and deleted rather than
   * shipped as a path that runs and achieves nothing.
   *
   * Anything that lands the boundary has to act *after* `fitToTarget`, and has
   * to survive `quantize` and `repair` after that. `quantize` will not move this
   * particular cut: its budget for a boundary touching a `vo_driven` scene is
   * the tight `beatQuantizeToleranceMs` rather than half a grid step, because
   * moving it clips audible speech - and the act boundary abuts the beat holding
   * the talking head in every eval case. That is the real shape of the problem.
   */
  interface BeatBudget {
    budget: number;
    lockedSec: number;
    flexible: Entry[];
    /** Locked speech plus every flexible floor: the least this beat can occupy. */
    required: number;
  }

  const budgets: BeatBudget[] = [];
  runs.forEach((run, i) => {
    const beat = allocation.beats[i];
    if (!beat) return;

    const budget = beat.durationSec * scale;
    const lockedSec = run.members
      .filter(e => e.locked)
      .reduce((sum, e) => sum + e.raw, 0);
    const flexible = run.members.filter(e => !e.locked);
    const required = lockedSec + flexible.reduce((sum, e) => sum + e.range.min, 0);

    budgets.push({ budget, lockedSec, flexible, required });
  });

  const deficit = budgets.reduce((sum, b) => sum + Math.max(0, b.required - b.budget), 0);
  const slack = budgets.reduce((sum, b) => sum + Math.max(0, b.budget - b.required), 0);

  /*
   * Only meaningful when something is over *and* something else can pay. With no
   * slack anywhere the piece is over its target by construction, which is
   * `fitToTarget`'s problem rather than a redistribution this can make.
   */
  const funded = deficit > 0 && slack > 0 ? Math.min(deficit, slack) : 0;
  if (funded > 0) {
    const over = budgets.filter(b => b.required > b.budget).length;
    const payers = budgets.filter(b => b.budget > b.required).length;
    warnings.push(
      `beat budgets: ${over} beat(s) hold more locked speech than the allocator gave them, ` +
      `${deficit.toFixed(2)}s over in total; ${funded.toFixed(2)}s of that is taken from the ` +
      `${payers} beat(s) with slack rather than from the whole piece`,
    );
  }

  for (const b of budgets) {
    if (b.flexible.length === 0) continue;

    let budget = b.budget;
    if (funded > 0) {
      if (b.required > b.budget) {
        // Raised toward what it needs, by its share of what the slack can fund.
        budget += (b.required - b.budget) * (funded / deficit);
      } else if (b.budget > b.required) {
        // Lowered by its share of the bill, never below what it needs.
        budget -= (b.budget - b.required) * (funded / slack);
      }
    }

    const share = Math.max(0, budget - b.lockedSec) / b.flexible.length;
    b.flexible.forEach((entry, j) => {
      const variance = VARIANCE_CYCLE[j % VARIANCE_CYCLE.length]!;
      entry.raw = clamp(share * variance, entry.range.min, entry.range.max);
    });
  }

  return true;
}


function computeFlexible(entries: Entry[], style: StyleProfile, music: MusicBed | null): void {
  const n = entries.length;
  // Position in the running order drives the curve; without a laid-out timeline
  // yet, normalised scene index is the honest approximation.
  const approxTotal = entries.reduce((sum, e) => sum + (e.raw || style.pacing.baseShotSec), 0);
  let cursor = 0;

  entries.forEach((entry, i) => {
    const pos = n === 1 ? 0 : i / (n - 1);
    const energy = music ? energyAtTime(music, cursor) : 0.5;
    cursor += entry.raw || style.pacing.baseShotSec;

    if (entry.locked || entry.raw > 0) return;

    const curve = sampleCurve(style.pacing.curve, pos);
    const energyFactor = 1 - (energy - 0.5) * style.pacing.energyInfluence;

    entry.raw =
      style.pacing.baseShotSec *
      style.pacing.weightMultipliers[entry.scene.weight] *
      curve *
      energyFactor;
  });

  void approxTotal;
}

/* ─────────────── steps 3-4 ─────────────── */

function fitToTarget(entries: Entry[], targetSec: number, warnings: string[]): void {
  const locked = entries.filter(e => e.locked);
  const flexible = entries.filter(e => !e.locked);

  const lockedTotal = locked.reduce((sum, e) => sum + e.raw, 0);
  const flexibleTotal = flexible.reduce((sum, e) => sum + e.raw, 0);
  const budget = targetSec - lockedTotal;

  for (const e of locked) e.duration = Math.max(e.raw, e.range.min);

  if (budget <= 0) {
    warnings.push(
      `locked VO time (${lockedTotal.toFixed(1)}s) already meets or exceeds the ${targetSec}s target; ` +
      `flexible scenes fall back to their minimums`,
    );
    for (const e of flexible) e.duration = e.range.min;
    return;
  }

  const scale = flexibleTotal > 0 ? budget / flexibleTotal : 1;
  for (const e of flexible) e.duration = clamp(e.raw * scale, e.range.min, e.range.max);

  // Clamping frees or consumes time, which changes the effective scale factor.
  let passes = 0;
  for (; passes < MAX_REDISTRIBUTE_PASSES; passes++) {
    const sum = flexible.reduce((acc, e) => acc + e.duration, 0);
    const delta = budget - sum;
    if (Math.abs(delta) < EPSILON) break;

    const adjustable = flexible.filter(e =>
      delta > 0 ? e.duration < e.range.max - EPSILON : e.duration > e.range.min + EPSILON,
    );
    if (adjustable.length === 0) break;

    const adjustableSum = adjustable.reduce((acc, e) => acc + e.duration, 0);
    if (adjustableSum <= 0) break;

    for (const e of adjustable) {
      e.duration = clamp(e.duration + delta * (e.duration / adjustableSum), e.range.min, e.range.max);
    }
  }

  if (passes === MAX_REDISTRIBUTE_PASSES) {
    warnings.push(
      `redistribution hit the ${MAX_REDISTRIBUTE_PASSES}-pass cap without converging; ` +
      `duration ranges are probably too tight for this target`,
    );
  }
}

/* ─────────────── step 4.5 ─────────────── */

/**
 * Pulls act boundaries onto the grid, after the target is met and before
 * `quantize` sees them.
 *
 * ## Why here, when three attempts put it elsewhere
 *
 * `SESSION-LOG-2026-08-28.md` §9 established both constraints the expensive way.
 *
 * Aiming the boundary from inside `applyAllocation` is a **no-op**: `fitToTarget`
 * runs nineteen lines later and rescales every duration to hit the target
 * exactly, so any alignment computed there is gone before `quantize` exists.
 * Measured rather than assumed — `annual-report`'s boundary was 18 frames late
 * with the aiming code in and 18 frames late with it removed.
 *
 * And `quantize` will not rescue it afterwards. The cut into an act boundary
 * abuts the beat holding the talking head in **every** eval case, so
 * `touchesLocked` is true and its budget is the tight `beatQuantizeToleranceMs`
 * rather than half a grid step — deliberately, because moving that cut clips
 * audible speech.
 *
 * So the boundary has to *arrive* at `quantize` already on the grid. That is the
 * whole job here.
 *
 * ## What pays for the move
 *
 * Only **flexible** scenes change. A locked duration is a measured fact about an
 * asset, and stretching one is precisely how speech gets clipped.
 *
 * To move a boundary `d` seconds later, the flexible run before it grows by `d`
 * and the flexible run after it shrinks by `d`. `totalDurationSec` therefore does
 * not move and `fitToTarget`'s fixed point survives — the same invariant `repair`
 * holds, for the same reason. Each side is distributed in proportion to the room
 * it actually has, and no scene leaves its own `[min, max]`.
 *
 * **If either side cannot afford it, nothing moves and the warning says so.** A
 * boundary left off-grid is the honest outcome; one bought by pushing a shot
 * under its legibility floor is this rule breaking another to flatter itself.
 *
 * Boundaries are handled left to right and each one's donors begin after the last
 * one that landed, so aligning a later boundary can never drag an earlier one
 * back off the grid.
 */
function alignActBoundaries(
  entries: Entry[],
  music: MusicBed,
  style: StyleProfile,
  warnings: string[],
): void {
  if (gridInterval(music, style.pacing.quantizeTo) === null) return;

  /* The cut *into* an act beat — the same test `quantize` uses, so they agree. */
  const targets: number[] = [];
  for (let i = 1; i < entries.length; i++) {
    if (BEATS[entries[i]!.scene.beatId].countsTowardOnBeat !== 'error') continue;
    if (entries[i]!.scene.beatId === entries[i - 1]!.scene.beatId) continue;
    targets.push(i);
  }
  if (targets.length === 0) return;

  /** Seconds a pool can absorb, growing (`up`) or shrinking. */
  const capacity = (pool: Entry[], up: boolean): number =>
    pool.reduce((sum, e) => sum + Math.max(0, up ? e.range.max - e.duration : e.duration - e.range.min), 0);

  /** Moves `want` seconds into `pool` in proportion to room. Returns what it moved. */
  const shift = (pool: Entry[], want: number): number => {
    let remaining = want;
    for (let pass = 0; pass < MAX_REDISTRIBUTE_PASSES && Math.abs(remaining) > EPSILON; pass++) {
      const up = remaining > 0;
      const room = pool.map(e => Math.max(0, up ? e.range.max - e.duration : e.duration - e.range.min));
      const total = room.reduce((a, b) => a + b, 0);
      if (total <= EPSILON) break;
      const step = up ? Math.min(remaining, total) : Math.max(remaining, -total);
      for (let k = 0; k < pool.length; k++) {
        if (room[k]! <= 0) continue;
        const entry = pool[k]!;
        const next = clamp(entry.duration + step * (room[k]! / total), entry.range.min, entry.range.max);
        remaining -= next - entry.duration;
        entry.duration = next;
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
  while (
    openingHookEnd < entries.length &&
    entries[openingHookEnd]!.scene.beatId === entries[0]!.scene.beatId
  ) {
    openingHookEnd += 1;
  }

  let donorFloor = openingHookEnd;
  for (const i of targets) {
    const entry = entries[i]!;
    const boundary = entries.slice(0, i).reduce((sum, e) => sum + e.duration, 0);
    const nearest = nearestGridTime(music, style.pacing.quantizeTo, boundary);
    if (!nearest) continue;

    const delta = nearest.deltaSec;
    if (Math.abs(delta) < EPSILON) {
      donorFloor = i;
      continue;
    }

    const before = entries.slice(donorFloor, i).filter(e => !e.locked);
    const after = entries.slice(i).filter(e => !e.locked);
    const need = Math.abs(delta);
    const room = Math.min(capacity(before, delta > 0), capacity(after, delta < 0));

    if (room < need - EPSILON) {
      warnings.push(
        `${entry.scene.id}: act boundary into ${entry.scene.beatId} sits ${secToFrames(-delta)} frame(s) off ` +
        `the grid and was left there — moving it needs ${need.toFixed(2)}s and the flexible shots either ` +
        `side have ${room.toFixed(2)}s of room`,
      );
      donorFloor = i;
      continue;
    }

    const moved = shift(before, delta);
    shift(after, -moved);
    donorFloor = i;

    if (Math.abs(moved) > EPSILON) {
      warnings.push(
        `${entry.scene.id}: act boundary into ${entry.scene.beatId} pulled ` +
        `${Math.abs(secToFrames(moved))} frame(s) ${moved > 0 ? 'later' : 'earlier'} onto the grid, funded by ` +
        `${before.length} flexible shot(s) before and ${after.length} after; total unchanged`,
      );
    }
  }
}

/* ─────────────── step 5 ─────────────── */

function toBoundaries(entries: Entry[]): number[] {
  const times = [0];
  let cursor = 0;
  for (const entry of entries) {
    cursor += entry.duration;
    times.push(round3(cursor));
  }
  return times;
}

/**
 * Moves internal boundaries onto the grid where the move is small enough.
 *
 * Only internal boundaries move, so the total duration is preserved exactly —
 * snapping redistributes time between neighbours rather than changing how much
 * there is. A boundary is left alone when the nearest grid point is further
 * than tolerance, or when moving it would push either neighbour below its
 * minimum; `onBeat` then records the truth instead of a claim.
 */
function quantize(
  boundaries: number[],
  entries: Entry[],
  music: MusicBed,
  style: StyleProfile,
  warnings: string[],
): { times: number[]; offsetFrames: (number | null)[] } {
  const times = [...boundaries];
  const offsetFrames: (number | null)[] = entries.map(() => null);
  const toleranceSec = style.pacing.beatQuantizeToleranceMs / 1000;
  const interval = gridInterval(music, style.pacing.quantizeTo);
  if (interval === null) return { times, offsetFrames };

  // Half a grid step is the furthest any boundary can travel, because beyond
  // that the "nearest" grid point is a different one. That is the natural bound
  // for a flexible scene: cutting to the music is the goal, and the pacing
  // curve decided roughly where the cut goes, not exactly.
  //
  // `beatQuantizeToleranceMs` is the tighter budget reserved for boundaries
  // touching a vo_driven scene, where moving the cut clips audible speech.
  // Applying that tight budget everywhere is what produced a 0% on-beat ratio:
  // at 124 BPM a 90ms tolerance covers under a fifth of a 484ms beat, so a
  // sequence that starts off-grid can never climb back on.
  const flexibleLimit = interval / 2;

  for (let i = 1; i < times.length - 1; i++) {
    const nearest = nearestGridTime(music, style.pacing.quantizeTo, times[i]!);
    if (!nearest) continue;

    const prevEntry = entries[i - 1]!;
    const nextEntry = entries[i]!;
    const touchesLocked = prevEntry.locked || nextEntry.locked;
    const limit = touchesLocked ? toleranceSec : flexibleLimit;
    if (Math.abs(nearest.deltaSec) > limit) continue;

    const newPrev = nearest.time - times[i - 1]!;
    const newNext = times[i + 1]! - nearest.time;

    // Both neighbours must survive the move. A locked scene's length is a
    // measured fact, so it is never stretched or squeezed to reach the grid.
    if (newPrev < prevEntry.range.min - EPSILON || newPrev > prevEntry.range.max + EPSILON) continue;
    if (newNext < nextEntry.range.min - EPSILON || newNext > nextEntry.range.max + EPSILON) continue;
    if (prevEntry.locked && Math.abs(newPrev - prevEntry.duration) > toleranceSec) continue;
    if (nextEntry.locked && Math.abs(newNext - nextEntry.duration) > toleranceSec) continue;

    times[i] = round3(nearest.time);
  }

  /*
   * Measure every internal cut, snapped or not.
   *
   * This is the workbook's replacement for the on-beat *ratio*: "make 'on beat'
   * a signed tolerance window, not a boolean ... then report the offset
   * distribution rather than a pass count." A boolean could only say whether the
   * snap loop above succeeded; the offset says how far off the result actually
   * landed, which is the number a person can act on.
   *
   * Sign is computed here rather than taken from `nearest.deltaSec` so the
   * convention is unambiguous at the point of use: positive is late (the cut
   * sits after the grid point), negative is early.
   *
   * `null` means excluded from the denominator entirely — cuts inside breath,
   * reveal and the held CTA, per the beat library's `countsTowardOnBeat`. It is
   * not the same as `0`, which is a cut exactly on the grid.
   */
  for (let i = 1; i < times.length - 1; i++) {
    const beat = BEATS[entries[i]!.scene.beatId];
    if (beat.countsTowardOnBeat === 'excluded') continue;
    const nearest = nearestGridTime(music, style.pacing.quantizeTo, times[i]!);
    if (!nearest) continue;
    offsetFrames[i] = secToFrames(times[i]! - nearest.time);
  }

  /*
   * Act boundaries are the only cuts retime itself complains about. The rest of
   * the distribution is reported by `rhythm.offset-report` and judged by
   * `rhythm.beat-hit-rate`, which read the same numbers from the profile.
   */
  const { early, late } = style.lint.onBeat.toleranceFrames;
  for (let i = 1; i < entries.length; i++) {
    const entry = entries[i]!;
    if (BEATS[entry.scene.beatId].countsTowardOnBeat !== 'error') continue;
    // Only the cut into the beat is an act boundary. Same reasoning as
    // `rhythm.act-boundary-on-grid`; kept in step so the two never disagree.
    if (entry.scene.beatId === entries[i - 1]!.scene.beatId) continue;
    const off = offsetFrames[i] ?? null;
    if (off === null || (off >= early && off <= late)) continue;
    warnings.push(
      `${entry.scene.id}: act boundary into ${entry.scene.beatId} lands ${Math.abs(off)} frame(s) ` +
      `${off < 0 ? 'early' : 'late'}; the window is ${early}..+${late} frames`,
    );
  }

  return { times, offsetFrames };
}

/**
 * SFX and duck events, authored on the timeline instead of inside the mixer.
 *
 * ## Where the line is drawn, and why there
 *
 * `src/audio/graph.ts` used to decide *and* place every event, which meant
 * nothing could check the result short of decoding the finished mix. But the
 * graph cannot move here wholesale: choosing which WAV a role resolves to means
 * reading `assets/sfx/curated/sfx.manifest.json` and checking files exist, and
 * retime must not touch the filesystem — every byte it emits has to be a pure
 * function of its inputs or the composed HTML stops being reproducible and
 * golden frames die.
 *
 * So the split follows that constraint exactly:
 *
 *   here      **when** something happens and **what kind** — a duck of this
 *             depth over this span, an accent at this boundary drawn from these
 *             roles. All of it derivable from the storyboard and the profile.
 *   the graph **which file** a role resolves to, whether it is on disk, and the
 *             ffmpeg expression that renders it.
 *
 * A validator can now see the timing decisions, which is the point. What it
 * still cannot see is a missing WAV, and that is correctly the graph's warning
 * to raise.
 */
function audioEvents(
  scenes: SceneResolved[],
  style: StyleProfile,
  music: MusicBed | null,
): AudioEvent[] {
  const events: AudioEvent[] = [];
  const headPad = style.pacing.voPadSec / 2;

  /* Ducks: one per speech segment, mirroring how the graph selects VO. */
  for (const scene of scenes) {
    const voice = scene.assets.find(a => a.kind === 'voice');
    const avatar = scene.assets.find(a => a.kind === 'avatar' && a.hasAudio);
    const source = voice ?? avatar;
    if (!source) continue;

    const startSec = round3(scene.startSec + headPad);
    const durationSec = round3(
      Math.min(source.durationSec, Math.max(0, scene.durationSec - headPad)),
    );
    if (durationSec <= 0.05) continue;

    events.push({
      id: `duck-${scene.id}`,
      kind: 'duck',
      sceneId: scene.id,
      atSec: startSec,
      durationSec,
      boundarySec: null,
      roles: [],
      amountDb: style.audio.duck.amountDb,
      attackMs: style.audio.duck.attackMs,
      releaseMs: style.audio.duck.releaseMs,
    });
  }

  /*
   * SFX: only at musical accents that a cut actually lands on.
   *
   * Same rule the graph applied — a section boundary or an annotated hit, snapped
   * to the nearest scene start within tolerance, one sound per boundary, and
   * nothing at all when the profile names no set. Scene 1 is excluded because it
   * starts at 0 and there is nothing to punctuate.
   */
  if (music && style.audio.sfxSet !== null) {
    const accents = [...new Set([...sectionBoundaries(music), ...music.hits])].sort((a, b) => a - b);
    const used = new Set<string>();

    for (const accent of accents) {
      let best: SceneResolved | null = null;
      let bestGap = Number.POSITIVE_INFINITY;
      for (const scene of scenes.slice(1)) {
        const gap = Math.abs(scene.startSec - accent);
        if (gap < bestGap) { bestGap = gap; best = scene; }
      }
      if (!best || bestGap > SFX_SNAP_TOLERANCE_SEC || used.has(best.id)) continue;
      used.add(best.id);

      events.push({
        id: `sfx-${best.id}`,
        kind: 'sfx',
        sceneId: best.id,
        atSec: best.startSec,
        durationSec: 0,
        boundarySec: round3(accent),
        /*
         * Role follows the music's energy, and that is a measurement rather
         * than a preference — the reasoning is in `placeSfx`, which used to own
         * this choice. A drop is already the loudest thing in the mix, and an
         * A/B of the same composition with SFX on and off moved the RMS by
         * +10.10 dB at a `build` boundary and by -0.22 dB at a `drop` one: the
         * whoosh simply disappeared. An impact reinforces a drop from
         * underneath, where the music is not already dense.
         *
         * Best first; the graph takes the first role its manifest can resolve.
         */
        roles: energyAtTime(music, best.startSec) >= 0.75
          ? ['impact']
          : ['whoosh', 'accent', 'riser'],
        amountDb: null,
        attackMs: null,
        releaseMs: null,
      });
    }
  }

  return events;
}

/* ─────────────── steps 6-8 ─────────────── */

/**
 * Group consecutive shots sharing a `beatId` into beat instances.
 *
 * A run is one instance: `proof, proof, breath, proof` is proof#1 (two shots),
 * breath#1, proof#2 — not one proof instance with a gap in it. Two adjacent
 * blocks of the same beat are indistinguishable from one longer block, which is
 * why the allocator emits them in running order and this reads them back the
 * same way.
 */
function assignBeatInstances(
  entries: Entry[],
): { key: string; shotIndexInBeat: number }[] {
  const occurrences: Partial<Record<BeatId, number>> = {};
  const out: { key: string; shotIndexInBeat: number }[] = [];
  let previous: BeatId | null = null;
  let key = '';
  let shotIndex = 0;

  for (const entry of entries) {
    const id = entry.scene.beatId;
    if (id !== previous) {
      const occurrence = (occurrences[id] ?? 0) + 1;
      occurrences[id] = occurrence;
      key = instanceKey(id, occurrence);
      shotIndex = 0;
      previous = id;
    }
    out.push({ key, shotIndexInBeat: shotIndex });
    shotIndex += 1;
  }
  return out;
}

/**
 * Source in/out for a shot.
 *
 * Today every adapter serves a clip from 0 and the composer trims by playing a
 * window of it, so `in` is 0 and `out` is however much of the asset the shot
 * actually consumes. Written down rather than left implicit because workbook
 * item 4 asks an EDL for in/out points, and because the day an adapter starts
 * serving a window this is where that fact has to land.
 */
function sourceWindow(assets: ResolvedAsset[], durationSec: number): { inSec: number; outSec: number } {
  const visual = assets.find(a => a.kind === 'footage' || a.kind === 'avatar');
  if (!visual) return { inSec: 0, outSec: 0 };
  return { inSec: 0, outSec: round3(Math.min(visual.durationSec, durationSec)) };
}

function assemble(
  entries: Entry[],
  snapped: { times: number[]; offsetFrames: (number | null)[] },
  style: StyleProfile,
  music: MusicBed | null,
  warnings: string[],
): SceneResolved[] {
  const toleranceSec = style.pacing.beatQuantizeToleranceMs / 1000;
  const instances = assignBeatInstances(entries);

  const staged = entries.map((entry, i) => {
    const startSec = round3(snapped.times[i]!);
    const durationSec = round3(snapped.times[i + 1]! - startSec);

    const previous = entries[i - 1];
    const transitionIn: Transition =
      i === 0
        ? { type: 'cut', durationSec: 0 }
        : pickTransition(previous!.scene.template, entry, style, music, startSec, toleranceSec);

    const { captions, warnings: captionWarnings } = buildCaptions(
      entry.scene.id,
      entry.scene.vo,
      durationSec,
      style,
    );
    warnings.push(...captionWarnings);

    return {
      entry,
      startSec,
      durationSec,
      transitionIn,
      captions,
      onBeatOffsetFrames: snapped.offsetFrames[i] ?? null,
      instance: instances[i]!,
    };
  });

  enforceTransitionBudget(staged, style, warnings);

  return staged.map(s => {
    const source = sourceWindow(s.entry.assets, s.durationSec);
    return {
      id: s.entry.scene.id,
      template: s.entry.scene.template,
      intent: s.entry.scene.intent,
      emphasis: s.entry.scene.emphasis,
      slots: { ...s.entry.scene.slots },
      vo: s.entry.scene.vo,
      startSec: s.startSec,
      durationSec: s.durationSec,
      durationPolicy: s.entry.manifest.durationPolicy,
      transitionIn: s.transitionIn,
      assets: s.entry.assets,
      captions: s.captions as Caption[],

      /* EDL */
      beatId: s.entry.scene.beatId,
      beatKey: s.instance.key,
      shotIndexInBeat: s.instance.shotIndexInBeat,
      sourceInSec: source.inSec,
      sourceOutSec: source.outSec,
      onBeatOffsetFrames: s.onBeatOffsetFrames,
      informationDensity: s.entry.scene.informationDensity,
      burst: s.entry.scene.burst,
      scrim: { ...s.entry.scene.scrim },
      // Intent only at this point. Retime is a pure function of its inputs and
      // must not read pixels, so the alpha is solved one step later by
      // `solveScrims` and written back onto the storyboard.
      scrimSolved: null,
    };
  });
}

/**
 * Beat spans, derived from the shots after their times are final.
 *
 * Derived rather than carried down from the allocator on purpose: the allocator
 * proposes, but `fitToTarget` clamps and `quantize` snaps, so the allocator's
 * own numbers stop being true the moment those run. Reading the spans back off
 * the finished timeline is what makes `beats[]` describe the render rather than
 * the intention — and it is the only version a validator should be checking.
 */
function beatSpans(scenes: SceneResolved[], music: MusicBed | null, style: StyleProfile): BeatSpan[] {
  const spans: BeatSpan[] = [];
  for (const scene of scenes) {
    const last = spans[spans.length - 1];
    if (last && last.key === scene.beatKey) {
      last.durationSec = round3(scene.startSec + scene.durationSec - last.startSec);
      last.sceneIds.push(scene.id);
      continue;
    }
    spans.push({
      key: scene.beatKey,
      beatId: scene.beatId,
      startSec: scene.startSec,
      durationSec: scene.durationSec,
      sceneIds: [scene.id],
      snappedToSection: false,
    });
  }

  // Step 8's claim, verified against the finished timeline rather than trusted.
  if (music) {
    const tolerance = style.pacing.beatSectionSnapToleranceSec;
    const sections = sectionBoundaries(music);
    for (const span of spans) {
      span.snappedToSection = sections.some(s => Math.abs(s - span.startSec) <= tolerance);
    }
  }
  return spans;
}

function pickTransition(
  fromTemplate: TemplateId,
  entry: Entry,
  style: StyleProfile,
  music: MusicBed | null,
  atSec: number,
  toleranceSec: number,
): Transition {
  const boundary = music ? isBoundary(music, atSec, toleranceSec) : false;
  const band = music ? energyBand(energyAtTime(music, atSec)) : null;

  for (const rule of style.transitions.table) {
    if (rule.whenBoundary && !boundary) continue;
    if (rule.whenEnergy && rule.whenEnergy !== band) continue;
    if (rule.from !== '*' && rule.from !== fromTemplate) continue;
    if (rule.to !== '*' && rule.to !== entry.scene.template) continue;
    // A profile may not override a template's own contract.
    if (!entry.manifest.allowedTransitionsIn.includes(rule.use)) continue;

    return {
      type: rule.use,
      durationSec: rule.use === 'cut' ? 0 : rule.durationSec ?? style.transitions.defaultDurationSec,
    };
  }
  return { type: 'cut', durationSec: 0 };
}

interface Staged {
  entry: Entry;
  transitionIn: Transition;
}

/**
 * Plan §8 step 6: transitions are "subject to the per-30s budget". Transition
 * spam is the clearest amateur tell, so the excess is demoted here rather than
 * left for a human to notice. Lowest emphasis goes first — a decorative
 * transition on a `high` emphasis beat is the one most likely to be deliberate.
 */
function enforceTransitionBudget(staged: Staged[], style: StyleProfile, warnings: string[]): void {
  const total = staged.reduce((sum, s) => sum + (s.entry.duration || 0), 0);
  const budget = Math.max(1, Math.ceil(total / 30)) * style.transitions.budgetPer30s;

  const decorative = staged.filter(s => s.transitionIn.type !== 'cut');
  if (decorative.length <= budget) return;

  const rank: Record<string, number> = { low: 0, medium: 1, high: 2 };
  const demote = [...decorative]
    .sort((a, b) => (rank[a.entry.scene.emphasis] ?? 1) - (rank[b.entry.scene.emphasis] ?? 1))
    .slice(0, decorative.length - budget);

  for (const s of demote) s.transitionIn = { type: 'cut', durationSec: 0 };

  warnings.push(
    `${decorative.length} decorative transitions over ${total.toFixed(1)}s exceeded the budget of ${budget}; ` +
    `demoted ${demote.length} to cuts (lowest emphasis first)`,
  );
}
