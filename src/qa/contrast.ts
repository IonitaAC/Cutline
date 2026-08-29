/**
 * WCAG contrast measured from the pixels a viewer actually sees.
 *
 * ## Why this exists
 *
 * Plan §10 lists `text.contrast` as a linter rule, and `README.md` records the
 * decision to delegate it to `hyperframes validate`, "which measures the
 * rendered DOM". That delegation is the problem.
 *
 * A caption's background is a `<video>`. Its pixels are not in the DOM, so a
 * DOM-based audit compares the text colour against the scrim, or against the
 * parent's background, or against nothing — never against the frame. Over the
 * mock adapters that was accidentally fine: their output is a flat colour card
 * that happened to be dark, so "white text on a dark parent" and "white text on
 * a dark frame" gave the same answer.
 *
 * Over real footage it stops being fine. Measured 5 August 2026 on the
 * `fixture-selftest` set, a caption over a near-white clip:
 *
 *     caption band: YMIN 187 · YAVG 205 · YMAX 234  (of 255)
 *
 * Text and background together occupy 18% of the luminance range, so the best
 * available contrast is about 1.45:1 against WCAG AA's 3:1 for large text. The
 * caption is invisible. `hyperframes validate` reported 0 errors, 0 warnings —
 * and went on reporting `contrastChecked=7 contrastPassed=7` across the whole
 * eval set once real photographic footage replaced the colour cards.
 *
 * HANDOFF §7.1c already recorded the same gate producing false *failures* by
 * sampling mid-entrance-animation. Both symptoms have one cause: it is not
 * measuring what a viewer sees.
 *
 * ## Why it samples the source asset rather than the render
 *
 * The obvious approach — capture the composed frame and measure the caption
 * band — has a flaw that quietly inverts the result: **the text is in the band.**
 * White glyphs dominate the maximum, so a white caption on white background
 * measures as high-contrast against itself. Excluding glyph pixels needs the
 * text's bounding box, which needs the DOM, which is the thing that could not
 * answer the question in the first place.
 *
 * So this reads the *background asset* directly, at the scene-relative time the
 * caption is on screen, cropped to the region the caption occupies. No glyphs,
 * no DOM, no browser — and it is deterministic, which the golden harness needs.
 *
 * Worst case, not average. A caption is unreadable if *any* meaningful part of
 * its background fails, and averaging is exactly how a bright window behind dark
 * type disappears into an acceptable-looking mean.
 */
import { spawnSync } from 'node:child_process';
import { probe } from '../media/probe.js';
import type { SceneResolved } from '../schema/storyboard.js';
import type { StyleProfile } from '../schema/style.js';
import { fromRoot } from '../util/paths.js';
import { relativeLuminance, contrastRatio, parseHexColour } from '../util/colour.js';
import { scrimCss } from '../render/scrim-gradient.js';

/** WCAG 2.1: 3:1 for large text (>= 24px, or 18.66px bold). Captions are large. */
export const WCAG_AA_LARGE = 3.0;
/** 4.5:1 for body text. Recorded so a caller can be stricter deliberately. */
export const WCAG_AA_NORMAL = 4.5;

export interface ContrastSample {
  sceneId: string;
  /** Where in the frame the text sits, as a fraction of height. */
  band: 'lower-third' | 'center' | 'top-left';
  /** Relative luminance of the text colour, 0..1. */
  textLuminance: number;
  /** Darkest and brightest background luminance in the band, **after** the scrim. */
  backgroundMin: number;
  backgroundMax: number;
  /** Alpha of the scrim the template paints over this band, 0..1. */
  scrimAlpha: number;
  /** Worst contrast the text achieves anywhere in the band. */
  worstRatio: number;
  /** True when `worstRatio` clears the threshold it was measured against. */
  passes: boolean;
  threshold: number;
  /** Null when the scene has no background asset — nothing to measure against. */
  assetPath: string | null;
}

/* ─────────────── colour maths ─────────────── */

/*
 * Moved to `src/util/colour.ts` once `src/render/scrim.ts` needed the same
 * functions to *solve* for the alpha this module *grades*. Re-exported here so
 * every existing importer keeps working, and so there is exactly one definition
 * for the solver and the checker to share — two subtly different versions would
 * produce a pipeline that certifies its own mistakes.
 */
export { relativeLuminance, contrastRatio, parseHexColour };

/* ─────────────── sampling ─────────────── */

/**
 * Vertical extent of each caption anchor, as fractions of frame height.
 *
 * Generous rather than tight: a band narrower than the type would miss the
 * background beside a short caption, and the failure being hunted is a bright
 * region under *part* of a line.
 */
export const BANDS: Record<ContrastSample['band'], { y: number; h: number; x: number; w: number }> = {
  'lower-third': { y: 0.62, h: 0.24, x: 0.05, w: 0.90 },
  center: { y: 0.40, h: 0.20, x: 0.05, w: 0.90 },
  'top-left': { y: 0.08, h: 0.18, x: 0.05, w: 0.55 },
};

export interface BandStats {
  /** Raw luma, 0..255, before the scrim. */
  yMin: number;
  yMax: number;
  /**
   * 90th percentile, straight from `signalstats`. Recorded, not scored against.
   *
   * The workbook asks for the 90th percentile — but of a *text bbox expanded
   * 20%*, and this module cannot know a bbox without the DOM, which is the whole
   * reason it exists. Over the generous band it samples instead, the 90th
   * systematically under-protects: measured on `trailer-en`, the centre band
   * reads YHIGH 124 against YMAX 180, and solving on 124 asks for no scrim at
   * all on shots this grader fails at 2.96:1.
   *
   * So `yMax` is what both the grade and the solve use, and this is kept beside
   * it so that trade-off can be re-argued from a run's own numbers. See
   * `ScrimSolveInput.backgroundLuma` in `src/render/scrim.ts`.
   */
  yHigh: number;
}

/* ─────────────── the scrim ─────────────── */

/**
 * How much the scrim darkens the background at a given height.
 *
 * This is not a detail — it is the difference between a checker that is right
 * and one that cries wolf. Every media-bearing template paints a scrim between
 * the video and the type (each template's `styles.css`, via `--hf-scrim`), so
 * measuring the raw asset over-reports failure everywhere. A first version of
 * this module did exactly that and returned 0/11 on footage that is mostly fine.
 *
 * `fraction` is distance down the frame, 0 at the top. Returns the alpha of the
 * black overlay, 0..1.
 *
 * Only the two gradient shapes the style schema actually allows are parsed —
 * `type.scrim` (linear, bottom-weighted) and `layout.scrimRadial`
 * (centre-weighted). Anything unrecognised returns 0, which is the conservative
 * answer: it under-credits the scrim and so can only over-report a problem,
 * never hide one.
 */
export function scrimAlphaAt(css: string, fraction: number): number {
  const stops = parseStops(css);
  if (stops.length === 0) return 0;

  const radialCentre = /radial-gradient\(\s*circle at\s+[\d.]+%\s+([\d.]+)%/i.exec(css);
  let t: number;
  if (radialCentre?.[1]) {
    // Vertical distance from the centre, normalised. Ignores the horizontal
    // term, which only ever makes the real scrim darker than this estimate.
    const centre = Number(radialCentre[1]) / 100;
    t = Math.min(1, Math.abs(fraction - centre) / Math.max(centre, 1 - centre));
  } else {
    t = fraction;
  }
  return alphaAlongStops(stops, t);
}

interface GradientStop {
  /** Position along the gradient, 0..1. */
  at: number;
  alpha: number;
}

/**
 * Every colour stop in a gradient, as position and alpha.
 *
 * Generic rather than pattern-matched against a two-stop form, because
 * `src/render/scrim.ts` now emits a nine-stop eased ramp per shot: two stops
 * *are* a linear falloff, and a linear falloff across a large soft area is what
 * bands at 8-bit. A parser that only understood the old shape would silently
 * return 0 for every solved scrim — under-crediting it completely and reporting
 * failures that had already been fixed.
 *
 * `transparent` is accepted as alpha 0, which is how the profile's `type.scrim`
 * writes its first stop.
 *
 * **Any rgb triple, not just `0,0,0`.** The previous pattern required pure black
 * and `corporate-clean` scrims with `rgba(6,12,24,…)`, so both its gradients
 * fell through to "unrecognised" and were credited **zero** — every contrast
 * number measured under that profile was against the bare footage, reporting
 * failures the scrim had already fixed. The overlay is still *treated* as black
 * when compositing, which is a fair approximation at these colours (rgb(6,12,24)
 * is under 0.005 relative luminance) and errs toward under-crediting, never
 * toward hiding a real problem.
 */
function parseStops(css: string): GradientStop[] {
  const stops: GradientStop[] = [];
  const pattern = /(?:rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)|(transparent))\s+([\d.]+)%/gi;
  for (const match of css.matchAll(pattern)) {
    const alpha = match[2] ? 0 : Number(match[1]);
    stops.push({ at: Number(match[3]) / 100, alpha });
  }
  return stops.sort((a, b) => a.at - b.at);
}

/** Linear interpolation between the two stops bracketing `t`. */
function alphaAlongStops(stops: GradientStop[], t: number): number {
  const first = stops[0]!;
  const last = stops[stops.length - 1]!;
  if (t <= first.at) return first.alpha;
  if (t >= last.at) return last.alpha;

  for (let i = 1; i < stops.length; i++) {
    const previous = stops[i - 1]!;
    const current = stops[i]!;
    if (t <= current.at) {
      const span = current.at - previous.at;
      if (span <= 0) return current.alpha;
      const progress = (t - previous.at) / span;
      return previous.alpha + (current.alpha - previous.alpha) * progress;
    }
  }
  return last.alpha;
}

/**
 * Min and max luminance inside the band, read from the asset itself.
 *
 * Downscaled hard before measuring: a single blown pixel is not a legibility
 * problem, a blown region is, and averaging into a small grid is the cheapest
 * honest way to say so. `signalstats` reports YMIN/YMAX over the scaled plane.
 */
/**
 * Move a band from frame space into the source asset's own coordinates.
 *
 * `BANDS` describes where type sits **in the finished frame**. The measurement
 * happens on the **source clip**, and the two are not the same rectangle: media
 * is painted `object-fit: cover` (`src/compose/document.ts`), so an asset whose
 * shape differs from the frame's is scaled up and centre-cropped, and part of it
 * is never on screen.
 *
 * Today every fixture is 1920x1080 and every frame is 1920x1080, so the crop is
 * the identity and cropping the source by frame fractions happens to be right.
 * That is an accident of one aspect ratio, not a property of the code. In a
 * 1080x1920 portrait frame the same landscape clip shows only its middle third,
 * and the old arithmetic sampled ~90% of a width of which two thirds is off
 * screen — measuring pixels the viewer will never see.
 *
 * That would be a bad report. It is worse than that: `src/render/scrim.ts` calls
 * this same function to *solve the alpha it bakes into the composed HTML*, so a
 * wrong band ships a wrong scrim inside the artefact rather than only inside a
 * report.
 *
 * `null` frame means "measure the asset as-is", which is what a caller with no
 * frame in hand should get.
 */
export function bandInAssetSpace(
  box: { x: number; y: number; w: number; h: number },
  asset: { width: number; height: number } | null,
  frame: { width: number; height: number } | null,
): { x: number; y: number; w: number; h: number } {
  if (!asset || !frame || asset.width <= 0 || asset.height <= 0) return box;

  // `cover`: scale until both axes are filled, then centre. The visible slice of
  // the asset is whichever axis overflowed.
  const scale = Math.max(frame.width / asset.width, frame.height / asset.height);
  const visibleW = Math.min(1, frame.width / (scale * asset.width));
  const visibleH = Math.min(1, frame.height / (scale * asset.height));

  return {
    x: (1 - visibleW) / 2 + box.x * visibleW,
    y: (1 - visibleH) / 2 + box.y * visibleH,
    w: box.w * visibleW,
    h: box.h * visibleH,
  };
}

export function measureBand(
  assetPath: string,
  atSec: number,
  band: ContrastSample['band'],
  frame?: { width: number; height: number } | null,
): BandStats | null {
  let assetSize: { width: number; height: number } | null = null;
  if (frame) {
    try {
      const p = probe(assetPath);
      if (p.width && p.height) assetSize = { width: p.width, height: p.height };
    } catch {
      // Unmeasurable asset: fall back to frame fractions, which is what this
      // did before it knew about cover at all.
      assetSize = null;
    }
  }

  const box = bandInAssetSpace(BANDS[band], assetSize, frame ?? null);
  const crop =
    `crop=iw*${box.w}:ih*${box.h}:iw*${box.x}:ih*${box.y},` +
    `scale=32:12,format=gray,signalstats,metadata=print`;

  const result = spawnSync(
    'ffmpeg',
    ['-v', 'info', '-ss', atSec.toFixed(3), '-i', assetPath,
     '-frames:v', '1', '-vf', crop, '-f', 'null', '-'],
    { encoding: 'utf-8', maxBuffer: 1 << 24 },
  );
  if (result.error || result.status !== 0) return null;

  const read = (key: string): number | null => {
    /*
     * `[0-9.eE+-]`, not `[0-9.]`, so an exponent survives.
     *
     * The keys read here - YMIN, YMAX, YHIGH - are integer luma and never
     * reach scientific notation today, so this is hardening rather than a
     * fix. It is worth doing because the identical pattern in `imagediff.ts`
     * cost months: `([0-9.]+)` stops at the `e` of `2.41127e-06` and returns
     * the right digits six orders of magnitude too large, in silence. A
     * `YAVG` read added here later would inherit that exactly.
     */
    const match = new RegExp(`lavfi\\.signalstats\\.${key}=([0-9.eE+-]+)`).exec(result.stderr ?? '');
    return match?.[1] ? Number(match[1]) : null;
  };
  const yMin = read('YMIN');
  const yMax = read('YMAX');
  if (yMin === null || yMax === null) return null;
  // `YHIGH` is signalstats' 90th percentile. Falling back to `yMax` keeps the
  // solve conservative if a future ffmpeg stops reporting it: a slightly too
  // dark scrim is a cosmetic problem, an unreadable caption is not.
  const yHigh = read('YHIGH') ?? yMax;

  // Raw luma. The scrim is applied by the caller, which is the only place that
  // knows which of the two gradients this template paints.
  return { yMin, yMax, yHigh };
}

/** Which band a scene's text occupies, from its slots. */
export function bandFor(scene: SceneResolved): ContrastSample['band'] {
  const position = (scene.slots as Record<string, unknown>)['captionPosition'];
  if (position === 'center' || position === 'top-left' || position === 'lower-third') {
    return position;
  }
  // stat-punch and title-card set their type in the middle of the frame;
  // outro-cta and split-focus sit low.
  return scene.template === 'stat-punch' || scene.template === 'title-card'
    ? 'center'
    : 'lower-third';
}

/** True when this scene actually puts text on screen worth measuring. */
export function hasText(scene: SceneResolved): boolean {
  const slots = scene.slots as Record<string, unknown>;
  return ['caption', 'title', 'headline', 'cta', 'tagline', 'subtitle', 'kicker'].some(
    key => typeof slots[key] === 'string' && (slots[key] as string).trim().length > 0,
  );
}

/**
 * Measures every text-bearing scene against its own background.
 *
 * @param settledOffsetSec How far into the scene to sample. Defaults to 0.95s,
 *   the same head margin `test/golden/golden.config.json` uses — for the same
 *   reason, that entrance tweens have not finished before it.
 */
export function measureContrast(
  scenes: SceneResolved[],
  style: StyleProfile,
  options: {
    threshold?: number;
    settledOffsetSec?: number;
    /**
     * The finished frame, so a band can be mapped through `object-fit: cover`
     * into the source's own coordinates. See `bandInAssetSpace`.
     *
     * Optional, and omitting it reproduces the old behaviour exactly — which is
     * correct only while the source and the frame share an aspect ratio.
     */
    frame?: { width: number; height: number } | null;
  } = {},
): ContrastSample[] {
  const threshold = options.threshold ?? WCAG_AA_LARGE;
  const settled = options.settledOffsetSec ?? 0.95;

  const { r, g, b } = parseHexColour(style.type.color);
  const textLuminance = relativeLuminance(r, g, b);

  const samples: ContrastSample[] = [];
  for (const scene of scenes) {
    if (!hasText(scene)) continue;

    const background =
      scene.assets.find(a => a.kind === 'footage') ?? scene.assets.find(a => a.kind === 'avatar');
    const band = bandFor(scene);

    if (!background) {
      // No footage: the template's own background is a flat brand plate, which
      // the DOM audit already handles correctly. Recorded, not scored.
      samples.push({
        sceneId: scene.id, band, textLuminance,
        backgroundMin: 0, backgroundMax: 0, scrimAlpha: 0,
        worstRatio: Number.POSITIVE_INFINITY, passes: true, threshold,
        assetPath: null,
      });
      continue;
    }

    // Clamp into the clip: a scene may be trimmed shorter than the head margin.
    const offset = Math.min(settled, Math.max(0, scene.durationSec - 0.1));
    const stats = measureBand(fromRoot(background.path), offset, band, options.frame ?? null);
    if (!stats) continue;

    /*
     * Apply the scrim the template actually paints, at the *least* darkened
     * edge of the band. `stat-punch` and `title-card` use the centre-weighted
     * radial; everything else uses the bottom-weighted linear one. Taking the
     * top edge is the worst case for legibility and keeps the estimate on the
     * conservative side without making it useless.
     */
    const box = BANDS[band];
    const radial = scene.template === 'stat-punch' || scene.template === 'title-card';

    /*
     * Grade the scrim that will actually be painted.
     *
     * When `solveScrims` has run, the shot carries its own alpha and the profile
     * gradient is not what the viewer sees — reading the profile here would
     * score every solved shot against the 0.06 centre alpha the solve exists to
     * replace, and report failures that had already been fixed. Falling back to
     * the profile keeps hand-written storyboards and any unsolved shot scored
     * exactly as before.
     */
    const solved = scene.scrimSolved;
    const css = solved
      ? scrimCss(radial ? 'radial' : 'linear', solved.alpha, solved.edgeAlpha)
      : radial ? style.canvas.scrimRadial : style.type.scrim;
    const alpha = Math.min(scrimAlphaAt(css, box.y), scrimAlphaAt(css, box.y + box.h));

    // Composite a black overlay in sRGB, then linearise. Doing it the other way
    // round darkens too much and would let real failures through.
    const composite = (y: number): number => {
      const v = y * (1 - alpha);
      return relativeLuminance(v, v, v);
    };
    const backgroundMin = composite(stats.yMin);
    const backgroundMax = composite(stats.yMax);

    const worstRatio = Math.min(
      contrastRatio(textLuminance, backgroundMin),
      contrastRatio(textLuminance, backgroundMax),
    );

    samples.push({
      sceneId: scene.id, band, textLuminance,
      backgroundMin,
      backgroundMax,
      scrimAlpha: alpha,
      worstRatio,
      passes: worstRatio >= threshold,
      threshold,
      assetPath: background.path,
    });
  }
  return samples;
}

export function formatContrastSample(sample: ContrastSample): string {
  if (sample.assetPath === null) {
    return `${sample.sceneId.padEnd(4)} ${sample.band.padEnd(12)} no background asset — not scored`;
  }
  const verdict = sample.passes ? 'ok  ' : 'FAIL';
  return (
    `${sample.sceneId.padEnd(4)} ${sample.band.padEnd(12)} ` +
    `${verdict} ${sample.worstRatio.toFixed(2)}:1 (wants ${sample.threshold}:1) · ` +
    `scrim ${(sample.scrimAlpha * 100).toFixed(0).padStart(2)}% · ` +
    `bg luma ${sample.backgroundMin.toFixed(3)}–${sample.backgroundMax.toFixed(3)}`
  );
}
