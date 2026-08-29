/**
 * Derivation of what is legal for one plan request.
 *
 * One derivation, two consumers: `prompts/system.ts` renders it into the text a
 * model reads, and `mock-planner.ts` reads it as data. That is the whole point —
 * if the numbers stated to a real provider and the numbers the mock was built
 * against came from two places, they would drift, and the first real integration
 * would produce drafts that fail rules the mock never saw.
 *
 * Every number here already exists somewhere else in the repo. Nothing is
 * invented: the caps come from the template manifests and the style profile, and
 * each one names the lint rule it mirrors.
 */
import { TEMPLATES } from '../compose/registry.js';
import type { StyleProfile } from '../schema/style.js';
import type { MusicBed } from '../schema/music.js';
import { allocate, suggestedDurationFor } from '../beats/allocator.js';

import { claimsRequired } from '../beats/library.js';
import type { TemplateId } from '../schema/storyboard.js';
import { TemplateId as TemplateIdEnum } from '../schema/storyboard.js';
import type {
  PlanConstraints,
  PlanRequest,
  SlotConstraint,
  TemplateConstraint,
} from './types.js';

/**
 * Same rate `copy.vo-word-rate` uses. Duplicated as a named constant rather than
 * imported, because the linter's copy is a threshold and this one is a planning
 * assumption; they happen to agree today and are allowed to stop agreeing.
 */
export const PLANNING_WORDS_PER_SEC = 2.4;

/**
 * Share of a **beat's** runtime that locked speech may take.
 *
 * Moved here from `mock-planner.ts` on 28 Aug 2026, where it was applied to the
 * whole piece. That was the bug: `planShots` spends the budget greedily in beat
 * order, so the first beat that can hold speech held all of it. Measured across
 * the eval set on 25 Aug — every piece put *all* its locked speech in one beat,
 * `tension#1`, and 6 of 86 beats demanded more runtime than the allocator had
 * given them.
 *
 * A per-beat ceiling implies the old piece-level one: the beat durations sum to
 * the total, so 27% of each is 27% of the whole. What it adds is that no single
 * beat can be handed speech the allocator never budgeted for.
 *
 * Under half on purpose. Retime cannot compress locked speech, so anything this
 * lets through is time the pacing curve, the beat grid and the target duration
 * all have to work around.
 */
export const MAX_LOCKED_VO_SHARE = 0.27;

/*
 * Why this is a module constant and NOT a field on `PlanConstraints`.
 *
 * `SESSION-LOG-2026-08-25.md` §3 asked for it to be "published on
 * PlanConstraints" so a future planner is told the ceiling. It was, briefly, and
 * every draft in the repo moved.
 *
 * `mock-planner.ts:104` seeds itself with
 * `sha256(canonicalJson({ request, constraints }))` — the *whole* constraints
 * object. So adding any field to `PlanConstraints`, even one nothing reads,
 * changes every seed and reshuffles every draw. That is the same trap the
 * 27 August log recorded for `TemplateConstraint.optional`, which perturbed the
 * seed and silently invalidated the fixture libraries.
 *
 * Importing the constant from here costs a future planner one import and buys
 * the same guarantee, at no re-approval. If it ever does belong on
 * `PlanConstraints`, exclude it from the seed first.
 */

/** Head and tail padding retime adds around speech. Mirrors `pacing.voPadSec`. */
export const VO_PAD_ESTIMATE_SEC = 0.4;

/** The shortest a shot is priced at when reserving room for one. */
export const MIN_SHOT_SEC = 1.08;

/**
 * What a beat may lock in speech, given how many shots still have to fit in it.
 *
 * **Not `beatDurationSec * MAX_LOCKED_VO_SHARE`.** That was the first attempt
 * and it was wrong arithmetic: 27% is calibrated for a *piece* — 90s of runtime
 * buys ~24s of speech — and a beat is a fraction of that. Applied to a 15s beat
 * it allows 4s, while one `talking-head` locks 5-6s, so no beat could ever
 * afford speech at all. Measured on the eval set: two pieces came out with
 * `voSegments: 0`, pass fell 44 -> 34 and clean fell 8/10 -> 6/10. A promo with
 * no voice-over is a worse outcome than the overflow it was fixing.
 *
 * The real constraint is the one `applyAllocation` trips over: it computes
 * `share = max(0, budget - lockedSec) / flexible.length`, and the damage is done
 * when that hits 0. So the ceiling is simply "leave the other shots in this beat
 * enough to clear their floors" — derived from the beat the allocator actually
 * built, rather than from a share invented for a different unit.
 */
export const beatSpeechBudgetSec = (
  beatDurationSec: number,
  otherShotsInBeat: number,
  minShotSec: number,
): number => Math.max(0, beatDurationSec - Math.max(0, otherShotsInBeat) * minShotSec);

/**
 * What `words` of speech will lock, padding included.
 *
 * One definition, used by the planner to decide what it can afford and by
 * `beat.speech-within-budget` to check what it actually spent. Two copies of
 * this arithmetic would drift, and the rule would then be grading the planner
 * against a different ruler from the one the planner used.
 */
export const lockedSpeechSec = (words: number): number =>
  words <= 0 ? 0 : words / PLANNING_WORDS_PER_SEC + VO_PAD_ESTIMATE_SEC;

/** From `gen.prompt-quality`: under twelve words returns stock-looking output. */
export const MIN_FOOTAGE_PROMPT_WORDS = 12;

/*
 * `MIN_AVERAGE_SHOT_SEC` and `RETIME_HEADROOM` are **gone**.
 *
 * Both existed to derive a scene count from an average shot length, because
 * nothing else could say how many scenes a piece should have. The beat allocator
 * now owns that: shot counts come from the workbook's density table, per beat,
 * and the allocator distributes them across a budget it controls end to end.
 *
 * Leaving them in place would have left two systems arguing about scene count
 * with no mechanism keeping them agreed — the exact failure the header of this
 * file warns about. The measurement that justified `RETIME_HEADROOM` (8% on-beat
 * on a 30s brief, 67% with the headroom) is preserved in HANDOFF §7.3; what
 * replaced it is that a beat's shots are sized from its own band, so no shot is
 * planned onto its own ceiling in the first place.
 */

/**
 * A claim is a distinct thing the script asserts, and it is what a proof block
 * is *about*.
 *
 * Allocator step 6 refuses to pad: "Beat count should be driven by how many
 * distinct claims the script actually contains, not by the duration slider. If
 * the prompt yields two selling points and the user asked for 120 seconds, the
 * honest output is 'your script supports 45 seconds'."
 *
 * That refusal needs a number, and the repo had none — `SceneIntent: 'claim'` is
 * a label on a scene that does not exist yet, so reading it here would be
 * circular. This is the definition, deliberately conservative: it is better to
 * under-count and refuse a duration the script would have carried than to
 * over-count and stretch two ideas across two minutes, because the first failure
 * is visible and arguable and the second is invisible and just feels bad.
 *
 * Splitting on sentence terminators, then on the connectives that separate
 * independent assertions in both supported languages. A fragment must clear
 * `MIN_CLAIM_WORDS` to count — "Fast. Secure. Yours." is a slogan with a rhythm,
 * not three proof blocks.
 */
export const MIN_CLAIM_WORDS = 4;

/** Connectives that join two independent assertions rather than qualifying one. */
const CLAIM_SPLITTERS =
  /(?:[.!?;:•\n]+|,\s+(?:and|but|plus|while|whereas|iar|dar|iar\s+apoi|precum)\s+|\s+(?:and also|as well as|in addition|moreover|furthermore|totodată|de asemenea)\s+)/gi;

export function extractClaims(prompt: string): string[] {
  return prompt
    .split(CLAIM_SPLITTERS)
    .map(s => s.trim())
    .filter(s => wordsIn(s) >= MIN_CLAIM_WORDS);
}

const wordsIn = (s: string): number => s.split(/\s+/).filter(Boolean).length;

/**
 * The duration this script actually supports.
 *
 * "Derive the suggested duration from the parsed script and let the user
 * override, rather than making duration a free input. Claim count, VO word count
 * at ~2.5 words/sec, and available shot variety give you a defensible number."
 *
 * Returns the **largest** supported tier duration, so a caller can offer it
 * verbatim. Null when the script cannot carry even the 30s floor — at which
 * point the answer is "add material", not a shorter video.
 */
export function suggestDuration(prompt: string): number | null {
  // Delegates, so the number offered here and the number `ContentTooThin` prints
  // come from one table. Two implementations would drift and the symptom would
  // be a refusal recommending a duration that also refuses.
  return suggestedDurationFor(extractClaims(prompt).length);
}

/** No single scene should swallow this much of the target on voice-over alone. */
const MAX_VO_SHARE_OF_TARGET = 0.3;

/** Hard ceiling on voice-over words in one scene, whatever the arithmetic says. */
const MAX_VO_WORDS = 24;

/**
 * Text slots as the *schema* defines them, per template.
 *
 * Not read from `manifest.textSlots`: the manifests carry entries the draft
 * schema has no field for — `talking-head` declares a `caption` slot, which the
 * composer fills from the generated VO, not from anything the planner writes.
 * Advertising it would invite drafts that fail Zod. The manifest is still the
 * authority on the character caps.
 */
const SCHEMA_TEXT_SLOTS: Record<TemplateId, Record<string, { required: boolean }>> = {
  'title-card': { kicker: { required: false }, title: { required: true }, subtitle: { required: false } },
  'talking-head': { lowerThirdName: { required: false }, lowerThirdRole: { required: false } },
  'broll-caption': { caption: { required: false } },
  'split-focus': { caption: { required: false } },
  'stat-punch': { headline: { required: true }, support: { required: false } },
  'outro-cta': { tagline: { required: false }, cta: { required: true } },
};

/** Mean of the pacing curve's multipliers, sampled at its own control points. */
function meanCurve(style: StyleProfile): number {
  const values = style.pacing.curve.map(([, multiplier]) => multiplier);
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/** Effective duration range after `pacing.durationRangeOverrides`. */
export function effectiveRange(template: TemplateId, style: StyleProfile): { min: number; max: number } {
  const manifest = TEMPLATES[template].manifest.durationRange;
  const override = style.pacing.durationRangeOverrides[template];
  return {
    min: override?.min ?? manifest.min,
    max: override?.max ?? manifest.max,
  };
}

function voWordBudget(template: TemplateId, style: StyleProfile, targetDurationSec: number): number {
  const manifest = TEMPLATES[template].manifest;

  // Only a vo_driven template lets the voice decide the cut. Hanging a voice
  // track on an asset_driven shot means the shot length is decided by the
  // footage while the speech runs its own length, which is exactly the case
  // `audio.vo-clip` exists to catch.
  if (manifest.durationPolicy !== 'vo_driven') return 0;

  const range = effectiveRange(template, style);
  const speakable = Math.max(0, range.max - style.pacing.voPadSec);
  const byTemplate = Math.floor(speakable * PLANNING_WORDS_PER_SEC);
  const byTarget = Math.floor(targetDurationSec * MAX_VO_SHARE_OF_TARGET * PLANNING_WORDS_PER_SEC);

  return Math.max(0, Math.min(byTemplate, byTarget, MAX_VO_WORDS));
}

/**
 * How many words of on-screen text this template can carry at this profile.
 *
 * The arithmetic is `text.min-on-screen` read backwards: that rule fails a shot
 * when `durationSec < floor + perWord × words`, and a shot can never be longer
 * than its template's ceiling, so the largest legible word count is fixed by the
 * profile before any copy exists. `rapid-trailer` allows a stat-punch 1.4s and
 * charges 0.45s plus 0.16s a word, which is five words for the headline and the
 * support line combined. `corporate-clean` allows two.
 *
 * Discovered the hard way: the first planner wrote "100%" over "trasabil, de la
 * cap la cap", seven words on a 1.4s shot, and the post-retime linter blocked
 * the render — after eleven clips had been generated.
 *
 * ## And discovered the hard way a second time
 *
 * Workbook item 16 briefly added a term to `text.min-on-screen` — the shot being
 * charged for its own entrance animation — and this function, which is that rule
 * read backwards, did not get it. The two drifted by exactly `textSettleSec` and
 * four of ten eval cases failed `text.min-on-screen`: the same failure as the
 * paragraph above, reintroduced by changing a rule and not its inverse.
 *
 * The settle term was later dropped from the floor entirely (see
 * `legibilityFloorSec` — it broke the duration contract), so this is back in
 * step. The lesson outlived the change: **these two are one equation with two
 * readers.** Change the rule, change this.
 */
function textWordBudget(template: TemplateId, style: StyleProfile): number {
  const { floor, perWord } = style.type.minOnScreenSec;
  if (perWord <= 0) return Number.MAX_SAFE_INTEGER;
  const range = effectiveRange(template, style);
  return Math.max(1, Math.floor((range.max - floor) / perWord));
}

function slotConstraints(template: TemplateId, style: StyleProfile): Record<string, SlotConstraint> {
  const manifest = TEMPLATES[template].manifest;
  const profileCap = style.lint.maxTextChars;
  const out: Record<string, SlotConstraint> = {};

  for (const [name, { required }] of Object.entries(SCHEMA_TEXT_SLOTS[template])) {
    const spec = manifest.textSlots[name];
    if (!spec) continue;
    out[name] = {
      // `copy.caption-length` takes the tighter of the two, so state the tighter.
      maxChars: profileCap === null ? spec.maxChars : Math.min(spec.maxChars, profileCap),
      maxLines: spec.maxLines,
      required,
    };
  }
  return out;
}

/**
 * The ceiling the repeated flexible shots of a piece run into.
 *
 * `asset_driven` templates are the ones a piece uses over and over — a trailer
 * is mostly b-roll — and their ceiling is what the retime pass pushes against
 * when it tries to move a cut. `vo_driven` ceilings are deliberately generous
 * (30s on `talking-head`) and never bind, and a `fixed_range` template appears
 * once or twice; neither describes what the running order is made of.
 */
function repeatedShotCeiling(style: StyleProfile): number {
  const ceilings = TemplateIdEnum.options
    .filter(id => TEMPLATES[id].manifest.durationPolicy === 'asset_driven')
    .map(id => effectiveRange(id, style).max);
  return ceilings.length > 0 ? Math.min(...ceilings) : Number.POSITIVE_INFINITY;
}

/**
 * @param music The bed, when the caller has already loaded it. Passing it is
 *   what lets the *plan* agree with the *render* about total runtime: without
 *   it, `resolveTotalDuration` cannot find a musical resolution and the plan is
 *   built against the round number the retime pass will then move off (A8).
 *   Optional because `fewshot/index.ts` audits examples with no bed in hand.
 */
export interface BuildConstraintsOptions {
  /** The bed, when the caller has it. See the note on `music` above. */
  music?: MusicBed | null;
  /**
   * Override the claim count instead of extracting it from the prompt.
   *
   * For callers auditing an *existing* storyboard rather than planning from a
   * brief — `fewshot/index.ts` does exactly this, passing `prompt: ''` because
   * there is no brief, only a finished example. Without the override the claim
   * gate refuses every few-shot example at load, which takes the whole planner
   * down: an empty prompt yields zero claims, and zero claims support nothing.
   *
   * It is an override and not a bypass, so the allocator still runs and the
   * example still has to be allocatable.
   */
  claimCount?: number;
}

export function buildConstraints(
  request: PlanRequest,
  style: StyleProfile,
  options: BuildConstraintsOptions = {},
): PlanConstraints {
  const music = options.music ?? null;
  /*
   * The allocator decides the shape of the piece, and the scene count falls out
   * of it. This is Gate 1 amendment A1: running here rather than in retime is
   * what makes `ContentTooThin` fire before a single credit is spent, and it is
   * why `suggestDuration` can be offered as part of the refusal.
   */
  const claims = extractClaims(request.prompt);
  const allocation = allocate({
    targetSec: request.targetDurationSec,
    claimCount: options.claimCount ?? claims.length,
    music,
    minShotSec: style.lint.minShotSec,
    sectionSnapToleranceSec: style.pacing.beatSectionSnapToleranceSec,
  });

  const target = allocation.totalShots;
  const averageShotSec = allocation.totalSec / Math.max(1, target);

  const templates: TemplateConstraint[] = TemplateIdEnum.options.map(id => {
    const manifest = TEMPLATES[id].manifest;
    return {
      id,
      durationPolicy: manifest.durationPolicy,
      durationRangeSec: effectiveRange(id, style),
      slots: slotConstraints(id, style),
      requires: manifest.requires,
      optional: manifest.optional,
      maxVoWords: voWordBudget(id, style, request.targetDurationSec),
      maxTextWords: textWordBudget(id, style),
    };
  });

  return {
    targetDurationSec: request.targetDurationSec,
    language: request.language,
    aspect: request.aspect,
    styleProfile: request.styleProfile,
    musicBedId: request.musicBedId,

    /*
     * The band is the allocator's own count, not a guess around it. It is exact
     * because the allocator already distributed shots across beats against the
     * density table; ±1 exists only so a planner that merges or splits one shot
     * is not rejected for it.
     */
    sceneCount: {
      min: Math.max(3, target - 1),
      target,
      max: Math.min(140, target + 1),
    },
    averageShotSec: Math.round(averageShotSec * 100) / 100,
    allocation,
    claims,

    maxConsecutiveSameTemplate: style.lint.maxConsecutiveSameTemplate,
    maxTextSlotsPerScene: style.lint.maxSimultaneousTextElements,
    // `structure.stat-density` only fires where the profile actually cuts fast.
    minStatPunches: style.pacing.baseShotSec > 2.5 ? 0 : Math.floor(request.targetDurationSec / 20),
    maxGenerativeClips: style.lint.maxGenerativeClips,
    backgroundPolicy: style.backgroundPolicy,
    minFootagePromptWords: MIN_FOOTAGE_PROMPT_WORDS,
    minOnScreenSec: { ...style.type.minOnScreenSec },

    templates,
  };
}
