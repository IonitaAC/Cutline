/**
 * The rule set — implementation plan §10.
 *
 * Thresholds live in the style profile, never here. A rule states *what* is
 * wrong; the profile states *how much* is too much, so a trailer and a
 * corporate explainer can disagree without a code change.
 *
 * Not implemented here, on purpose:
 *   text.safe-box, text.contrast   delegated to `hyperframes inspect` and
 *                                  `hyperframes validate`, which measure the
 *                                  rendered DOM. §13 lists them as the gates.
 *   audio.vo-clip                  needs waveform analysis of the mixed track;
 *                                  belongs next to the audio graph, not here.
 */
import { TEMPLATES } from '../compose/registry.js';
import { legibilityFloorSec } from '../retime/retime.js';
import { effectiveRange } from '../retime/pacing.js';
import { gridInterval } from '../schema/music.js';
import { slotTextElements, wordCount, type Finding, type Rule } from './types.js';
import type { SceneResolved } from '../schema/storyboard.js';
import type { StyleProfile } from '../schema/style.js';
import { BEATS } from '../beats/library.js';
import { EDL_FPS } from '../schema/edl.js';
import { distinctRequests } from '../adapters/cache.js';
import { beatSpeechBudgetSec, lockedSpeechSec, MIN_SHOT_SEC } from '../plan/constraints.js';

/* ─────────────── pre-generation ─────────────── */

const hookFirst: Rule = {
  id: 'structure.hook-first',
  phase: 'pre-generation',
  severity: 'error',
  describe: 'Scene 1 intent must be `hook`',
  check: ctx => {
    const first = ctx.draft?.scenes[0];
    if (!first || first.intent === 'hook') return [];
    return [{
      ruleId: 'structure.hook-first',
      severity: 'error',
      sceneId: first.id,
      message: `first scene has intent "${first.intent}", not "hook"`,
      values: { intent: first.intent },
    }];
  },
};

const hasCta: Rule = {
  id: 'structure.has-cta',
  phase: 'pre-generation',
  severity: 'error',
  describe: 'Last scene must be `outro-cta`',
  check: ctx => {
    const scenes = ctx.draft?.scenes ?? [];
    const last = scenes[scenes.length - 1];
    if (!last || last.template === 'outro-cta') return [];
    return [{
      ruleId: 'structure.has-cta',
      severity: 'error',
      sceneId: last.id,
      message: `last scene is "${last.template}", not "outro-cta"`,
      values: { template: last.template },
    }];
  },
};

const templateRepeat: Rule = {
  id: 'structure.template-repeat',
  phase: 'pre-generation',
  severity: 'warn',
  describe: 'No more than maxConsecutiveSameTemplate identical templates in a row',
  check: ctx => {
    const scenes = ctx.draft?.scenes ?? [];
    const limit = ctx.style.lint.maxConsecutiveSameTemplate;
    const findings: Finding[] = [];

    let runStart = 0;
    for (let i = 1; i <= scenes.length; i++) {
      if (i < scenes.length && scenes[i]!.template === scenes[runStart]!.template) continue;
      const length = i - runStart;
      if (length > limit) {
        findings.push({
          ruleId: 'structure.template-repeat',
          severity: 'warn',
          sceneId: scenes[runStart]!.id,
          message: `${length} consecutive "${scenes[runStart]!.template}" scenes (limit ${limit})`,
          values: { run: length, limit },
        });
      }
      runStart = i;
    }
    return findings;
  },
};

const statDensity: Rule = {
  id: 'structure.stat-density',
  phase: 'pre-generation',
  severity: 'warn',
  describe: 'At least one stat-punch per 20s in hype profiles',
  check: ctx => {
    const draft = ctx.draft;
    if (!draft) return [];
    // Only meaningful where the profile actually cuts fast.
    if (ctx.style.pacing.baseShotSec > 2.5) return [];

    const target = draft.meta.targetDurationSec;
    const wanted = Math.floor(target / 20);
    const have = draft.scenes.filter(s => s.template === 'stat-punch').length;
    if (have >= wanted) return [];

    return [{
      ruleId: 'structure.stat-density',
      severity: 'warn',
      message: `${have} stat-punch scene(s) in ${target}s; a fast profile wants at least ${wanted}`,
      values: { have, wanted },
    }];
  },
};

const captionLength: Rule = {
  id: 'copy.caption-length',
  phase: 'pre-generation',
  severity: 'error',
  describe: 'Text exceeds the template slot maxChars, or the profile cap',
  check: ctx => {
    const findings: Finding[] = [];
    const profileCap = ctx.style.lint.maxTextChars;

    for (const scene of ctx.draft?.scenes ?? []) {
      const spec = TEMPLATES[scene.template].manifest.textSlots;
      for (const [slot, value] of Object.entries(scene.slots as Record<string, unknown>)) {
        if (typeof value !== 'string') continue;
        const templateLimit = spec[slot]?.maxChars;
        if (templateLimit === undefined) continue;

        const limit = profileCap === null ? templateLimit : Math.min(templateLimit, profileCap);
        if (value.length > limit) {
          const source = profileCap !== null && limit === profileCap ? `profile "${ctx.style.id}"` : 'the template';
          findings.push({
            ruleId: 'copy.caption-length',
            severity: 'error',
            sceneId: scene.id,
            message: `${slot} is ${value.length} chars, over the ${limit} ${source} allows`,
            values: { slot, length: value.length, limit },
          });
        }
      }
    }
    return findings;
  },
  autofix: (ctx, finding) => {
    const scene = ctx.draft?.scenes.find(s => s.id === finding.sceneId);
    const slot = finding.values?.['slot'] as string | undefined;
    const limit = finding.values?.['limit'] as number | undefined;
    if (!scene || !slot || !limit) return null;

    const slots = scene.slots as Record<string, unknown>;
    const original = slots[slot];
    if (typeof original !== 'string') return null;

    // Truncate at a word boundary, per §10.
    let cut = original.slice(0, limit);
    const lastSpace = cut.lastIndexOf(' ');
    if (lastSpace > limit * 0.5) cut = cut.slice(0, lastSpace);
    cut = cut.replace(/[\s,;:–-]+$/, '');

    slots[slot] = cut;
    return `${scene.id}.${slot}: "${original}" -> "${cut}"`;
  },
};

const statHeadline: Rule = {
  id: 'copy.stat-headline',
  phase: 'pre-generation',
  severity: 'error',
  describe: 'A stat-punch headline over 16 chars is a sentence, not a stat',
  check: ctx => {
    const findings: Finding[] = [];
    for (const scene of ctx.draft?.scenes ?? []) {
      if (scene.template !== 'stat-punch') continue;
      const headline = (scene.slots as { headline?: string }).headline ?? '';
      if (headline.length > 16) {
        findings.push({
          ruleId: 'copy.stat-headline',
          severity: 'error',
          sceneId: scene.id,
          message: `stat headline "${headline}" is ${headline.length} chars; a stat is a number or one word`,
          values: { headline, length: headline.length },
        });
      }
    }
    return findings;
  },
};

const voWordRate: Rule = {
  id: 'copy.vo-word-rate',
  phase: 'pre-generation',
  severity: 'warn',
  describe: 'VO word count implies a duration outside the template range',
  check: ctx => {
    const findings: Finding[] = [];
    const wps = 2.4;
    for (const scene of ctx.draft?.scenes ?? []) {
      if (!scene.vo) continue;
      const manifest = TEMPLATES[scene.template].manifest;
      const implied = wordCount(scene.vo) / wps + ctx.style.pacing.voPadSec;
      const override = ctx.style.pacing.durationRangeOverrides[scene.template];
      const max = override?.max ?? manifest.durationRange.max;
      if (implied > max) {
        findings.push({
          ruleId: 'copy.vo-word-rate',
          severity: 'warn',
          sceneId: scene.id,
          message: `VO implies ${implied.toFixed(1)}s, over ${scene.template}'s ${max}s ceiling`,
          values: { implied, max },
        });
      }
    }
    return findings;
  },
};

const promptQuality: Rule = {
  id: 'gen.prompt-quality',
  phase: 'pre-generation',
  severity: 'warn',
  describe: 'A footage prompt under 12 words produces generic output',
  check: ctx => {
    const findings: Finding[] = [];
    for (const scene of ctx.draft?.scenes ?? []) {
      for (const request of scene.generate) {
        if (request.kind !== 'footage') continue;
        const words = wordCount(request.prompt);
        if (words < 12) {
          findings.push({
            ruleId: 'gen.prompt-quality',
            severity: 'warn',
            sceneId: scene.id,
            message: `footage prompt is ${words} words; under 12 tends to return stock-looking output`,
            values: { words },
          });
        }
      }
    }
    return findings;
  },
};

const costCeiling: Rule = {
  id: 'gen.cost-ceiling',
  phase: 'pre-generation',
  severity: 'error',
  describe: 'Total generative clips exceed the run budget',
  check: ctx => {
    const limit = ctx.style.lint.maxGenerativeClips;
    if (limit === null) return [];

    /*
     * Distinct requests, not raw ones.
     *
     * This rule is a budget gate, and the budget is jobs submitted rather than
     * lines of JSON: `runAdapters` collapses two scenes asking for the identical
     * clip into one `PendingWork` with two claims, so a repeated prompt has
     * always been billed once and counted twice. That over-pricing was invisible
     * while repeats were accidental. It stopped being invisible when carrying a
     * neighbour's footage across a text shot became how those shots get a
     * background — under the old count, a free borrow looked like a new clip and
     * this error fired on drafts that cost nothing extra.
     *
     * Both numbers are reported, because the difference between them is the
     * saving and a reader should be able to see it.
     */
    const scenes = ctx.draft?.scenes ?? [];
    const requests = scenes.reduce((sum, s) => sum + s.generate.length, 0);
    const clips = distinctRequests(scenes);
    if (clips <= limit) return [];

    return [{
      ruleId: 'gen.cost-ceiling',
      severity: 'error',
      message:
        `${clips} generative clip(s) requested, budget allows ${limit}` +
        (requests !== clips ? ` (${requests} requests, ${requests - clips} of them shared)` : '') +
        '. Cut scenes or raise lint.maxGenerativeClips deliberately.',
      values: { clips, requests, limit },
    }];
  },
};

/* ─────────────── post-retime ─────────────── */

/**
 * §10's `audio.vo-clip`: "A cut lands mid-word in the VO."
 *
 * No waveform analysis needed — the storyboard already knows how long the VO
 * clip is and how long its scene is. If the clip outlasts the shot, the cut
 * lands on top of speech, and the retime pass only guards this for `vo_driven`
 * templates. A `broll-caption` carrying a voice track is the case that slips
 * through.
 */
const voClip: Rule = {
  id: 'audio.vo-clip',
  phase: 'post-retime',
  severity: 'error',
  describe: 'A cut lands mid-word because the VO outlasts its shot',
  check: ctx => {
    const findings: Finding[] = [];
    const headPad = ctx.style.pacing.voPadSec / 2;

    for (const scene of ctx.resolved?.scenes ?? []) {
      const vo = scene.assets.find(a => a.kind === 'voice')
        ?? scene.assets.find(a => a.kind === 'avatar' && a.hasAudio);
      if (!vo) continue;

      const available = scene.durationSec - headPad;
      const overrun = vo.durationSec - available;
      if (overrun > 0.05) {
        findings.push({
          ruleId: 'audio.vo-clip',
          severity: 'error',
          sceneId: scene.id,
          message:
            `VO is ${vo.durationSec.toFixed(2)}s but only ${available.toFixed(2)}s fits; ` +
            `the cut clips ${overrun.toFixed(2)}s of speech`,
          values: { voDuration: vo.durationSec, available, overrun },
        });
      }
    }
    return findings;
  },
};

/**
 * Workbook item 6 — the 32-frame floor, and its one carve-out.
 *
 * "There should be a minimum shot length of 32 frames or 1.08s (at 30 fps) below
 * that it's a flash frame, not a shot. Allow it only in an explicit **burst**
 * block of 3 to 5 shots, max one burst per 30s, **this rule only applies if a
 * client puts the prompt input of creating the video says it**."
 *
 * The exemption used to be `template === 'stat-punch'`, unconditionally — every
 * stat-punch in every render, whether or not anything asked for a burst. That is
 * much wider than the workbook allows and it made the floor unenforceable
 * exactly where a trailer is most likely to break it.
 *
 * Now the carve-out is the `burst` flag, which the planner only sets when the
 * brief asks, and the burst itself has to be well-formed: a run of 3–5
 * consecutive shots, and at most one such run per 30s of runtime. A malformed
 * burst does not exempt anything — it is reported as a burst problem, so the
 * finding names the real fault instead of a shot length that was a consequence.
 */
const minDuration: Rule = {
  id: 'shot.min-duration',
  phase: 'post-retime',
  severity: 'error',
  describe: 'Shot under minShotSec outside a well-formed burst block (profile: lint.minShotSec)',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb) return [];
    const findings: Finding[] = [];
    const limit = ctx.style.lint.minShotSec;
    const rules = ctx.style.lint.edl.burst;

    // Runs of consecutive burst shots.
    const runs: { start: number; length: number }[] = [];
    sb.scenes.forEach((scene, i) => {
      if (!scene.burst) return;
      const last = runs[runs.length - 1];
      if (last && last.start + last.length === i) last.length += 1;
      else runs.push({ start: i, length: 1 });
    });

    const wellFormed = new Set<string>();
    const allowedBursts = Math.max(1, Math.ceil(sb.totalDurationSec / 30) * rules.maxPer30s);

    runs.forEach((run, index) => {
      const scenes = sb.scenes.slice(run.start, run.start + run.length);
      if (run.length < rules.minShots || run.length > rules.maxShots) {
        findings.push({
          ruleId: 'shot.min-duration',
          severity: 'error',
          sceneId: scenes[0]!.id,
          message:
            `burst of ${run.length} shot(s) starting at ${scenes[0]!.id}; a burst is ` +
            `${rules.minShots}–${rules.maxShots} shots. It does not exempt anything from the ` +
            `${limit}s floor`,
          values: { length: run.length, min: rules.minShots, max: rules.maxShots },
        });
        return;
      }
      if (index >= allowedBursts) {
        findings.push({
          ruleId: 'shot.min-duration',
          severity: 'error',
          sceneId: scenes[0]!.id,
          message:
            `burst ${index + 1} of ${runs.length} at ${scenes[0]!.id}; ` +
            `${sb.totalDurationSec.toFixed(0)}s of runtime allows ${allowedBursts}`,
          values: { burstIndex: index + 1, bursts: runs.length, allowedBursts },
        });
        return;
      }
      for (const scene of scenes) wellFormed.add(scene.id);
    });

    for (const scene of sb.scenes) {
      if (wellFormed.has(scene.id)) continue;
      if (scene.durationSec >= limit - 1e-6) continue;
      findings.push({
        ruleId: 'shot.min-duration',
        severity: 'error',
        sceneId: scene.id,
        message:
          `${scene.durationSec.toFixed(2)}s is under the ${limit}s minimum shot; ` +
          'below 32 frames it reads as a flash frame, not a shot',
        values: { duration: scene.durationSec, limit, burst: scene.burst },
      });
    }
    return findings;
  },
};

const maxStatic: Rule = {
  id: 'shot.max-static',
  phase: 'post-retime',
  severity: 'warn',
  describe: 'Shot longer than maxStaticShotSec with no footage to carry it',
  check: ctx => {
    const findings: Finding[] = [];
    const limit = ctx.style.lint.maxStaticShotSec;
    for (const scene of ctx.resolved?.scenes ?? []) {
      const hasMotion = scene.assets.some(a => a.kind === 'footage' || a.kind === 'avatar');
      if (!hasMotion && scene.durationSec > limit) {
        findings.push({
          ruleId: 'shot.max-static',
          severity: 'warn',
          sceneId: scene.id,
          message: `${scene.durationSec.toFixed(2)}s with no moving asset, over the ${limit}s static ceiling`,
          values: { duration: scene.durationSec, limit },
        });
      }
    }
    return findings;
  },
};

/**
 * The rule the "you don't have time to read the slides" complaint maps to.
 * The retime pass now enforces this as a floor, so a finding here means the
 * copy is too long for the template's ceiling rather than the pacing being off.
 */
const minOnScreen: Rule = {
  id: 'text.min-on-screen',
  phase: 'post-retime',
  severity: 'error',
  describe: 'On-screen time below floor + perWord x words',
  check: ctx => {
    const findings: Finding[] = [];
    for (const scene of ctx.resolved?.scenes ?? []) {
      const need = legibilityFloorSec(scene.template, scene.slots, ctx.style);
      if (need.words === 0) continue;
      /*
       * Tolerance is one frame, not 1e-3.
       *
       * Beat quantisation lands boundaries on musical time, which is not frame
       * time, so a scene routinely misses its legibility floor by a few hundred
       * microseconds — and reported it as an error whose own message read "gets
       * 2.50s, needs 2.50s". Below one frame the shortfall does not exist in the
       * output: the render is 30fps, and a frame either shows or it does not.
       */
      if (scene.durationSec + 1 / EDL_FPS < need.sec) {
        findings.push({
          ruleId: 'text.min-on-screen',
          severity: 'error',
          sceneId: scene.id,
          message:
            `${need.words} words on screen for ${scene.durationSec.toFixed(2)}s; ` +
            `needs ${need.sec.toFixed(2)}s to be readable`,
          values: { words: need.words, duration: scene.durationSec, required: need.sec },
        });
      }
    }
    return findings;
  },
};

/**
 * Workbook item 16, as a report rather than a constraint.
 *
 * "Animation time does not count as read time — if the text takes 8 frames to
 * animate in, hold time starts after that." True, and this measures it: the
 * readable window is `durationSec − textSettleSec`, and if that is short of what
 * the copy needs, the caption is not finishable even though `text.min-on-screen`
 * is satisfied.
 *
 * **Warn, not error, and deliberately.** The settle term was briefly folded into
 * `text.min-on-screen`'s floor, which forced every text shot in a long piece
 * longer and pushed a 120s target to 127.8s — against a schema that caps
 * `targetDurationSec` at 120. Duration is the harder promise, so it wins and this
 * reports the cost instead of silently rewriting the edit. See
 * `legibilityFloorSec`.
 *
 * There is no autofix on purpose. The three real remedies — fewer words, a
 * faster entrance, a longer shot — are all editorial, and a linter picking one
 * would be making a taste decision behind the editor's back.
 */
/**
 * How much of the needed read time a shot must actually deliver before this is
 * worth saying out loud.
 *
 * Not a tolerance for measurement error — a noise floor. Shots routinely sit
 * *exactly* on their legibility floor, because that is what the floor is for, so
 * subtracting any entrance at all puts them fractionally under and the rule
 * fired on essentially every text shot in the piece: 34 warnings on a 120s
 * render. A warning that fires on everything is read as background and stops
 * being a warning.
 *
 * At 0.85 it separates the two cases that actually differ. A shot delivering 89%
 * of the read time is marginal and the viewer will very likely finish; one
 * delivering 71% — measured on a `title-card` whose entrance is 0.55s of a 1.90s
 * shot — is a caption people will miss. Only the second is a finding.
 */
const READABLE_FRACTION_FLOOR = 0.85;

const readableAfterEntrance: Rule = {
  id: 'text.readable-after-entrance',
  phase: 'post-retime',
  severity: 'warn',
  describe: 'Entrance animation eats enough of the shot that the text cannot be finished',
  check: ctx => {
    const findings: Finding[] = [];
    for (const scene of ctx.resolved?.scenes ?? []) {
      const need = legibilityFloorSec(scene.template, scene.slots, ctx.style);
      if (need.words === 0 || need.settleSec <= 0) continue;

      const readable = scene.durationSec - need.settleSec;
      // Same one-frame tolerance as `text.min-on-screen`, for the same reason:
      // beat quantisation lands boundaries on musical time, not frame time.
      if (readable + 1 / EDL_FPS >= need.sec * READABLE_FRACTION_FLOOR) continue;

      findings.push({
        ruleId: 'text.readable-after-entrance',
        severity: 'warn',
        sceneId: scene.id,
        message:
          `${need.words} words readable for ${Math.max(0, readable).toFixed(2)}s of a ` +
          `${scene.durationSec.toFixed(2)}s shot (${need.settleSec.toFixed(2)}s of it is the ` +
          `entrance animation); needs ${need.sec.toFixed(2)}s`,
        values: {
          words: need.words,
          duration: scene.durationSec,
          settle: need.settleSec,
          readable: Math.max(0, readable),
          required: need.sec,
        },
      });
    }
    return findings;
  },
};

const simultaneousText: Rule = {
  id: 'text.simultaneous',
  phase: 'post-retime',
  severity: 'error',
  describe: 'More than maxSimultaneousTextElements visible at once',
  check: ctx => {
    const findings: Finding[] = [];
    const limit = ctx.style.lint.maxSimultaneousTextElements;
    for (const scene of ctx.resolved?.scenes ?? []) {
      const elements = slotTextElements(TEMPLATES[scene.template].manifest.textSlots, scene.slots);
      if (elements.length > limit) {
        findings.push({
          ruleId: 'text.simultaneous',
          severity: 'error',
          sceneId: scene.id,
          message: `${elements.length} text elements (${elements.join(', ')}); limit is ${limit}`,
          values: { elements, limit },
        });
      }
    }
    return findings;
  },
};

/*
 * ─────────────── on-beat: three rules, not one ratio ───────────────
 *
 * `rhythm.on-beat-ratio` and `lint.minOnBeatRatio` are **gone**. The workbook is
 * blunt about why:
 *
 *   "Replace it with tiers on the cut, not a percentage of the timeline. […]
 *    report the offset distribution rather than a pass count. 'Cut 14 lands 4
 *    frames late on the reveal' is actionable. 'on-beat ratio 0.58, FAIL' is not."
 *
 * A single ratio mixed three populations that deserve different verdicts: an act
 * boundary that must land on the grid, a cut inside a high-energy beat that
 * should, and a cut inside a breath or a reveal that has no business being
 * measured at all. Averaging them produced a number that could not be acted on
 * and, per README, was being compared against a threshold "borrowed from the
 * plan" that nobody had calibrated.
 *
 * Which population a cut belongs to is a property of the beat it opens, so it is
 * declared once in `src/beats/library.ts` as `countsTowardOnBeat` rather than
 * looked up here. The old rule's genuine insight — that a miss touching a
 * `vo_driven` scene is deliberate and not worth chasing — is kept, and now
 * appears in the two rules where it changes the verdict.
 */

/** Was the cut opening this scene measured at all? */
function measuredCut(scene: SceneResolved, index: number): boolean {
  return index > 0 && scene.onBeatOffsetFrames !== null;
}

function insideWindow(offsetFrames: number, style: StyleProfile): boolean {
  const { early, late } = style.lint.onBeat.toleranceFrames;
  return offsetFrames >= early && offsetFrames <= late;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

function describeOffset(scene: SceneResolved): string {
  const off = scene.onBeatOffsetFrames ?? 0;
  if (off === 0) return 'exactly on the grid';
  return `${Math.abs(off)} frame(s) ${off < 0 ? 'early' : 'late'}`;
}

/**
 * "Act boundaries […] must land on grid. Hard error, no ratio, 100% or fail."
 *
 * The beats whose opening cut is an act boundary are `hook`, `re-hook` and the
 * CTA — the ones the library marks `countsTowardOnBeat: 'error'`. Severity is
 * read from the profile so a corporate explainer can disagree with a trailer,
 * which is the same discipline every other threshold in this file follows.
 */
const actBoundaryOnGrid: Rule = {
  id: 'rhythm.act-boundary-on-grid',
  phase: 'post-retime',
  severity: 'error',
  describe: 'An act boundary did not land on the grid (profile: lint.onBeat.actBoundary)',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb || !sb.music) return [];

    const severity = ctx.style.lint.onBeat.actBoundary;
    const { early, late } = ctx.style.lint.onBeat.toleranceFrames;
    const findings: Finding[] = [];

    sb.scenes.forEach((scene, i) => {
      if (!measuredCut(scene, i)) return;
      if (BEATS[scene.beatId].countsTowardOnBeat !== 'error') return;
      /*
       * The act boundary is the cut *into* the beat — its first shot — not every
       * cut inside it. "Act boundaries (hook→tension, reveal, re-hook, CTA in)"
       * names four transitions, not four regions. Without this a four-shot
       * re-hook raised four errors for one boundary, three of which were cuts
       * the workbook explicitly grades on a softer scale.
       */
      if (scene.shotIndexInBeat !== 0) return;
      const off = scene.onBeatOffsetFrames!;
      if (insideWindow(off, ctx.style)) return;

      /*
       * The cut moves by changing the shot before it. When that shot cannot get
       * shorter, the boundary is unreachable and this stops being an error.
       *
       * Two ways to be pinned, and both are decisions the pipeline made
       * correctly rather than faults to block a render over:
       *
       *   speech    a `vo_driven` shot is as long as what was said in it, and §8
       *             is unambiguous that VO wins.
       *   legibility a shot sitting on `floor + perWord x words` is already the
       *             shortest its own copy can be read in.
       *
       * Measured on a 75s piece: s31 held "100%" and "traceable end to end" — 5
       * words, a 2.200s floor — and sat at exactly 2.200s. Landing the cut on the
       * grid needed 2.133s. Nothing downstream could deliver that: `repair` moves
       * one shot at a time against its own floor, and the allocator's beat
       * boundaries do not survive `applyAllocation`'s rescale. So the rule blocked
       * renders over a conflict it was itself the wrong layer to resolve.
       *
       * It still reports, at `warn`, and says which constraint won. The
       * workbook's "100% or fail" holds wherever the cut can actually move; where
       * it cannot, the honest output is the reason rather than a stop.
       */
      const previous = sb.scenes[i - 1]!;
      const speechBound = scene.durationPolicy === 'vo_driven' || previous.durationPolicy === 'vo_driven';

      const range = effectiveRange(TEMPLATES[previous.template].manifest, ctx.style);
      const legibility = legibilityFloorSec(previous.template, previous.slots, ctx.style);
      const floor = Math.max(range.min, legibility.words > 0 ? legibility.sec : 0);
      const atFloor = previous.durationSec <= floor + 1 / EDL_FPS;

      /*
       * Third way to be pinned: the move is legal but nothing can pay for it.
       *
       * Total runtime is locked, so moving this boundary means taking the same
       * seconds from a shot on the **far side** of it — anything earlier is part
       * of the prefix sum that puts the boundary where it is, and cancels the
       * move exactly. In a floor-bound piece there is often no such shot: every
       * candidate is already sitting on `floor + perWord x words`.
       *
       * Measured on a 90s `corporate-clean` piece where 22 of 24 text shots were
       * at their floor: the cut into `re-hook#1` was 8 frames early, `s28` could
       * legally grow, and the whole tail of the timeline had nothing to give.
       * Without this the rule called that a hard error and blocked the render
       * over an arrangement no downstream step could have produced differently —
       * the same wrong-layer mistake the `atFloor` case above documents.
       */
      const neededSec = Math.abs(off) / EDL_FPS;
      let slackAfter = 0;
      for (let j = i; j < sb.scenes.length && slackAfter < neededSec; j++) {
        const candidate = sb.scenes[j]!;
        if (candidate.durationPolicy === 'vo_driven') continue;
        /*
         * The CTA's length is owned by `beat.cta-share`, which is itself an
         * error, so its slack is not free to spend here — repair sees the same
         * thing as a `claimed` shot and refuses to raid it. Counting it would
         * make this check disagree with the pass it is describing, and report a
         * hard error for a move repair had already established it cannot make.
         */
        if (BEATS[candidate.beatId].id === 'cta') continue;
        const candidateRange = effectiveRange(TEMPLATES[candidate.template].manifest, ctx.style);
        const candidateLegibility = legibilityFloorSec(candidate.template, candidate.slots, ctx.style);
        const candidateFloor = Math.max(
          candidateRange.min,
          candidateLegibility.words > 0 ? candidateLegibility.sec : 0,
        );
        slackAfter += Math.max(0, candidate.durationSec - candidateFloor);
      }
      const unfundable = slackAfter + 1 / EDL_FPS < neededSec;

      // Only a *late* cut needs the previous shot to shrink. An early one needs
      // it to grow, which the floor does not prevent.
      const pinned = speechBound || (atFloor && off > late) || unfundable;

      findings.push({
        ruleId: 'rhythm.act-boundary-on-grid',
        severity: pinned ? 'warn' : severity,
        sceneId: scene.id,
        message:
          `cut into ${scene.beatKey} (${scene.id}) lands ${describeOffset(scene)}; ` +
          `the window is ${early}..+${late} frames.` +
          (speechBound
            ? ' This boundary touches a vo_driven scene, so the cut cannot move — ' +
              'move the beat onto the music instead (workbook: "move the reveal, not the music").'
            : atFloor && off > late
              ? ` ${previous.id} is already at its ${floor.toFixed(2)}s legibility floor ` +
                `(${legibility.words} words), so the cut cannot move earlier. Shorten its copy ` +
                'or move the beat.'
              : unfundable
                ? ` Moving it needs ${neededSec.toFixed(2)}s from a shot after the boundary, and ` +
                  `only ${slackAfter.toFixed(2)}s is available — every candidate is on its own ` +
                  'floor. Shorten some copy later in the piece, or move the beat.'
                : ''),
        values: {
          offsetFrames: off, early, late, beatKey: scene.beatKey,
          speechBound, previousAtFloor: atFloor, previousFloorSec: round2(floor),
          unfundable, slackAfterSec: round2(slackAfter), neededSec: round2(neededSec), pinned,
        },
      });
    });
    return findings;
  },
};

/**
 * "Cuts inside high-energy beats (proof, escalation): should land on grid. Warn
 * per cut, and warn if the beat's own hit rate drops below ~0.7."
 *
 * Per beat, not per timeline — which is the whole point. One ragged proof block
 * in an otherwise tight edit is a finding about that block, and averaging it
 * across the piece is what hid it before.
 */
const beatHitRate: Rule = {
  id: 'rhythm.beat-hit-rate',
  phase: 'post-retime',
  severity: 'warn',
  describe: 'A high-energy beat landed too few of its cuts on the grid (profile: lint.onBeat.highEnergyMinHitRate)',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb || !sb.music) return [];

    const wanted = ctx.style.lint.onBeat.highEnergyMinHitRate;
    const byScene = new Map(sb.scenes.map((s, i) => [s.id, i] as const));
    const findings: Finding[] = [];

    for (const span of sb.beats) {
      if (BEATS[span.beatId].countsTowardOnBeat !== 'warn') continue;

      const measured = span.sceneIds
        .map(id => sb.scenes[byScene.get(id)!]!)
        .filter((s, _n) => measuredCut(s, byScene.get(s.id)!));
      if (measured.length === 0) continue;

      const hits = measured.filter(s => insideWindow(s.onBeatOffsetFrames!, ctx.style)).length;
      const rate = hits / measured.length;
      if (rate >= wanted) continue;

      const worst = measured.reduce((a, b) =>
        Math.abs(b.onBeatOffsetFrames!) > Math.abs(a.onBeatOffsetFrames!) ? b : a);

      findings.push({
        ruleId: 'rhythm.beat-hit-rate',
        severity: 'warn',
        sceneId: worst.id,
        message:
          `${span.key} landed ${hits}/${measured.length} cuts in the window ` +
          `(${(rate * 100).toFixed(0)}%, profile wants ${(wanted * 100).toFixed(0)}%); ` +
          `worst is ${worst.id}, ${describeOffset(worst)}`,
        values: { beatKey: span.key, hits, measured: measured.length, rate, wanted, worst: worst.id },
      });
    }
    return findings;
  },
};

/**
 * The distribution, always emitted.
 *
 * `info`, so it never blocks and never nags — it exists so a run's report
 * carries the numbers a person needs to judge whether the edit cuts to the music,
 * instead of a pass count that has already thrown that information away. This is
 * the "report the offset distribution" half of the workbook's replacement, and
 * it is the reason the other two rules can afford to be quiet.
 */
const offsetReport: Rule = {
  id: 'rhythm.offset-report',
  phase: 'post-retime',
  severity: 'info',
  describe: 'Signed on-beat offset distribution across every measured cut',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb || !sb.music) return [];

    const measured = sb.scenes.filter((s, i) => measuredCut(s, i));
    if (measured.length === 0) return [];

    const offsets = measured.map(s => s.onBeatOffsetFrames!);
    const meanSigned = offsets.reduce((a, b) => a + b, 0) / offsets.length;
    const inWindow = measured.filter(s => insideWindow(s.onBeatOffsetFrames!, ctx.style)).length;
    const worst = measured.reduce((a, b) =>
      Math.abs(b.onBeatOffsetFrames!) > Math.abs(a.onBeatOffsetFrames!) ? b : a);
    const excluded = sb.scenes.length - 1 - measured.length;

    return [{
      ruleId: 'rhythm.offset-report',
      severity: 'info',
      sceneId: worst.id,
      message:
        `${inWindow}/${measured.length} measured cuts in the window; ` +
        `mean signed offset ${meanSigned >= 0 ? '+' : ''}${meanSigned.toFixed(1)} frames ` +
        `(${meanSigned >= 0 ? 'late' : 'early'}); worst is ${worst.id} in ${worst.beatKey}, ` +
        `${describeOffset(worst)}. ${excluded} cut(s) excluded (breath, reveal, held CTA).`,
      values: {
        measured: measured.length,
        inWindow,
        meanSignedFrames: Math.round(meanSigned * 100) / 100,
        worstScene: worst.id,
        worstOffsetFrames: worst.onBeatOffsetFrames,
        excluded,
      },
    }];
  },
};

/*
 * `rhythm.monotony` — the slideshow detector — is **retired**.
 *
 * It measured the standard deviation of shot length across the whole piece, and
 * it was right about the problem and wrong about the unit. Quantising cuts to a
 * beat grid necessarily quantises shot lengths, so at 124 BPM every shot is a
 * whole number of 0.484s beats and the deviation collapses even when the edit is
 * genuinely varied — a 2-3-4-3-2 beat pattern is not a slideshow. The rule had
 * to be taught to measure in grid units to stop firing falsely, which made it a
 * measurement about the grid as much as about the edit.
 *
 * Workbook item 8 asks the question in a form that does not have that problem:
 * "Never two adjacent shots within 10% of the same duration. Force at least 15%
 * variance between neighbors." A comparison between neighbours in real seconds
 * is immune to what the grid did, and it names the offending pair instead of
 * reporting one number about the whole timeline.
 *
 * `shot.neighbour-variance` in `rules.edl.ts` is that rule. This one is gone
 * rather than left registered beside it, because two rules reporting the same
 * defect on different scales is how a report stops being read.
 */

const transitionBudget: Rule = {
  id: 'transition.budget',
  phase: 'post-retime',
  severity: 'error',
  describe: 'More decorative transitions than budgetPer30s allows',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb) return [];
    const budget = Math.max(1, Math.ceil(sb.totalDurationSec / 30)) * ctx.style.transitions.budgetPer30s;
    const decorative = sb.scenes.filter(s => s.transitionIn.type !== 'cut');
    if (decorative.length <= budget) return [];
    return [{
      ruleId: 'transition.budget',
      severity: 'error',
      message: `${decorative.length} decorative transitions over ${sb.totalDurationSec.toFixed(1)}s; budget is ${budget}`,
      values: { count: decorative.length, budget },
    }];
  },
  autofix: (ctx, finding) => {
    const sb = ctx.resolved;
    if (!sb) return null;
    const budget = finding.values?.['budget'] as number;
    const rank: Record<string, number> = { low: 0, medium: 1, high: 2 };
    const decorative = sb.scenes.filter(s => s.transitionIn.type !== 'cut');
    const demote = [...decorative]
      .sort((a, b) => (rank[a.emphasis] ?? 1) - (rank[b.emphasis] ?? 1))
      .slice(0, decorative.length - budget);
    if (demote.length === 0) return null;
    for (const scene of demote) scene.transitionIn = { type: 'cut', durationSec: 0 };
    return `demoted ${demote.map(s => s.id).join(', ')} to cuts (lowest emphasis first)`;
  },
};

const sameTemplateDissolve: Rule = {
  id: 'transition.same-template-dissolve',
  phase: 'post-retime',
  severity: 'error',
  describe: 'Dissolve between two scenes of the same template',
  check: ctx => {
    const findings: Finding[] = [];
    const scenes = ctx.resolved?.scenes ?? [];
    for (let i = 1; i < scenes.length; i++) {
      const prev = scenes[i - 1]!;
      const cur = scenes[i]!;
      const dissolve = cur.transitionIn.type === 'fade' || cur.transitionIn.type === 'blur-cross';
      if (dissolve && prev.template === cur.template) {
        findings.push({
          ruleId: 'transition.same-template-dissolve',
          severity: 'error',
          sceneId: cur.id,
          message: `${cur.transitionIn.type} between two "${cur.template}" scenes; use a cut`,
          values: { transition: cur.transitionIn.type, template: cur.template },
        });
      }
    }
    return findings;
  },
  autofix: (ctx, finding) => {
    const scene = ctx.resolved?.scenes.find(s => s.id === finding.sceneId);
    if (!scene) return null;
    const was = scene.transitionIn.type;
    scene.transitionIn = { type: 'cut', durationSec: 0 };
    return `${scene.id}: ${was} -> cut`;
  },
};

/**
 * Superseded by `beat.hook-by-4s`, and demoted to a warning because Stage 1 made
 * it unsatisfiable.
 *
 * §10 gave each profile its own `hookMustLandBySec`; the workbook replaced that
 * with one absolute number — "Hook ends by 4s absolute, always. Not 10% of
 * runtime." — which is the `'edl'`-phase rule `beat.hook-by-4s`, and that one
 * still blocks.
 *
 * The two now contradict each other by construction. `hook` is a FIXED beat, so
 * the allocator gives it its ideal 3-4s at every runtime; the allocator then
 * clamps to the template ceiling, which under `rapid-trailer` is 2.0s for
 * `title-card`. That profile's `hookMustLandBySec` is **1.5s**, so the hook is
 * over the line before any copy exists and no draft can satisfy it. It blocked
 * `platform-launch` from composing at all, which in turn blocked golden capture
 * for the whole set.
 *
 * Demoted rather than deleted: as a *preference* — "this profile likes its hook
 * tighter than the 4s ceiling" — it still says something true and worth reading.
 * As a gate it was enforcing a pacing model the beat allocator replaced. Same
 * move as `rhythm.monotony` giving way to `shot.neighbour-variance` and
 * `lint.minOnBeatRatio` giving way to per-cut tiers.
 */
const hookTiming: Rule = {
  id: 'pacing.hook-timing',
  phase: 'post-retime',
  severity: 'warn',
  describe: 'Hook lands later than this profile prefers (see beat.hook-by-4s for the gate)',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb) return [];
    const limit = ctx.style.lint.hookMustLandBySec;
    const hook = sb.scenes.find(s => s.intent === 'hook');
    if (!hook) {
      return [{ ruleId: 'pacing.hook-timing', severity: 'warn', message: 'no scene has intent "hook"' }];
    }
    const landsAt = hook.startSec + hook.durationSec;
    if (landsAt <= limit) return [];
    return [{
      ruleId: 'pacing.hook-timing',
      severity: 'warn',
      sceneId: hook.id,
      message: `hook finishes at ${landsAt.toFixed(2)}s, past the ${limit}s deadline`,
      values: { landsAt, limit },
    }];
  },
};

/**
 * §10: "Music hard-stops when profile says `resolve`."
 *
 * The check is a disagreement between the profile and the bed. A bed annotated
 * `resolve` was authored to land on a chord; cutting it off mid-phrase is the
 * audible version of a jump cut, and the reverse — asking a bed that hard-stops
 * to resolve — cannot be honoured at all.
 */
const musicTail: Rule = {
  id: 'audio.music-tail',
  phase: 'post-retime',
  severity: 'warn',
  describe: 'Profile and music bed disagree about how the track should end',
  check: ctx => {
    const sb = ctx.resolved;
    if (!sb || !sb.music || !ctx.music) return [];

    const bedBehaviour = ctx.music.endBehavior;
    const wanted = ctx.style.audio.musicEndsWith;
    if (wanted === bedBehaviour) return [];

    return [{
      ruleId: 'audio.music-tail',
      severity: 'warn',
      message: `profile ends music with "${wanted}" but bed "${sb.music.bedId}" is annotated "${bedBehaviour}"`,
      values: { wanted, bedBehaviour, bedId: sb.music.bedId },
    }];
  },
};


/**
 * Workbook item 8, and the reason `VARIANCE_CYCLE` was silently off.
 *
 * Locked speech cannot be compressed by retime, so a beat handed more speech
 * than the allocator budgeted it has no give left. `applyAllocation` computes
 * `share = max(0, budget - lockedSec) / flexible.length`, which is exactly 0 in
 * an overflowing beat: every flexible shot clamps to its floor, the variance
 * cycle stops applying, and `fitToTarget` takes the overrun out of the rest of
 * the piece. The total still comes out exact, which is why nothing ever looked
 * wrong.
 *
 * Measured on the eval set, 25 Aug 2026: every piece put *all* its locked
 * speech in one beat - `tension#1`, always - and 6 of 86 beats were over
 * budget.
 *
 * **A rule rather than an `if` in `mock-planner`.** The planner also enforces
 * this now, but a planner is swappable and Phase 8 will bring another one; a
 * constraint that lives only inside today's planner is one the next planner
 * does not inherit. This grades the *draft*, from the speech actually written
 * into it, so it holds whoever produced it.
 *
 * Needs `ctx.allocation`, which the orchestrator supplies and a hand-authored
 * draft has no equivalent of - the draft carries no seconds. Absent, it stands
 * down: the beat budget is the planner's contract, not a property of a file
 * somebody wrote by hand.
 */
const speechWithinBeatBudget: Rule = {
  id: 'beat.speech-within-budget',
  phase: 'pre-generation',
  severity: 'warn',
  describe: 'A beat may not lock more speech than its share of its own runtime',
  check: ctx => {
    const draft = ctx.draft;
    const allocation = ctx.allocation;
    if (!draft || !allocation) return [];

    const wordsOf = (text: string): number => text.trim().split(/\s+/).filter(Boolean).length;

    // Speech actually written into the draft, per beat. Read from the generate
    // requests rather than from a template's cap, so this measures what the
    // piece will really lock rather than what it was allowed to.
    /*
     * A draft scene carries `beatId` but not `beatKey` - only `SceneResolved`
     * has the key, and retime is what puts it there. Instances are runs of the
     * same id, exactly as the schema documents: `proof, proof, breath, proof`
     * is proof#1 (two shots), breath#1, proof#2. Derived here rather than
     * assumed positional against `allocation.beats`, so a draft whose scene
     * order disagrees with the allocation is measured on what it actually says.
     */
    const seen = new Map<string, number>();
    const keyOf: string[] = [];
    let previousId: string | null = null;
    for (const scene of draft.scenes) {
      if (scene.beatId !== previousId) {
        seen.set(scene.beatId, (seen.get(scene.beatId) ?? 0) + 1);
        previousId = scene.beatId;
      }
      keyOf.push(`${scene.beatId}#${seen.get(scene.beatId)}`);
    }

    const speechScenes = new Set<number>();
    const lockedByBeat = new Map<string, number>();
    draft.scenes.forEach((scene, i) => {
      let words = 0;
      for (const request of scene.generate) {
        if (request.kind === 'avatar') words += wordsOf(request.script);
        else if (request.kind === 'voice') words += wordsOf(request.text);
      }
      if (words === 0) return;
      speechScenes.add(i);
      const key = keyOf[i]!;
      lockedByBeat.set(key, (lockedByBeat.get(key) ?? 0) + lockedSpeechSec(words));
    });

    const findings: Finding[] = [];
    for (const beat of allocation.beats) {
      const locked = lockedByBeat.get(beat.key) ?? 0;
      if (locked === 0) continue;
      /*
       * The beat, less the floors of the shots in it that carry no speech.
       *
       * Counted from the draft rather than assumed. The planner reserves for
       * "shots still to come in this beat", which is the best a forward pass
       * can do; the draft is finished, so the rule can count the silent shots
       * exactly and grade against the constraint that actually matters -
       * `applyAllocation` reaching `share = 0`.
       */
      const silentInBeat = keyOf.filter((k, i) => k === beat.key && !speechScenes.has(i)).length;
      const budget = beatSpeechBudgetSec(beat.durationSec, silentInBeat, MIN_SHOT_SEC);
      if (locked <= budget) continue;

      // The first scene of the beat, so the finding points somewhere openable.
      const sceneIndex = keyOf.indexOf(beat.key);
      const scene = sceneIndex >= 0 ? draft.scenes[sceneIndex] : undefined;
      findings.push({
        ruleId: 'beat.speech-within-budget',
        severity: 'warn',
        sceneId: scene?.id ?? beat.key,
        message:
          `beat ${beat.key} locks ${locked.toFixed(2)}s of speech against a budget of ` +
          `${budget.toFixed(2)}s (a ${beat.durationSec.toFixed(2)}s beat, less the floors of its ` +
          `${silentInBeat} silent shot(s)) - over by ${(locked - budget).toFixed(2)}s, ` +
          'so every flexible shot in it clamps to its floor and the overrun is taken out of the rest of the piece',
        values: { beat: beat.key, lockedSec: locked, budgetSec: budget, beatSec: beat.durationSec },
      });
    }
    return findings;
  },
};

export const RULES: Rule[] = [
  hookFirst,
  speechWithinBeatBudget,
  hasCta,
  templateRepeat,
  statDensity,
  captionLength,
  statHeadline,
  voWordRate,
  promptQuality,
  costCeiling,

  voClip,
  minDuration,
  maxStatic,
  minOnScreen,
  readableAfterEntrance,
  simultaneousText,
  actBoundaryOnGrid,
  beatHitRate,
  offsetReport,
  transitionBudget,
  sameTemplateDissolve,
  hookTiming,
  musicTail,
];

export const rulesForPhase = (phase: Rule['phase']): Rule[] => RULES.filter(r => r.phase === phase);
