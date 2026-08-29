/**
 * Composer — implementation plan §9.
 *
 * Pure and deterministic: same inputs, byte-identical HTML. Nothing here reads
 * the clock, the filesystem (beyond the registry's one-time template load), or
 * a random source. That property is what makes golden-frame regression testing
 * work at all (plan §13), and it is easy to lose by accident — a `Date.now()`
 * in a run id, a `Math.random()` in a jitter, an unsorted `Object.keys()`.
 */
import type {
  AssetKind,
  ResolvedAsset,
  SceneResolved,
  StoryboardResolved,
  Transition,
} from '../schema/storyboard.js';
import { FRAME_SIZE } from '../schema/storyboard.js';
import type { StyleProfile } from '../schema/style.js';
import type { MediaElement, RegisteredTemplate, RenderContext } from '../schema/template.js';
import { autoFit } from './autofit.js';
import { tween, transitionWrites } from './gsap.js';
import { TEMPLATES, allTemplateCss } from './registry.js';
import { renderDocument } from './document.js';
import { solvedScrimCss } from '../render/scrim.js';
import { escapeAttr, escapeHtml, sec } from '../util/html.js';
import { parseOrThrow } from '../util/zod.js';

export interface ComposeOptions {
  /**
   * Apply `grade.previewApprox` as a CSS filter. True for preview builds, false
   * for the build that feeds the final render when `grade.location` is 'ffmpeg'.
   */
  gradePreview?: boolean;
}

export interface ComposeResult {
  html: string;
  /**
   * Per-scene HTML, keyed by scene id. Diagnostic only: scenes are inlined in
   * `html` under a single root timeline. Written to runs/<runId>/fragments/,
   * NOT to compositions/ — HyperFrames treats every file there as a composition
   * root and a bare fragment fails its lint.
   */
  fragments: Record<string, string>;
  warnings: string[];
}

export function compose(
  sb: StoryboardResolved,
  style: StyleProfile,
  options: ComposeOptions = {},
): ComposeResult {
  const gradePreview = options.gradePreview ?? true;
  const warnings: string[] = [];
  const fragments: Record<string, string> = {};
  const clips: string[] = [];
  const timeline: string[] = [];
  const frame = FRAME_SIZE[sb.meta.aspect];
  let nextTrack = 0;

  sb.scenes.forEach((scene, index) => {
    const tpl = TEMPLATES[scene.template];

    // Per-template slot validation. Catches drift between the storyboard schema
    // and what the template actually reads — the two are edited months apart.
    const slots = parseOrThrow(tpl.slotSchema, scene.slots, `${scene.id} (${scene.template}) slots`);

    const layout = tpl.manifest.layouts[sb.meta.aspect];
    if (!layout) {
      throw new Error(
        `${scene.id}: template "${scene.template}" has no layout for aspect ${sb.meta.aspect}. ` +
        `Available: ${Object.keys(tpl.manifest.layouts).join(', ')}`,
      );
    }

    if (!tpl.manifest.allowedTransitionsIn.includes(scene.transitionIn.type)) {
      warnings.push(
        `${scene.id}: transition "${scene.transitionIn.type}" is not in ${scene.template}'s allowedTransitionsIn`,
      );
    }
    checkRequiredAssets(scene, tpl, warnings);
    checkScrimSolved(scene, warnings);

    const ctx = makeContext(scene, tpl, style, sb.meta.aspect, layout, frame);

    // Media first: it is emitted as a sibling of the overlay, not a child.
    const media = tpl.media ? tpl.media(scene, slots, ctx) : [];
    const inner = tpl.render(scene, slots, ctx, warnings);
    fragments[scene.id] = inner;

    // A clip is held on screen for the duration of the *next* scene's
    // transition, so the incoming scene has something to dissolve over. The
    // hold does not extend the timeline: starts are untouched, and the plan's
    // rule that a transition is subtracted from the outgoing scene rather than
    // added to the total still holds.
    const next = sb.scenes[index + 1];
    const holdSec = next && next.transitionIn.type !== 'cut' ? next.transitionIn.durationSec : 0;

    // One track per element, never shared. Two clips on a track that overlap in
    // time is a lint error, and split-focus emits two videos that overlap by
    // definition. A running counter also keeps ordering monotonic across the
    // timeline, so a later scene always paints over an earlier one during a
    // transition — whichever way HyperFrames orders track indices.
    for (const element of media) {
      checkSourceCoverage(scene, element, holdSec, warnings);
      clips.push(renderMedia(scene, element, holdSec, nextTrack++));
    }
    clips.push(wrapClip(scene, nextTrack++, inner, holdSec, tpl));

    timeline.push(`    /* ── ${scene.id} · ${scene.template} · ${sec(scene.startSec)}s ── */`);
    const transitionJs = transitionTween(scene, ctx);
    if (transitionJs) timeline.push(indent(transitionJs));
    if (tpl.animate) {
      const animateJs = tpl.animate(scene, slots, ctx);
      if (animateJs.trim()) timeline.push(indent(animateJs));
    }
  });

  const html = renderDocument({
    sb,
    style,
    body: clips.join('\n'),
    templateCss: allTemplateCss(),
    timeline: timeline.join('\n'),
    gradePreview,
  });

  return { html, fragments, warnings };
}

/* ─────────────── clip wrapper ─────────────── */

/**
 * Timing lives here, once, not inside every template.
 *
 * Two deviations from the §9 sketch, both required for transitions to work:
 *
 * `data-track-index` is the scene index, not a constant 0. Clips overlap during
 * a transition, and overlapping clips on one track is exactly what
 * `hyperframes lint` reports. One track per scene sidesteps it.
 *
 * `z-index` is set explicitly rather than relying on track index or DOM order.
 * The incoming scene must paint over the outgoing one for a dissolve to read as
 * a dissolve, and this makes that true regardless of how HyperFrames orders
 * tracks.
 */
/**
 * A scene's video, emitted as a top-level timed element.
 *
 * `data-media-start` trims into the source; Phase 0 verified that lands
 * frame-accurately even mid-GOP. `id` is mandatory — without it the renderer
 * cannot discover the element and the video freezes.
 */
function renderMedia(
  scene: SceneResolved,
  element: MediaElement,
  holdSec: number,
  track: number,
): string {
  const mediaStartSec = element.mediaStartSec ?? 0;

  /*
   * A source shorter than its shot **holds its last frame** rather than ending.
   *
   * This used to clamp to `available`, which meant the element simply stopped
   * existing partway through the shot and that region of the frame went black
   * while the edit carried on over it. `split-focus` made it obvious — workbook
   * item 3 — because it puts two independent sources side by side and either
   * half can run out on its own: measured on `demo-en` s6, a 7.44s shot with a
   * 7.09s avatar and a **5.30s** footage panel, so the right half of the frame
   * was void for 2.14s with the caption still reading over it.
   *
   * It is not a rare edge either. A `vo_driven` shot is the measured speech plus
   * `pacing.voPadSec`, so it is *designed* to outlast its avatar clip, and LTX
   * fixtures are a fixed 4.833s against shots that are routinely longer.
   *
   * Holding is the right behaviour rather than a patch: the alternative — asking
   * retime to shorten every shot to its shortest source — would let asset length
   * dictate the edit, which is the opposite of how this pipeline is supposed to
   * work. The frame adapter seeks past the end and Chrome keeps the last decoded
   * frame on screen, which reads as a held shot, not as a fault.
   */
  const duration = scene.durationSec + holdSec;
  const style = element.style ? `${element.style};z-index:${track}` : `z-index:${track}`;

  return `    <video class="clip scene-media"
           id="${element.id}"
           data-scene="${scene.id}"
           src="${escapeHtml(element.asset.path)}"
           data-start="${sec(scene.startSec)}"
           data-duration="${sec(duration)}"
           data-media-start="${sec(mediaStartSec)}"
           data-track-index="${track}"
           data-frame-adapter="video"
           style="${escapeAttr(style)}"
           muted playsinline></video>`;
}

function wrapClip(
  scene: SceneResolved,
  index: number,
  inner: string,
  holdSec: number,
  tpl: RegisteredTemplate,
): string {
  const t = scene.transitionIn;
  const tracks = tpl.manifest.tracks;
  const flash = t.type === 'flash-white' ? '\n  <div class="clip__flash"></div>' : '';

  /*
   * The solved scrim overrides the document-level variable for this clip only.
   *
   * Templates keep reading `var(--hf-scrim)` / `var(--hf-scrim-radial)` exactly
   * as before and none of them changed: a CSS variable redeclared on the clip
   * wins for everything inside it, so a per-shot alpha needs no template edit
   * and no new selector. Scenes with nothing solved simply inherit the
   * profile's gradient from `:root`, which is the correct fallback.
   */
  const solvedScrim = solvedScrimCss(scene);

  const vars = [
    `z-index:${index}`,
    `--track-background:${tracks['background'] ?? 0}`,
    `--track-overlay:${tracks['overlay'] ?? 1}`,
    `--track-text:${tracks['text'] ?? 2}`,
    ...(solvedScrim ? [`${solvedScrim.variable}:${solvedScrim.css}`] : []),
  ].join(';');

  return `    <div class="clip clip--${scene.template}"
         id="${scene.id}"
         data-scene="${scene.id}"
         data-start="${sec(scene.startSec)}"
         data-duration="${sec(scene.durationSec + holdSec)}"
         data-track-index="${index}"
         data-transition="${t.type}"
         data-transition-duration="${sec(t.durationSec)}"
         data-intent="${scene.intent}"
         data-beat="${scene.beatKey}"
         data-on-beat-offset="${scene.onBeatOffsetFrames ?? ''}"
         style="${vars}">
${inner}${flash}
    </div>`;
}

/* ─────────────── transitions ─────────────── */

/**
 * The transition is an animation on the *incoming* clip, played over the
 * outgoing clip's hold. A true cross-dissolve needs both clips on screen at
 * once, which is why the hold in `wrapClip` exists.
 */
function transitionTween(scene: SceneResolved, ctx: RenderContext): string {
  const t: Transition = scene.transitionIn;
  if (t.durationSec <= 0) return '';

  // Targets the overlay AND its hoisted media together. Since the video is no
  // longer a child of the clip, fading `#s2` alone would dissolve the caption
  // while the footage under it cut hard.
  const sel = `[data-scene="${scene.id}"]`;
  const at = ctx.at(0);
  const d = t.durationSec;

  switch (t.type) {
    case 'cut':
      return '';
    case 'fade':
      return tween(sel, { opacity: 0 }, { opacity: 1, duration: d, ease: 'power2.inOut' }, at);
    case 'push-left':
      return tween(sel, { xPercent: 100 }, { xPercent: 0, duration: d, ease: 'power3.inOut' }, at);
    case 'blur-cross':
      return tween(
        sel,
        { opacity: 0, filter: 'blur(20px)' },
        { opacity: 1, filter: 'blur(0px)', duration: d, ease: 'power2.out' },
        at,
      );
    case 'zoom-through':
      return tween(sel, { opacity: 0, scale: 1.18 }, { opacity: 1, scale: 1, duration: d, ease: 'power3.out' }, at);
    case 'flash-white':
      // The cut itself is instant; the flash covers the join. The overlay owns
      // the flash element, so this one targets the clip rather than both.
      return tween(`#${scene.id} .clip__flash`, { opacity: 1 }, { opacity: 0, duration: d, ease: 'power2.out' }, at);
  }
}

/* ─────────────── render context ─────────────── */

/**
 * Title-safe margins, from the profile unless the template pins its own.
 *
 * `type.safeBoxPct` is the profile's legibility decision and until now nothing
 * read it — every template took pixels straight from its manifest, so
 * `corporate-clean` asking for 7.5% × 8.5% and `rapid-trailer` asking for
 * 6.25% × 7.41% produced identical frames. See `TemplateLayout.safeBox` for
 * which templates still override and why.
 *
 * `Math.round` rather than a float: these land in a `px()` style attribute, and
 * composed HTML has to be byte-identical across runs for golden frames to mean
 * anything. Integers cannot drift on a re-derive.
 */
function resolveSafeBox(
  layout: NonNullable<RegisteredTemplate['manifest']['layouts'][string]>,
  style: StyleProfile,
  frame: { width: number; height: number },
): { x: number; y: number } {
  if (layout.safeBox) return layout.safeBox;
  return {
    x: Math.round((frame.width * style.type.safeBoxPct.x) / 100),
    y: Math.round((frame.height * style.type.safeBoxPct.y) / 100),
  };
}

function makeContext(
  scene: SceneResolved,
  tpl: RegisteredTemplate,
  style: StyleProfile,
  aspect: StoryboardResolved['meta']['aspect'],
  layout: NonNullable<RegisteredTemplate['manifest']['layouts'][string]>,
  frame: { width: number; height: number },
): RenderContext {
  return {
    style,
    layout: { ...layout, safeBox: resolveSafeBox(layout, style, frame) },
    tracks: tpl.manifest.tracks,
    aspect,
    frame,
    fps: 30,

    at: (offsetSec: number) => scene.startSec + offsetSec,

    sel: (inner?: string) => (inner ? `#${scene.id} ${inner}` : `#${scene.id}`),

    fitText: (text: string, slotName: string) => {
      const spec = tpl.manifest.textSlots[slotName];
      if (!spec) {
        throw new Error(
          `${scene.id}: template "${tpl.manifest.id}" asked to fit slot "${slotName}", ` +
          `which is not declared in its manifest textSlots.`,
        );
      }
      return autoFit(text, spec, style, frame.width);
    },

    asset: (kind: AssetKind): ResolvedAsset | null =>
      scene.assets.find(a => a.kind === kind) ?? null,


    transitionWrites: (property: string) => transitionWrites(scene.transitionIn.type, property),

    missingAssetPlate: (kind: AssetKind, label: string) =>
      `<div class="hf-missing" data-missing-kind="${kind}">` +
      `<span class="hf-missing__label">${escapeHtml(kind)} · ${escapeHtml(label)}</span></div>`,
  };
}

/* ─────────────── checks ─────────────── */

/**
 * How long a video may hold its last frame before it reads as a fault.
 *
 * Some holding is *designed in*: a `vo_driven` shot is measured speech plus
 * `pacing.voPadSec`, so it is meant to outlast its avatar clip by a fraction of
 * a second, and measured across the eval runs that tail is 0.16–0.35s — nobody
 * sees it. A hold of two seconds is a different thing entirely: that is a frozen
 * frame, and it looks like the render broke.
 *
 * A taste threshold, so by this repo's own rule it belongs in the style profile
 * eventually. It is a constant here because it guards a *rendering* fact rather
 * than an editorial one, and one number in one place beats a schema change
 * nobody asked for. Move it the day a profile wants to disagree.
 */
const MAX_COMFORTABLE_HOLD_SEC = 0.5;

/**
 * Warn when a source cannot cover its shot by enough to be noticed.
 *
 * `renderMedia` now holds the last frame instead of cutting to black, which is
 * strictly better — but "better than black" is not the same as "fine", and the
 * failure is invisible in every report unless something says it out loud. The
 * existing retime warning does not cover this: it compares the source against
 * the *template's minimum duration*, not against the duration this shot was
 * actually allocated, so a 4.833s LTX clip in a 7.44s shot passes it silently.
 */
function checkSourceCoverage(
  scene: SceneResolved,
  element: MediaElement,
  holdSec: number,
  warnings: string[],
): void {
  const mediaStartSec = element.mediaStartSec ?? 0;
  const available = Math.max(0, element.asset.durationSec - mediaStartSec);
  const held = scene.durationSec + holdSec - available;
  if (held <= MAX_COMFORTABLE_HOLD_SEC) return;

  warnings.push(
    `${scene.id}: ${element.asset.kind} source is ${available.toFixed(2)}s for a ` +
    `${(scene.durationSec + holdSec).toFixed(2)}s shot, so it holds its last frame for ` +
    `${held.toFixed(2)}s. Shorten the shot, pick a longer source, or accept the freeze.`,
  );
}

/**
 * Say so when a shot that should have a solved scrim does not.
 *
 * The solve runs between retime and compose, which means every caller doing
 * that sequence has to remember it — and there are two of them
 * (`scripts/generate.ts`, `scripts/eval-run.ts`). `eval-run` did *not* call it
 * at first, and the failure was completely silent: it composed against the
 * profile's fixed 0.06 centre alpha and reported contrast failures the pipeline
 * had already stopped producing.
 *
 * The composer cannot fix it — it is not allowed to read pixels — but it is the
 * one place both paths converge, so it is where the omission becomes visible.
 *
 * Hand-written storyboards legitimately have no solve and no background asset,
 * which is why the condition is "has media behind its type", not "has type".
 */
function checkScrimSolved(scene: SceneResolved, warnings: string[]): void {
  if (scene.scrimSolved) return;
  const hasBackground = scene.assets.some(a => a.kind === 'footage' || a.kind === 'avatar');
  if (!hasBackground) return;
  if (!sceneHasText(scene)) return;

  warnings.push(
    `${scene.id}: has type over media but no solved scrim, so it will use the profile's ` +
    `fixed gradient. Whoever composed this skipped solveScrims() (src/render/scrim.ts).`,
  );
}

/** Mirrors `hasText` in src/qa/contrast.ts — the same question, asked without importing QA. */
function sceneHasText(scene: SceneResolved): boolean {
  const slots = scene.slots as Record<string, unknown>;
  return ['caption', 'title', 'headline', 'cta', 'tagline', 'subtitle', 'kicker'].some(
    key => typeof slots[key] === 'string' && (slots[key] as string).trim().length > 0,
  );
}

function checkRequiredAssets(
  scene: SceneResolved,
  tpl: RegisteredTemplate,
  warnings: string[],
): void {
  for (const requirement of tpl.manifest.requires) {
    const have = scene.assets.filter(a => a.kind === requirement.kind).length;
    if (have < requirement.count) {
      warnings.push(
        `${scene.id}: ${scene.template} requires ${requirement.count} ${requirement.kind} asset(s), has ${have}`,
      );
    }
  }
}

const indent = (block: string): string =>
  block.split('\n').map(line => (line.length > 0 ? `    ${line}` : line)).join('\n');
