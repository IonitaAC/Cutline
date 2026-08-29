/**
 * Storyboard schema — implementation plan §4.
 *
 * Two schemas, deliberately:
 *   StoryboardDraft    what the LLM is allowed to produce. No absolute times,
 *                      no asset IDs, no transitions. The model cannot express
 *                      a timing decision.
 *   StoryboardResolved what the composer consumes. Fully timed, fully resolved.
 *
 * Deviation from the plan text, on purpose:
 *   §4 writes `meta: StoryboardDraft.innerType().shape.meta`. `.innerType()` is a
 *   Zod 3 `ZodEffects` method and does not survive `.superRefine()` on Zod 4.
 *   `StoryboardMeta` is hoisted to a standalone schema and shared instead.
 */
import { z } from 'zod';
import {
  AudioEvent,
  BeatIdSchema,
  BeatSpan,
  InformationDensity,
  ScrimIntent,
  ScrimSolved,
} from './edl.js';

/* ─────────────── enums ─────────────── */

export const TemplateId = z.enum([
  'title-card',
  'talking-head',
  'broll-caption',
  'split-focus',
  'stat-punch',
  'outro-cta',
]);
export type TemplateId = z.infer<typeof TemplateId>;

/** Narrative role. Drives lint rules, not layout. */
export const SceneIntent = z.enum([
  'hook', 'context', 'claim', 'proof', 'emphasis', 'transition', 'cta',
]);
export type SceneIntent = z.infer<typeof SceneIntent>;

/** The ONLY duration signal the model may emit. */
export const DurationWeight = z.enum(['short', 'medium', 'long']);
export type DurationWeight = z.infer<typeof DurationWeight>;

/** Maps to transition strength and grade intensity, never to seconds. */
export const Emphasis = z.enum(['low', 'medium', 'high']);
export type Emphasis = z.infer<typeof Emphasis>;

export const AspectRatio = z.enum(['16:9', '9:16', '1:1']);
export type AspectRatio = z.infer<typeof AspectRatio>;

/**
 * `ro` stays. Workbook item 10 makes English the *default* and the only value
 * the eval set uses; it does not delete the Romanian path. Humans.ai is a
 * Romanian company, the `ro` copy banks in `src/plan/copy.ts` work, and Piper's
 * `ro_RO-mihai` handled every diacritic across 12 clips. What was measured is
 * that a Romanian *footage prompt* produces illegible output from an
 * English-first video model — a constraint on which language a model is
 * prompted in, not on which language the tool can speak.
 */
export const Language = z.enum(['ro', 'en']);
export type Language = z.infer<typeof Language>;

export const AssetKind = z.enum(['avatar', 'voice', 'footage']);
export type AssetKind = z.infer<typeof AssetKind>;

export const TransitionType = z.enum([
  'cut', 'fade', 'push-left', 'blur-cross', 'zoom-through', 'flash-white',
]);
export type TransitionType = z.infer<typeof TransitionType>;

/** Tells the retime algorithm which scenes are negotiable. */
export const DurationPolicy = z.enum(['fixed_range', 'vo_driven', 'asset_driven']);
export type DurationPolicy = z.infer<typeof DurationPolicy>;

/** v1 ships 16:9. The other two are keyed from day one (plan §5). */
export const FRAME_SIZE: Record<AspectRatio, { width: number; height: number }> = {
  '16:9': { width: 1920, height: 1080 },
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
};

/* ─────────────── generation requests ─────────────── */

const GenerateBase = {
  /** Filled by the pipeline after generation. Model must emit null. */
  assetId: z.string().nullable().default(null),
  jobId: z.string().nullable().default(null),
};

/**
 * `.prefault({})`, not `.default({})`.
 *
 * The plan's §4 listing was written against Zod 3, where `.default()` took the
 * *input* type — so `{}` was legal and the inner field defaults filled it in.
 * Zod 4 changed `.default()` to take the fully-resolved *output* type, which
 * would force every option to be restated here and leave two copies of each
 * default to drift apart. `.prefault()` keeps the Zod 3 behaviour: substitute
 * the value, then parse it, so the inner defaults still apply.
 */

export const AvatarRequest = z.object({
  kind: z.literal('avatar'),
  script: z.string().min(1).max(600),
  options: z.object({
    voiceId: z.string().default('default'),
    language: Language.default('en'),
    tone: z.enum(['neutral', 'professional', 'energetic', 'warm']).default('professional'),
  }).prefault({}),
  ...GenerateBase,
});

export const VoiceRequest = z.object({
  kind: z.literal('voice'),
  text: z.string().min(1).max(600),
  options: z.object({
    voiceId: z.string().default('default'),
    language: Language.default('en'),
    speed: z.number().min(0.8).max(1.2).default(1.0),
  }).prefault({}),
  ...GenerateBase,
});

export const FootageRequest = z.object({
  kind: z.literal('footage'),
  prompt: z.string().min(1).max(1200),
  options: z.object({
    /** What the model asks for. What comes back is authoritative. */
    requestedDurationSec: z.number().min(2).max(10).default(5),
    motion: z.enum(['static', 'slow', 'dynamic']).default('slow'),
    aspect: AspectRatio.default('16:9'),
  }).prefault({}),
  ...GenerateBase,
});

export type AvatarRequest = z.infer<typeof AvatarRequest>;
export type VoiceRequest = z.infer<typeof VoiceRequest>;
export type FootageRequest = z.infer<typeof FootageRequest>;

export const GenerationRequest = z.discriminatedUnion('kind', [
  AvatarRequest, VoiceRequest, FootageRequest,
]);
export type GenerationRequest = z.infer<typeof GenerationRequest>;

/* ─────────────── slots, one shape per template ─────────────── */

export const TitleCardSlots = z.object({
  kicker: z.string().max(40).optional(),
  title: z.string().min(1).max(60),
  subtitle: z.string().max(90).optional(),
});
export type TitleCardSlots = z.infer<typeof TitleCardSlots>;

export const TalkingHeadSlots = z.object({
  lowerThirdName: z.string().max(40).optional(),
  lowerThirdRole: z.string().max(60).optional(),
  /** Burn-in captions are generated from the VO, not authored here. */
  showCaptions: z.boolean().default(true),
});
export type TalkingHeadSlots = z.infer<typeof TalkingHeadSlots>;

export const BrollCaptionSlots = z.object({
  caption: z.string().max(90).optional(),
  captionPosition: z.enum(['lower-third', 'top-left', 'center']).default('lower-third'),
});
export type BrollCaptionSlots = z.infer<typeof BrollCaptionSlots>;

export const SplitFocusSlots = z.object({
  caption: z.string().max(90).optional(),
  layout: z.enum(['60-40', '50-50']).default('60-40'),
  avatarSide: z.enum(['left', 'right']).default('left'),
});
export type SplitFocusSlots = z.infer<typeof SplitFocusSlots>;

export const StatPunchSlots = z.object({
  /** The big thing. A number, a percentage, or one word. */
  headline: z.string().min(1).max(16),
  support: z.string().max(48).optional(),
});
export type StatPunchSlots = z.infer<typeof StatPunchSlots>;

export const OutroCtaSlots = z.object({
  tagline: z.string().max(70).optional(),
  cta: z.string().max(50),
});
export type OutroCtaSlots = z.infer<typeof OutroCtaSlots>;

/* ─────────────── scene (draft) ─────────────── */

const sceneBase = {
  id: z.string().regex(/^s\d{1,3}$/, 'scene id must be s1, s2, …'),
  intent: SceneIntent,
  weight: DurationWeight,
  emphasis: Emphasis.default('medium'),
  /** Voice-over text for this scene. null = silent beat. */
  vo: z.string().max(600).nullable().default(null),
  /** Free-text note from the model. Ignored by the composer, useful in review. */
  note: z.string().max(200).optional(),

  /* ── beat model, workbook item 12 ── */

  /**
   * Which beat this shot belongs to. One scene is one *shot*.
   *
   * Not a timing decision — the draft still carries no seconds. It is the same
   * kind of statement `intent` already was: a narrative role, chosen by the
   * allocator at plan time and recorded so the retime pass lays out the
   * timeline the planner was constrained by rather than choosing a new one.
   *
   * Runs of the same id are one beat instance; `proof, proof, breath, proof`
   * is proof#1 (two shots), breath#1, proof#2.
   *
   * Defaulted so a draft written before the beat model still parses. A draft
   * where every scene is `proof` produces one enormous beat and a shelf of
   * `beat.*` findings, which is the honest outcome for a file that predates the
   * model.
   */
  beatId: BeatIdSchema.default('proof'),

  /**
   * Workbook item 7. Drives `shot.density-vs-content` and the product-on-screen
   * anchor. A content property, so it comes from the planner (A2).
   */
  informationDensity: InformationDensity.default('subject'),

  /**
   * Workbook item 6: the 32-frame floor is exempted "only in an explicit burst
   * block of 3 to 5 shots, max one burst per 30s, **this rule only applies if
   * the client's prompt input says so**".
   *
   * So this is false unless the brief asked for it. Nothing in the pipeline
   * turns it on by itself.
   */
  burst: z.boolean().default(false),

  /**
   * Scrim *intent* (A6). Emitted here, ignored by the composer until Stage 2,
   * where the alpha is solved from the frame's 90th-percentile luminance.
   */
  scrim: ScrimIntent.prefault({}),
};

export const SceneDraft = z.discriminatedUnion('template', [
  z.object({
    ...sceneBase,
    template: z.literal('title-card'),
    slots: TitleCardSlots,
    generate: z.array(FootageRequest).max(1).default([]),
  }),
  z.object({
    ...sceneBase,
    template: z.literal('talking-head'),
    slots: TalkingHeadSlots,
    generate: z.array(z.union([AvatarRequest, VoiceRequest])).min(1).max(2),
  }),
  z.object({
    ...sceneBase,
    template: z.literal('broll-caption'),
    slots: BrollCaptionSlots,
    generate: z.array(z.union([FootageRequest, VoiceRequest])).min(1).max(2),
  }),
  z.object({
    ...sceneBase,
    template: z.literal('split-focus'),
    slots: SplitFocusSlots,
    generate: z.array(GenerationRequest).min(1).max(3),
  }),
  z.object({
    ...sceneBase,
    template: z.literal('stat-punch'),
    slots: StatPunchSlots,
    generate: z.array(FootageRequest).max(1).default([]),
  }),
  z.object({
    ...sceneBase,
    template: z.literal('outro-cta'),
    slots: OutroCtaSlots,
    generate: z.array(z.never()).max(0).default([]),
  }),
]);
export type SceneDraft = z.infer<typeof SceneDraft>;

/* ─────────────── storyboard (draft) ─────────────── */

export const StoryboardMeta = z.object({
  title: z.string().max(120),
  /**
   * Workbook item 11: "minimum of 30 seconds and a maximum of 2 minutes."
   *
   * The floor is not cosmetic — it is what makes the tier table total. Below 30s
   * there is no room for hook + tension + reveal + two proof blocks + CTA at the
   * shot densities the workbook specifies, so a 20s request cannot be honoured
   * by this model at all. It is refused rather than approximated.
   */
  targetDurationSec: z.number().min(30).max(120),
  language: Language.default('en'),
  aspect: AspectRatio.default('16:9'),
  styleProfile: z.string().min(1),      // filename stem in styles/
  musicBedId: z.string().nullable().default(null),
});
export type StoryboardMeta = z.infer<typeof StoryboardMeta>;

export const StoryboardDraft = z.object({
  schemaVersion: z.literal(1),
  meta: StoryboardMeta,
  /**
   * 140, not 40.
   *
   * One scene is one shot now, and the workbook's shot-count sanity band is
   * "30s = 15 to 30 shots ... same range roughly doubles for 60s" — so a 120s
   * tier D piece is 60 to 120 shots. 140 leaves headroom above the largest
   * legal allocation without letting a runaway planner emit thousands.
   */
  scenes: z.array(SceneDraft).min(2).max(140),
}).superRefine((sb, ctx) => {
  const ids = new Set<string>();
  for (const s of sb.scenes) {
    if (ids.has(s.id)) {
      ctx.addIssue({ code: 'custom', path: ['scenes'], message: `duplicate scene id ${s.id}` });
    }
    ids.add(s.id);
  }
  // Structural only. Craft rules live in the linter, not here.
  const talking = sb.scenes.filter(s => s.template === 'talking-head');
  for (const s of talking) {
    const hasAvatar = s.generate.some(g => g.kind === 'avatar');
    if (!hasAvatar) {
      ctx.addIssue({ code: 'custom', path: ['scenes'], message: `${s.id}: talking-head requires an avatar request` });
    }
  }
});
export type StoryboardDraft = z.infer<typeof StoryboardDraft>;

/* ─────────────── resolved (pipeline output) ─────────────── */

export const ResolvedAsset = z.object({
  assetId: z.string(),                    // sha256 of the request
  kind: AssetKind,
  path: z.string(),                       // LOCAL path. Never a remote URL.
  durationSec: z.number().positive(),     // measured via ffprobe, authoritative
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  hasAudio: z.boolean().default(false),
});
export type ResolvedAsset = z.infer<typeof ResolvedAsset>;

export const Transition = z.object({
  type: TransitionType,
  durationSec: z.number().min(0).max(1.2),
});
export type Transition = z.infer<typeof Transition>;

export const Caption = z.object({
  text: z.string(),
  startSec: z.number(),
  durationSec: z.number(),
});
export type Caption = z.infer<typeof Caption>;

/**
 * One shot on the EDL.
 *
 * Everything above `beatId` predates the beat model and is unchanged. Below it
 * is what workbook item 4 asked an EDL to carry and this schema did not: which
 * beat a clip belongs to, its in/out on the source asset, and how far off the
 * grid the cut into it actually landed.
 */
export const SceneResolved = z.object({
  id: z.string(),
  template: TemplateId,
  intent: SceneIntent,
  emphasis: Emphasis,
  slots: z.record(z.string(), z.unknown()),   // validated per-template at compose time
  vo: z.string().nullable(),
  startSec: z.number().min(0),
  durationSec: z.number().positive(),
  /** How the duration was decided. Retime and lint both read this. */
  durationPolicy: DurationPolicy,
  transitionIn: Transition,
  assets: z.array(ResolvedAsset).default([]),
  captions: z.array(Caption).default([]),

  /* ── EDL ── */

  beatId: BeatIdSchema.default('proof'),
  /** Which instance of that beat, e.g. `proof#2`. */
  beatKey: z.string().default('proof#1'),
  shotIndexInBeat: z.number().int().min(0).default(0),

  /**
   * In/out on the source asset — today implicit in the adapter, which always
   * served a clip from 0. Written down so an EDL consumer, or a future
   * Premiere/Resolve adapter, does not have to assume it.
   */
  sourceInSec: z.number().min(0).default(0),
  sourceOutSec: z.number().min(0).default(0),

  /**
   * Replaces `onBeat: boolean`.
   *
   * Workbook: "make 'on beat' a signed tolerance window, not a boolean. At
   * 30fps: -3 to +1 frames ... asymmetric because early reads tight and late
   * reads sloppy. Then report the offset distribution rather than a pass count."
   *
   * Signed: negative is early (the cut lands before the grid point), positive is
   * late. **null** means this cut is excluded from the denominator entirely —
   * cuts inside breath, reveal and the held CTA — or that there is no bed to
   * measure against. `0` is a cut exactly on the grid and is not the same thing.
   */
  onBeatOffsetFrames: z.number().int().nullable().default(null),

  informationDensity: InformationDensity.default('subject'),
  burst: z.boolean().default(false),
  /**
   * What this shot *wants* from its scrim. Authored by the storyboard, which has
   * no frame to measure and so must not name an alpha.
   */
  scrim: ScrimIntent.prefault({}),
  /**
   * What the solve produced, once there was a frame.
   *
   * Written between retime and compose by `solveScrims` (`src/render/scrim.ts`),
   * which is the only step allowed to read pixels — retime and the composer are
   * both required to be pure functions of their inputs, and the composer says so
   * in its header. Landing the number *on the storyboard* keeps that true: the
   * composer reads a field, exactly as it reads `ResolvedAsset.durationSec`,
   * which has always been an ffprobe measurement taken outside and stored.
   *
   * **null** means unsolved — no background asset, or the measurement failed —
   * and the renderer falls back to the profile's own gradient rather than
   * inventing one.
   */
  scrimSolved: ScrimSolved.nullable().default(null),
});
export type SceneResolved = z.infer<typeof SceneResolved>;

export const StoryboardResolved = z.object({
  schemaVersion: z.literal(1),
  runId: z.string(),
  version: z.number().int().positive(),      // bumped on every edit
  meta: StoryboardMeta,
  /**
   * What the piece actually runs to.
   *
   * Not necessarily `meta.targetDurationSec`. Workbook item 14 — "last frame
   * lands on a musical resolution" — outranks the round number (A8), so a 30s
   * request against a bed may legitimately land at 30.968s. With
   * `musicBedId: null` there is nothing to snap to and the two are equal.
   */
  totalDurationSec: z.number().positive(),
  music: z.object({
    bedId: z.string(),
    path: z.string(),
    gainDb: z.number(),
    duckUnderVo: z.boolean(),
  }).nullable(),
  scenes: z.array(SceneResolved).min(1),

  /* ── EDL ── */

  /** A / B / C / D, from `tierFor(meta.targetDurationSec)`. */
  tier: z.enum(['A', 'B', 'C', 'D']).default('A'),
  /** Beat spans, in running order, covering [0, totalDurationSec] with no gap. */
  beats: z.array(BeatSpan).default([]),
  /**
   * SFX and duck events, authored here and rendered by `src/audio/graph.ts`.
   *
   * Promoted out of the audio graph so `validate(edl)` can see them — an event
   * that only exists inside an ffmpeg filter string cannot be checked by
   * anything short of decoding the mix.
   */
  audioEvents: z.array(AudioEvent).default([]),
});
export type StoryboardResolved = z.infer<typeof StoryboardResolved>;
