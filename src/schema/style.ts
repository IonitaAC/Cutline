/**
 * Style profile schema — implementation plan §6.
 *
 * This is the file an editor tunes. No pipeline code changes when taste changes.
 * Everything here is a knob; nothing here is behaviour.
 *
 * Additions to the §6 example, both required by code the plan itself specifies:
 *   pacing.voPadSec       used by the retime pseudocode in §8 but missing from
 *                         the §6 JSON. Head/tail padding so a cut does not clip
 *                         the first and last syllable.
 *   type.scale.stat etc.  unchanged, but `scaleKey` in a template's textSlots
 *                         now points into this map (see schema/template.ts).
 */
import { z } from 'zod';
import { TransitionType } from './storyboard.js';

/** A point on the pacing curve: [normalisedPosition 0..1, multiplier]. */
export const CurvePoint = z.tuple([z.number().min(0).max(1), z.number().positive()]);
export type CurvePoint = z.infer<typeof CurvePoint>;

export const Pacing = z.object({
  baseShotSec: z.number().positive(),
  weightMultipliers: z.object({
    short: z.number().positive(),
    medium: z.number().positive(),
    long: z.number().positive(),
  }),
  /** Sampled by normalised scene position. Slow-fast-slow reads as intent. */
  curve: z.array(CurvePoint).min(2),
  /** 0 = ignore music energy, 1 = fully driven by it. */
  energyInfluence: z.number().min(0).max(1),
  beatQuantizeToleranceMs: z.number().min(0),
  quantizeTo: z.enum(['beat', 'half-bar', 'bar', 'none']),
  /**
   * How far a **beat** boundary may travel to reach a music section boundary.
   *
   * Deliberately far larger than `beatQuantizeToleranceMs`, which governs
   * individual cuts. Workbook item 12 step 8: "beat boundaries outrank cut
   * points. When you snap to music, act transitions get first claim on section
   * boundaries. Individual cuts inside a beat quantize to whatever's left. If
   * your allocator hands the reveal a boundary that isn't the drop, move the
   * beat."
   *
   * Moving a beat costs a second of an elastic beat's length; moving a cut
   * inside a `vo_driven` scene clips speech. Same operation, different price,
   * so different budgets.
   */
  beatSectionSnapToleranceSec: z.number().min(0).default(2.0),
  /** Head + tail padding added around a measured VO clip. Plan §8 step 1. */
  voPadSec: z.number().min(0).default(0.35),
  /**
   * Per-template duration range overrides, keyed by TemplateId.
   *
   * A template manifest's `durationRange` states what the *layout* can survive:
   * below some length a two-line caption cannot be read at all. How long a shot
   * should actually be is taste, and taste lives here — a trailer and a
   * corporate explainer want the same `broll-caption` at very different lengths.
   * Without this, `broll-caption`'s 2.5s manifest minimum makes trailer pacing
   * arithmetically impossible no matter what `baseShotSec` says.
   *
   * An override may only narrow or extend a range the manifest already allows
   * in kind; the retime pass logs whenever it applies one.
   */
  durationRangeOverrides: z.record(
    z.string(),
    z.object({
      min: z.number().positive().optional(),
      max: z.number().positive().optional(),
    }),
  ).default({}),
});
export type Pacing = z.infer<typeof Pacing>;

/**
 * One row of the transition lookup table. First match wins, so order matters:
 * put specific rows above wildcards and always end with a `* -> *` cut.
 * `from`/`to` are a TemplateId or '*'.
 */
export const TransitionRule = z.object({
  from: z.string(),
  to: z.string(),
  /** Only applies on a music section boundary. Ignored when there is no bed. */
  whenBoundary: z.boolean().optional(),
  /** Only applies at this music energy band. Ignored when there is no bed. */
  whenEnergy: z.enum(['low', 'medium', 'high']).optional(),
  use: TransitionType,
  durationSec: z.number().min(0).max(1.2).optional(),
});
export type TransitionRule = z.infer<typeof TransitionRule>;

export const Transitions = z.object({
  /** Decorative (non-cut) transitions allowed per 30s. Transition spam is the tell. */
  budgetPer30s: z.number().int().min(0),
  defaultDurationSec: z.number().min(0).max(1.2),
  table: z.array(TransitionRule).min(1),
});
export type Transitions = z.infer<typeof Transitions>;

export const TypeScaleKey = z.enum(['title', 'subtitle', 'caption', 'kicker', 'stat']);
export type TypeScaleKey = z.infer<typeof TypeScaleKey>;

export const Typography = z.object({
  family: z.string(),
  /** Base size in px at 1920x1080. autoFit only ever shrinks from here. */
  scale: z.object({
    title: z.number().positive(),
    subtitle: z.number().positive(),
    caption: z.number().positive(),
    kicker: z.number().positive(),
    stat: z.number().positive(),
  }),
  weights: z.object({
    title: z.number().int(),
    subtitle: z.number().int(),
    caption: z.number().int(),
    stat: z.number().int(),
  }),
  tracking: z.record(z.string(), z.string()).default({}),
  color: z.string(),
  scrim: z.string(),
  autoFit: z.object({
    minScale: z.number().min(0.1).max(1),
    maxLines: z.number().int().positive(),
  }),
  /** Title-safe margins as a percentage of frame width/height. */
  safeBoxPct: z.object({ x: z.number(), y: z.number() }),
  /** Legibility floor: floor + perWord * wordCount. Enforced by lint in Phase 3. */
  minOnScreenSec: z.object({ floor: z.number(), perWord: z.number() }),
});
export type Typography = z.infer<typeof Typography>;

export const Grade = z.object({
  /**
   * 'ffmpeg' or 'shader', never both (plan §6). Phase 0 decides which.
   * Until then the composer only ever emits `previewApprox`, and only in
   * preview builds.
   */
  location: z.enum(['ffmpeg', 'shader']),
  lut: z.string().nullable().default(null),
  strength: z.number().min(0).max(1),
  /**
   * Exists only so the browser preview is not wildly misleading. NOT applied in
   * the final render when location is 'ffmpeg'.
   */
  previewApprox: z.string(),
});
export type Grade = z.infer<typeof Grade>;

export const Audio = z.object({
  targetLufs: z.number(),
  musicGainDb: z.number(),
  duck: z.object({
    amountDb: z.number(),
    attackMs: z.number().min(0),
    releaseMs: z.number().min(0),
  }),
  voGainDb: z.number(),
  sfxOnlyAtBoundaries: z.boolean(),
  /**
   * Which set in `assets/sfx/curated/sfx.manifest.json` this profile draws from.
   * **`null` means no SFX at all**, and that is how "trailer profiles only" is
   * expressed — as data, not as a branch on profile name.
   *
   * §12 asks for SFX at section boundaries, but not every profile wants them: a
   * cinematic boom over a licensing explainer reads as amateur. `corporate-clean`
   * and `product-explainer` therefore carry `null`, and adding a fifth profile
   * needs no code change to keep it quiet.
   *
   * Defaulted so a profile written before this field existed still parses, and
   * defaults to silence rather than to sound — a profile that never asked for
   * SFX should not acquire them by upgrade.
   */
  sfxSet: z.string().nullable().default(null),
  /**
   * Bus gain for SFX, on top of each entry's own `gainTrimDb`.
   *
   * Sits well under `musicGainDb` by default: a boundary sound is punctuation,
   * and §12's rule that music ducks for VO says nothing about SFX, which are
   * short enough not to need it.
   */
  sfxGainDb: z.number().default(-14),
  musicEndsWith: z.enum(['resolve', 'fade', 'hard-stop']),
});
export type Audio = z.infer<typeof Audio>;

/** Thresholds only. The rules themselves live in src/lint/rules.ts (Phase 3). */
export const LintThresholds = z.object({
  /**
   * Hard cap on any on-screen text slot, tighter than the template allows.
   *
   * A template's `maxChars` is what the *layout* survives; the Zod schema
   * enforces the same number, so on its own `copy.caption-length` can never
   * fire. How much copy belongs on screen is taste: 90 characters is fine for
   * an explainer and unreadable on a 1.4s trailer cut. Null means defer to the
   * template.
   */
  maxTextChars: z.number().int().positive().nullable().default(null),
  /**
   * Cap on generative clips per run. Null means no cap.
   *
   * Plan §10's `gen.cost-ceiling`: the cheapest place to stop a runaway bill is
   * before a single job is submitted. A 40-scene storyboard at Kling prices is
   * a very different decision from a 12-scene one.
   */
  maxGenerativeClips: z.number().int().positive().nullable().default(null),
  minShotSec: z.number().positive(),
  maxStaticShotSec: z.number().positive(),
  maxSimultaneousTextElements: z.number().int().positive(),
  hookMustLandBySec: z.number().positive(),
  maxConsecutiveSameTemplate: z.number().int().positive(),

  /**
   * Replaces `minOnBeatRatio`, which is gone from this schema and from all four
   * profiles.
   *
   * The workbook is explicit about why a ratio was the wrong shape:
   *
   *   "Replace it with tiers on the cut, not a percentage of the timeline. Act
   *    boundaries (hook→tension, reveal, re-hook, CTA in): must land on grid.
   *    Hard error, no ratio, 100% or fail. Cuts inside high-energy beats (proof,
   *    escalation): should land on grid. Warn per cut, and warn if the beat's own
   *    hit rate drops below ~0.7. Cuts inside breath, reveal, held CTA: excluded
   *    from the denominator entirely."
   *
   * Which cut falls in which tier is a property of the *beat*, so it is encoded
   * in `src/beats/library.ts` as `countsTowardOnBeat`. What is taste, and
   * therefore lives here: how hard an act boundary miss is, how good a
   * high-energy beat has to be, and how wide the window is.
   *
   * `toleranceFrames` is asymmetric on purpose — "early reads tight and late
   * reads sloppy" — so the default is −3 to +1 frames at 30fps, roughly −100ms
   * to +33ms.
   */
  onBeat: z.object({
    actBoundary: z.enum(['error', 'warn', 'info']).default('error'),
    highEnergyMinHitRate: z.number().min(0).max(1).default(0.7),
    toleranceFrames: z.object({
      early: z.number().int().max(0).default(-3),
      late: z.number().int().min(0).default(1),
    }).prefault({}),
  }).prefault({}),

  /**
   * Thresholds for the `'edl'` phase rules.
   *
   * Every number here is a workbook figure that a profile is allowed to argue
   * with. The rules in `src/lint/rules.edl.ts` state *what* is wrong and read
   * every quantity from this block; none of them carries a literal.
   *
   * The shot-density bands themselves (`atmospheric` 0.8–1.5 and so on) are
   * **not** here: they are definitional — they are what the words mean — and
   * live as `DENSITY_BANDS` in `src/schema/edl.ts`. What is tunable is how far
   * outside a band a shot may sit before it is worth reporting.
   */
  edl: z.object({
    /** Item 8: "Force at least 15% variance between neighbors." */
    minNeighbourVariancePct: z.number().min(0).max(1).default(0.15),
    /** Item 8: "Never two adjacent shots within 10% of the same duration." */
    neighbourVarianceFloorPct: z.number().min(0).max(1).default(0.10),
    /** Item 9: "30s = 15 to 30 shots ... roughly doubles for 60s." */
    shotsPer30s: z.object({
      min: z.number().int().positive().default(15),
      max: z.number().int().positive().default(30),
    }).prefault({}),
    /** How far outside its density band a shot may sit before a warning. */
    densityTolerancePct: z.number().min(0).default(0.15),
    /** Item: "Hook ends by 4s absolute, always. Not 10% of runtime." */
    hookEndsBySec: z.number().positive().default(4.0),
    /** Item: "CTA occupies 8 to 12% of runtime, minimum 2.5s absolute." */
    ctaShare: z.object({
      min: z.number().min(0).max(1).default(0.08),
      max: z.number().min(0).max(1).default(0.12),
      absoluteMinSec: z.number().positive().default(2.5),
    }).prefault({}),
    /** Item: "No single beat exceeds 20% of runtime (Tier A exempt)." */
    maxBeatSharePct: z.number().min(0).max(1).default(0.20),
    /** Item: "A breath beat every ~35s of runtime, minimum." */
    breathEverySec: z.number().positive().default(35),
    /** Item: "Never more than 20s between re-hooks or escalations." */
    maxRehookGapSec: z.number().positive().default(20),
    /** Item: "Product is identifiable on screen before 25% of runtime." */
    productIdentifiedByPct: z.number().min(0).max(1).default(0.25),
    /** Item: "Product on screen for at least 40% of total runtime." */
    productOnScreenMinPct: z.number().min(0).max(1).default(0.40),
    /**
     * Item 15: "max 42 chars per line, max 2 lines, min duration 5/6 second,
     * max 7 seconds." 5/6 s is 0.833.
     */
    text: z.object({
      maxCharsPerLine: z.number().int().positive().default(42),
      maxLines: z.number().int().positive().default(2),
      minHoldSec: z.number().positive().default(0.833),
      maxHoldSec: z.number().positive().default(7.0),
    }).prefault({}),
    /**
     * A1's item 1: "within one render, transitions of the same type must not
     * vary by more than 25%."
     */
    transitionDurationVariancePct: z.number().min(0).max(1).default(0.25),
    /**
     * Item 6's burst exemption: "3 to 5 shots, max one burst per 30s".
     */
    burst: z.object({
      minShots: z.number().int().positive().default(3),
      maxShots: z.number().int().positive().default(5),
      maxPer30s: z.number().int().min(0).default(1),
    }).prefault({}),
    /**
     * Item 17's energy curve, as a tolerance on how far a shot may sit from
     * what `pacing.curve` asks for at its position. Gate 1 recorded that this
     * is weaker than the workbook's absolute-second curve; it is expressed
     * against the profile's own curve so a slow explainer and a trailer are not
     * held to a trailer's numbers.
     */
    curveFitTolerancePct: z.number().min(0).default(0.60),
  }).prefault({}),
});
export type LintThresholds = z.infer<typeof LintThresholds>;

export const StyleProfile = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  /**
   * Frame-level colour, exposed to templates as CSS custom properties.
   * `background` shows through during a fade; `accent` is the one brand colour
   * templates are allowed to use; `scrimRadial` is the centre-weighted
   * counterpart to `type.scrim`, which §6 keeps under `type`.
   */
  canvas: z.object({
    background: z.string(),
    accent: z.string(),
    scrimRadial: z.string(),
  }),
  /**
   * What goes behind a shot whose template asks for no footage of its own.
   *
   * `stat-punch` and `title-card` declare footage as `optional` in their
   * manifests and were given none, so 124 of 311 scenes across the eval set
   * rendered as type on a flat plate — 43% of every piece, in runs of up to
   * three. The workbook's item 4 complaint ("big number showcase … there
   * shouldn't be a rigid template that every video looks identical") is half
   * about timing, which Stage 1 fixed, and half about this.
   *
   *   `reuse`    — carry the nearest neighbour's footage across. The request is
   *                emitted byte-identical, so the content-addressed cache and
   *                the runner's claim collapse make it free: no new generation,
   *                no new cache key, no extra ffmpeg for the scrim solve. A stat
   *                over a continuation of the shot beside it reads as one piece.
   *   `generate` — a purpose-made clip per shot. Better looking, and measured at
   *                +77% requests / +47% spend across the eval set.
   *   `none`     — the old behaviour, for a profile that genuinely wants a flat
   *                brand plate.
   *
   * A knob rather than a branch, for the reason at the top of this file: which
   * of these a profile wants is taste, and taste lives in the JSON. `sfxSet`
   * above is the same shape of decision.
   */
  backgroundPolicy: z.enum(['reuse', 'generate', 'none']).default('reuse'),
  /**
   * What this profile is for, in words a brief might use.
   *
   * Read only by the new-job form, to pre-select the dropdown from the prompt.
   * It never reaches the planner: the profile is loaded *before* planning and
   * `buildConstraints` derives the scene count, the word budgets and the stat
   * density from it, so a planner choosing its own profile would be answering a
   * question whose constraints came from a different answer.
   *
   * It lives here rather than in a keyword table in TypeScript for the reason at
   * the top of this file — which profile suits "launch trailer, fast" is taste,
   * and taste is a knob. It also means a fifth profile becomes selectable by
   * adding a fifth JSON file, with no code change at all.
   *
   * `blurb` is shown next to the suggestion. A pick the user cannot understand
   * is a pick they cannot correct, and the whole contract here is that it is a
   * suggestion they override.
   *
   * Empty keywords is a legal state and means "never suggest this one".
   */
  selector: z.object({
    blurb: z.string().default(''),
    keywords: z.object({
      en: z.array(z.string()).default([]),
      ro: z.array(z.string()).default([]),
    }).default({ en: [], ro: [] }),
  }).default({ blurb: '', keywords: { en: [], ro: [] } }),
  pacing: Pacing,
  transitions: Transitions,
  type: Typography,
  grade: Grade,
  audio: Audio,
  lint: LintThresholds,
});
export type StyleProfile = z.infer<typeof StyleProfile>;
