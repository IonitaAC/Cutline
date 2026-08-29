/**
 * The EDL — workbook item 4.
 *
 * "Use EDL (list of clips with in/out, transitions, overlays, audio events), run
 * a deterministic validate(edl) -> list[Violation] with severity levels, then a
 * repair pass that nudges durations and cut points until violations clear while
 * total runtime stays locked at target."
 *
 * ## There is one timeline, not two
 *
 * `StoryboardResolved` already carried `startSec`, `durationSec`,
 * `durationPolicy`, `transitionIn`, `assets` and `captions` — a near-EDL missing
 * beat spans, source in/out points and an audio-event list. Adding a parallel
 * `Edl` type would create exactly the failure this repo has already paid for
 * twice: two artefacts of one build that can drift apart with nothing detecting
 * it (`composed.json`, and the manifest merge that ate 18 entries).
 *
 * So **`StoryboardResolved` is the EDL**. This file holds the sub-schemas it
 * gained and a `type Edl = StoryboardResolved` alias, so the workbook's
 * vocabulary stays greppable without a second timeline existing.
 *
 * ## The stated cost (Gate 1 amendment A14)
 *
 * Making the resolved storyboard the EDL costs renderer-independence: it carries
 * template ids, slot contents and style coupling, so there is no path to a
 * Premiere or Resolve export without writing an adapter later. Accepted for an
 * internal tool, recorded here so it is a trade rather than a surprise.
 *
 * ## Import direction
 *
 * `storyboard.ts` imports the schemas below; this file imports only *types* back
 * from it. Type-only imports are erased, so there is no runtime cycle.
 */
import { z } from 'zod';
import { BEAT_IDS } from '../beats/library.js';
import type { StoryboardResolved } from './storyboard.js';

/* ─────────────── beats ─────────────── */

export const BeatIdSchema = z.enum(BEAT_IDS);
export type BeatIdSchema = z.infer<typeof BeatIdSchema>;

/**
 * One beat instance on the timeline.
 *
 * `key` disambiguates repeats — tier D carries three proof blocks and two
 * breaths, so `beatId` alone does not identify a span. Format `proof#2`, from
 * `instanceKey()` in `src/beats/library.ts`.
 */
export const BeatSpan = z.object({
  key: z.string().min(1),
  beatId: BeatIdSchema,
  startSec: z.number().min(0),
  durationSec: z.number().positive(),
  /** Scenes (shots) that make up this beat, in running order. */
  sceneIds: z.array(z.string()).min(1),
  /** True when allocator step 8 moved this beat onto a music section boundary. */
  snappedToSection: z.boolean().default(false),
});
export type BeatSpan = z.infer<typeof BeatSpan>;

/* ─────────────── information density ─────────────── */

/**
 * Workbook item 7: "Shot length scales with information density."
 *
 *   atmospheric   empty/atmospheric shot, 0.8–1.5s
 *   subject       a subject doing something, 1.5–3.5s
 *   text          readable text: read time plus buffer
 *   product-hero  2s minimum, "people need to actually see the thing"
 *
 * A **content** property, which is why it lives on `SceneDraft` and not only on
 * `SceneResolved` (Gate 1 amendment A2): nothing downstream of the planner can
 * know whether a shot is atmospheric or a product hero.
 */
export const InformationDensity = z.enum(['atmospheric', 'subject', 'text', 'product-hero']);
export type InformationDensity = z.infer<typeof InformationDensity>;

/** The band each density asks for, in seconds. `text` is computed per scene. */
export const DENSITY_BANDS: Record<Exclude<InformationDensity, 'text'>, { min: number; max: number }> = {
  atmospheric: { min: 0.8, max: 1.5 },
  subject: { min: 1.5, max: 3.5 },
  'product-hero': { min: 2.0, max: Number.POSITIVE_INFINITY },
};

/* ─────────────── scrim intent ─────────────── */

/**
 * Workbook's `canvas.scrimRadial` answer, storyboard half only.
 *
 * "At storyboard time there's no frame to measure, so the storyboard emits
 * intent: scrim: {target_contrast: 4.5, shape: radial}. The renderer solves the
 * actual alpha when the frame exists."
 *
 * Gate 1 amendment A6: the field lands now, **unread**. The composer ignores it
 * until Stage 2. One schema change now, or a second one plus a second 60-frame
 * golden re-approval later.
 */
export const ScrimIntent = z.object({
  /** 4.5:1. "Video is moving and H.264 eats local contrast, so hold 4.5." */
  targetContrast: z.number().positive().default(4.5),
  shape: z.enum(['radial', 'linear']).default('radial'),
});
export type ScrimIntent = z.infer<typeof ScrimIntent>;

/**
 * The renderer half of the same answer: what the solve actually produced.
 *
 * Everything here is a *measurement or a consequence of one*, which is why it
 * lives on the resolved timeline rather than in a profile. It is also the audit
 * trail — `wantedAlpha` is kept alongside `alpha` precisely so a clamped shot
 * can be told apart from one that happened to land near the ceiling, and
 * `achievedContrast` records whether the target was actually reached rather
 * than merely aimed at.
 */
export const ScrimSolved = z.object({
  /** Painted alpha at the centre of the scrim, after clamping. */
  alpha: z.number().min(0).max(1),
  /** Before clamping. Above the ceiling means the plate is too bright. */
  wantedAlpha: z.number(),
  /** Alpha at the far edge of the gradient, carried from the profile. */
  edgeAlpha: z.number().min(0).max(1),
  /** Brightest region of the background under the type, 0..255. What the solve ran on. */
  backgroundLuma: z.number(),
  /**
   * 90th percentile of the same band. Recorded, not solved against.
   *
   * The workbook asks for the 90th percentile of a *text bbox*; this pipeline
   * can only sample a generous band (no DOM — see `src/qa/contrast.ts`), and
   * over a band that wide the 90th systematically under-protects. Keeping both
   * numbers means that trade-off can be re-argued from a run's own data instead
   * of from a comment. See `ScrimSolveInput.backgroundLuma`.
   */
  backgroundLuma90: z.number().default(0),
  /** What `alpha` actually achieves against `scrim.targetContrast`. */
  achievedContrast: z.number(),
  /** True when the solve was clamped at the ceiling — a reviewer's decision. */
  overCeiling: z.boolean().default(false),
  /** True when no amount of darkening helps, because the type is the darker of the two. */
  impossible: z.boolean().default(false),
});
export type ScrimSolved = z.infer<typeof ScrimSolved>;

/* ─────────────── audio events ─────────────── */

/**
 * An audio event on the timeline.
 *
 * Promoted out of `src/audio/graph.ts` so a validator can see them: the graph
 * used to decide *and* place every SFX and every duck, which meant nothing
 * could check the result short of decoding the mix. The timeline now says what
 * happens and when; the graph renders it.
 *
 * **What stays in the graph:** which WAV a role resolves to, whether that file
 * is on disk, and the ffmpeg expression. Those are rendering decisions and they
 * need file IO, which the retime pass must not do — every byte it emits has to
 * be a pure function of its inputs or the composed HTML stops being reproducible.
 *
 * One flat shape rather than a discriminated union. The two kinds share
 * `atSec`/`durationSec`/`sceneId`, the differing fields are nullable, and a flat
 * object is what a lint rule wants to read: `events.filter(e => e.kind === 'sfx')`
 * without a narrowing dance in every rule.
 */
export const AudioEventKind = z.enum(['sfx', 'duck']);
export type AudioEventKind = z.infer<typeof AudioEventKind>;

export const AudioEvent = z.object({
  /** Stable and derived, never a counter over an unordered map. */
  id: z.string().min(1),
  kind: AudioEventKind,
  sceneId: z.string().nullable().default(null),
  /** When the event's effect starts on the finished timeline. */
  atSec: z.number().min(0),
  durationSec: z.number().min(0),
  /** sfx: the musical accent this was chosen for. Not the same as `atSec`. */
  boundarySec: z.number().nullable().default(null),
  /** sfx: roles the graph may draw from, best first. Empty = any. */
  roles: z.array(z.string()).default([]),
  /** duck: how far the music drops under this segment, dB (negative). */
  amountDb: z.number().nullable().default(null),
  attackMs: z.number().nullable().default(null),
  releaseMs: z.number().nullable().default(null),
});
export type AudioEvent = z.infer<typeof AudioEvent>;

/* ─────────────── the alias ─────────────── */

/**
 * The workbook's word for what this pipeline calls a resolved storyboard.
 *
 * Deliberately an alias and not a distinct type: `grep -rn "Edl" src/` should
 * find the vocabulary, and every one of those hits should lead back to the one
 * timeline.
 */
export type Edl = StoryboardResolved;

/** Frames per second the offset window is expressed in. Workbook: "At 30fps". */
export const EDL_FPS = 30;

export const secToFrames = (sec: number): number => Math.round(sec * EDL_FPS);
