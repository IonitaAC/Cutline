/**
 * Template contract — implementation plan §5 and §9.
 *
 * Each template ships:
 *   manifest.json  the contract (duration policy, asset requirements, text slots,
 *                  allowed transitions, per-aspect layouts, track assignment)
 *   render.ts      a PURE function from resolved scene + slots + context to an
 *                  HTML fragment, plus an optional animate() returning GSAP
 *                  statements positioned at absolute timeline seconds
 *   styles.css     scoped CSS, read at registry load and inlined by the composer
 *
 * Extensions to the §5 manifest example, both load-bearing:
 *   textSlots[].scaleKey   which entry of style.type.scale this slot starts from.
 *                          Without it autoFit has no base size to shrink from.
 *   textSlots[].widthPct   fraction of frame width the text box may occupy.
 *                          Without it autoFit has no box to fit into.
 *
 * Extension to the §9 render signature:
 *   animate()              §9 shows render() returning HTML only, but every
 *                          template needs motion and the plan's hard rule is that
 *                          all motion must be seekable. Keeping animation as
 *                          generated GSAP on the single root timeline — rather
 *                          than per-template runtime JS — is what keeps it so.
 */
import { z } from 'zod';
import {
  AspectRatio, AssetKind, DurationPolicy, TemplateId, TransitionType,
  type ResolvedAsset, type SceneResolved,
} from './storyboard.js';
import { TypeScaleKey, type StyleProfile } from './style.js';

/* ─────────────── manifest ─────────────── */

export const AssetRequirement = z.object({
  kind: AssetKind,
  count: z.number().int().positive(),
});

export const TextSlotSpec = z.object({
  maxChars: z.number().int().positive(),
  maxLines: z.number().int().positive(),
  autoFit: z.boolean().default(true),
  minFontPx: z.number().positive(),
  scaleKey: TypeScaleKey,
  widthPct: z.number().min(0.1).max(1).default(0.8),
  /**
   * The CSS sets `white-space: nowrap` on this slot.
   *
   * `autoFit` shrinks while the text needs more *lines* than it may have, and a
   * string that cannot wrap always reports exactly one line — so a slot the CSS
   * forbids from wrapping could never report overflow at any size, and simply
   * ran off the side of the frame instead. Declaring it here means the estimator
   * checks the width directly for those slots, and the CSS and the fitter stop
   * disagreeing about what wrapping is allowed.
   */
  nowrap: z.boolean().default(false),
  /**
   * The CSS sets `text-transform: uppercase` on this slot.
   *
   * `advanceEm` measures the string it is given, but the browser renders the
   * transformed one — and uppercase is about 19% wider (0.62em against 0.52em).
   * Without this the estimate is of a string nobody ever sees.
   */
  uppercase: z.boolean().default(false),
});
export type TextSlotSpec = z.infer<typeof TextSlotSpec>;

export const TemplateLayout = z.object({
  /**
   * Title-safe margins in pixels, and **an override**.
   *
   * Omit it and the box comes from the style profile's `type.safeBoxPct`, which
   * is where a title-safe margin belongs: it is a legibility and brand decision,
   * not a property of a template. That field was declared in all four profiles
   * and read by nothing — every template took its pixels from here instead, so
   * `corporate-clean` asking for a wider margin than `rapid-trailer` had no
   * effect on any frame.
   *
   * Five of the six templates carried the same 120/80 — 6.25% × 7.41%, which is
   * exactly what the two trailer profiles declare — so it was the default
   * wearing a disguise. Those five now omit it.
   *
   * Set it only where the template genuinely needs its own box and no profile
   * should move it. `split-focus` is the live example: its caption band spans the
   * full frame across a seam, so it runs tighter than any profile would ask.
   * The 9:16 layouts also pin it, because portrait margins are not the landscape
   * percentages and v1 does not ship 9:16 to re-derive them against.
   */
  safeBox: z.object({ x: z.number(), y: z.number() }).optional(),
  captionAnchor: z.enum(['lower-third', 'top-left', 'center']).optional(),
});
export type TemplateLayout = z.infer<typeof TemplateLayout>;

export const TemplateManifest = z.object({
  id: TemplateId,
  durationPolicy: DurationPolicy,
  durationRange: z.object({ min: z.number().positive(), max: z.number().positive() }),
  requires: z.array(AssetRequirement).default([]),
  optional: z.array(AssetRequirement).default([]),
  textSlots: z.record(z.string(), TextSlotSpec).default({}),
  allowedTransitionsIn: z.array(TransitionType).min(1),
  /**
   * Keyed by aspect from day one even though v1 ships 16:9 only (plan §5).
   * Deliberately a loose record rather than an exhaustive one so a template can
   * ship 16:9 today and gain 9:16 without a schema change.
   */
  layouts: z.record(z.string(), TemplateLayout),
  tracks: z.record(z.string(), z.number().int()),
}).superRefine((m, ctx) => {
  if (m.durationRange.min > m.durationRange.max) {
    ctx.addIssue({ code: 'custom', path: ['durationRange'], message: `${m.id}: min > max` });
  }
  if (!m.layouts['16:9']) {
    ctx.addIssue({ code: 'custom', path: ['layouts'], message: `${m.id}: 16:9 layout is required in v1` });
  }
});
export type TemplateManifest = z.infer<typeof TemplateManifest>;

/* ─────────────── render context ─────────────── */

export interface FitResult {
  /** Final font size in px after fitting. */
  fontPx: number;
  /** Line count at that size, by the estimator in compose/autofit.ts. */
  lines: number;
  /** True when the estimator had to shrink below the profile's base size. */
  scaled: boolean;
  /** True when even minFontPx / minScale could not fit maxLines. Lint catches it. */
  overflow: boolean;
}

/**
 * A `TemplateLayout` with the optional parts filled in.
 *
 * The composer resolves `safeBox` once — template override if the manifest pins
 * one, otherwise the profile's `type.safeBoxPct` against the frame — so no
 * template has to know the rule, and none can disagree about it. Templates read
 * `ctx.layout.safeBox` exactly as they always have.
 */
export interface ResolvedLayout extends Omit<TemplateLayout, 'safeBox'> {
  safeBox: { x: number; y: number };
}

export interface RenderContext {
  style: StyleProfile;
  layout: ResolvedLayout;
  tracks: Record<string, number>;
  aspect: AspectRatio;
  frame: { width: number; height: number };
  fps: number;

  /** Absolute timeline position for an offset within this scene, in seconds. */
  at(offsetSec: number): number;
  /** CSS selector scoped to this scene's clip. `sel()` is the clip itself. */
  sel(inner?: string): string;
  /** Deterministic text fitting against the slot spec in this template's manifest. */
  fitText(text: string, slotName: string): FitResult;
  /** First resolved asset of a kind for this scene, or null. */
  asset(kind: AssetKind): ResolvedAsset | null;
  /** Visible plate for an asset the pipeline has not produced yet. */
  missingAssetPlate(kind: AssetKind, label: string): string;
  /**
   * True when this scene's incoming transition already animates `property`.
   *
   * A template must not write a property the transition is writing: since the
   * media hoist, `transitionTween` targets the clip *and* its videos, so both
   * can land on the same element at the same time. See `TRANSITION_PROPERTIES`
   * in `src/compose/gsap.ts`.
   */
  transitionWrites(property: string): boolean;
}

/**
 * A video the composer will emit as a TOP-LEVEL timed element.
 *
 * Media cannot be nested inside another timed element. `hyperframes lint` is
 * blunt about the consequence: "The framework cannot manage playback of nested
 * media — video will be FROZEN in renders." So a template declares its videos
 * here instead of writing them into its own markup, and the composer hoists
 * them out beside the scene's overlay, one track below it.
 *
 * This is why `render()` returns overlays only.
 */
export interface MediaElement {
  /** Unique and stable. The renderer requires an id to discover media at all. */
  id: string;
  asset: ResolvedAsset;
  /** In-point inside the source, for trimming a clip longer than its shot. */
  mediaStartSec?: number;
  /**
   * Inline geometry, for media that is not full-frame. Full-frame is the
   * default and needs nothing.
   */
  style?: string;
}

export type TemplateMedia<S> = (
  scene: SceneResolved,
  slots: S,
  ctx: RenderContext,
) => MediaElement[];

export type TemplateRender<S> = (
  scene: SceneResolved,
  slots: S,
  ctx: RenderContext,
  warnings: string[],
) => string;

/** Returns GSAP statements operating on `tl`, positioned at ABSOLUTE seconds. */
export type TemplateAnimate<S> = (
  scene: SceneResolved,
  slots: S,
  ctx: RenderContext,
) => string;

export interface TemplateModule<S> {
  slotSchema: z.ZodType<S>;
  render: TemplateRender<S>;
  media?: TemplateMedia<S>;
  animate?: TemplateAnimate<S>;
  /**
   * How long after the shot starts before its **last** text element has finished
   * animating in. Workbook item 16.
   *
   * "Animation time does not count as read time — if the text takes 8 frames to
   * animate in, hold time starts after that." A caption that fades up over 0.45s
   * inside a 1.4s shot is legible for 0.95s, not 1.4s, and `legibilityFloorSec`
   * was charging the shot for the full duration. The gap is not small: it runs
   * from 0.40s on `stat-punch` to 1.05s on `talking-head`, against shots whose
   * floor is often only 1.08s.
   *
   * Declared here rather than in the JSON manifest so it sits in the same file
   * as the tweens that produce it — a number kept one directory away from the
   * thing it describes is a number that goes stale.
   */
  textSettleSec?: number;
}

/** Slot-type-erased view, so the registry can hold all six in one map. */
export interface ErasedTemplate {
  slotSchema: z.ZodType<unknown>;
  render: TemplateRender<unknown>;
  media?: TemplateMedia<unknown>;
  animate?: TemplateAnimate<unknown>;
  /** See `TemplateModule.textSettleSec`. Zero when a template declares none. */
  textSettleSec: number;
}

/**
 * The single place slot types are erased. Every template exports
 * `defineTemplate<Slots>({...})`, so the cast happens once, here, instead of
 * once per template.
 */
export function defineTemplate<S>(mod: TemplateModule<S>): ErasedTemplate {
  return {
    slotSchema: mod.slotSchema as z.ZodType<unknown>,
    render: (scene, slots, ctx, warnings) => mod.render(scene, slots as S, ctx, warnings),
    ...(mod.media
      ? { media: (scene, slots, ctx) => mod.media!(scene, slots as S, ctx) }
      : {}),
    ...(mod.animate
      ? { animate: (scene, slots, ctx) => mod.animate!(scene, slots as S, ctx) }
      : {}),
    textSettleSec: mod.textSettleSec ?? 0,
  };
}

/** A template as the composer sees it: module + its on-disk manifest and CSS. */
export interface RegisteredTemplate extends ErasedTemplate {
  manifest: TemplateManifest;
  css: string;
}
