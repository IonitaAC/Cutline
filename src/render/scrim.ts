/**
 * The scrim alpha, solved from the frame instead of guessed in a profile.
 *
 * ## The number this replaces
 *
 * `canvas.scrimRadial` carried a fixed centre alpha of **0.06** in every profile
 * — and the centre is exactly where `stat-punch` and `title-card` put their
 * type. Measured 7 August over real LTX footage:
 *
 *     s3 center       FAIL 1.83:1 (wants 3:1) · scrim  6%
 *     s5 center       FAIL 2.05:1 (wants 3:1) · scrim  6%
 *     s4 lower-third  ok   3.28:1 (wants 3:1) · scrim 31%
 *
 * Every failure was the centre band at 6%; the only pass was the lower third
 * running on `type.scrim` at 31%. The same shape shows up over the mock colour
 * cards, so this was never a real-footage-only problem — 3/13 passing on
 * `trailer-en`, ten failures, all of them `center`.
 *
 * `README.md` left the number uncalibrated on purpose, because tuning a constant
 * until the check goes green is the exact failure it criticises in a rubric that
 * measures nothing. The workbook's answer is not a better constant: **the alpha
 * is not a constant at all.** It is solved, per shot, from the pixels the type
 * actually sits on.
 *
 * ## Two phases, and where the line is
 *
 * The storyboard emits *intent* — `scrim: { targetContrast: 4.5, shape }`
 * (`src/schema/edl.ts`, landed unread at Gate 1 amendment A6). It cannot emit a
 * number: at plan time there is no frame to measure. The renderer solves the
 * actual alpha once the asset exists. Storyboard never picks a number it cannot
 * justify; renderer never invents a design decision.
 *
 * ## Why the solve runs at compose time and not in the browser
 *
 * "The renderer solves it when the frame exists" reads like a browser-time job.
 * It must not be one. Composed HTML has to be **byte-identical across runs** or
 * golden frames mean nothing, and `src/qa/contrast.ts` already established the
 * other half: measuring the *composed frame* is circular, because the white
 * glyphs are in the band and dominate it.
 *
 * Both problems vanish by reading the source asset. It is a fixed,
 * content-addressed file on disk, so the solve is a pure function of the
 * resolved storyboard — deterministic, cacheable by `assetId`, and measuring
 * background only, with no glyphs in it.
 *
 * ## Target 4.5, not 3.0
 *
 * WCAG would allow 3:1 for large text and these captions are large. The workbook
 * holds 4.5 anyway, and gives the reason: video moves, and H.264 eats local
 * contrast. A still frame that passes at 3:1 does not survive the encoder.
 */
import { FRAME_SIZE, type SceneResolved, type StoryboardResolved } from '../schema/storyboard.js';
import type { ScrimSolved } from '../schema/edl.js';
import type { StyleProfile } from '../schema/style.js';
import { BANDS, bandFor, hasText, measureBand, scrimAlphaAt } from '../qa/contrast.js';
import { fromRoot } from '../util/paths.js';
import { scrimCss } from './scrim-gradient.js';
import {
  contrastRatio,
  delinearise,
  greyLuminance,
  parseHexColour,
  relativeLuminance,
} from '../util/colour.js';

/**
 * Above this the scrim stops being a scrim and becomes a grey card over the
 * footage. The workbook is explicit that hitting the ceiling is a *finding*, not
 * something to clamp quietly and move on from: "that's not a scrim problem, the
 * plate is too bright for white text. Raise a violation and let the reviewer
 * flip to dark text or reposition."
 */
export const MAX_SCRIM_ALPHA = 0.75;

/**
 * Used when there is nothing to measure — no background asset, or ffmpeg could
 * not read a frame. Deliberately mid-range rather than 0: an unmeasured shot
 * should look like a normal shot, not like the 0.06 that caused this work.
 */
export const FALLBACK_SCRIM_ALPHA = 0.45;

/**
 * "Typical solved values land between 0.35 and 0.60. That's your sanity check
 * that the pipeline is working." — the workbook.
 *
 * Not a clamp, and **not symmetric in what it implies.** The band describes a
 * bright photographic plate, which is the case that motivated the whole solve.
 * A shot that solves *above* it is heading for the ceiling and is a real
 * finding. A shot that solves *below* it — often at exactly 0 — is usually just
 * a dark plate that needs no help: measured on `fixture-ltx`, lower thirds read
 * yMax 68 and already clear 9.7:1 bare. Treating those as anomalies would make
 * the check noise, and noise gets ignored.
 */
export const PLAUSIBLE_ALPHA_RANGE = { min: 0.35, max: 0.6 } as const;

export interface ScrimSolveInput {
  /**
   * Brightest luma of the background under the type, 0..255, before any scrim.
   *
   * ## Which statistic, and why not literally the workbook's
   *
   * The workbook says: "Take the text bbox, expand ~20%, sample the region under
   * it. Use the 90th percentile luminance, not the mean." The second half of
   * that sentence is an argument against the *mean* — bright pixels kill
   * legibility and a mean hides them behind the dark ones — and it is right.
   *
   * The first half is the part this pipeline cannot do. A text bbox needs the
   * DOM, and `src/qa/contrast.ts` exists precisely because the DOM cannot answer
   * questions about a `<video>`'s pixels. So the sample is a generous *band*
   * instead — 90% of frame width, ~20% of height — and over a region that large
   * the 90th percentile stops meaning what it means over a tight bbox. Measured
   * on `trailer-en`: the centre band reads YHIGH 124 against YMAX 180, and
   * solving on 124 produced **alpha 0.04** — no scrim at all, on shots the
   * grader was failing at 2.96:1.
   *
   * `yMax` is already a regional statistic, not a hot pixel: `measureBand`
   * downscales to a 32×12 grid first, so every cell is an area average and the
   * maximum is the brightest *region*. That is the thing a caption has to
   * survive. It also makes the solver and the grader optimise the same number —
   * `measureContrast` scores worst-case against `yMax`, and a solver aiming at a
   * different statistic than its grader would ship shots that fail by
   * construction.
   *
   * The check that this is the right call is the workbook's own: solved values
   * should land between 0.35 and 0.60. On `yMax` they do — 0.34 over the mock
   * cards, 0.44 over real LTX footage. On the 90th percentile they do not.
   */
  backgroundLuma: number;
  /** Relative luminance of the text colour, linear light 0..1. */
  textLuminance: number;
  /** From the storyboard's `ScrimIntent`. 4.5 unless a scene says otherwise. */
  targetContrast: number;
}

export interface ScrimSolve {
  /** What the solve asked for, before clamping. Can exceed 1 or go negative. */
  wantedAlpha: number;
  /** What will actually be painted: `wantedAlpha` clamped to [0, MAX]. */
  alpha: number;
  /** The contrast ratio `alpha` actually achieves. */
  achievedContrast: number;
  /** True when `wantedAlpha` exceeded the ceiling — the reviewer's problem. */
  overCeiling: boolean;
  /**
   * True when darkening cannot help at all, because the text is darker than the
   * background it needs to separate from. A scrim makes dark-on-dark *worse*;
   * the fix is lighter type or a different position, and saying so beats
   * painting an alpha that quietly degrades the shot.
   */
  impossible: boolean;
}

/**
 * Solve for the alpha of a black overlay that lifts contrast to the target.
 *
 * Closed form rather than a search, which is worth a line of explanation.
 * Compositing black at alpha `a` over an sRGB grey `y` gives `y·(1−a)` — browsers
 * composite in sRGB, so that part is display-space. WCAG contrast is defined on
 * *linear* luminance, which is where the workbook's "do the whole solve in
 * linear" applies: the ratio is evaluated after `linearise`, never on the raw
 * 0..255 values. Getting that backwards is what makes an alpha "come out
 * consistently too low".
 *
 * For a neutral overlay the background is grey, so its relative luminance is
 * just `linearise(y·(1−a))`. Invert:
 *
 *     wanted L_bg  = (L_text + 0.05) / target − 0.05
 *     y·(1−a)      = delinearise(L_bg)
 *     a            = 1 − delinearise(L_bg) / y
 */
export function solveScrimAlpha(input: ScrimSolveInput): ScrimSolve {
  const { backgroundLuma, textLuminance, targetContrast } = input;

  const achieved = (alpha: number): number =>
    contrastRatio(textLuminance, greyLuminance(backgroundLuma * (1 - alpha)));

  // A black background cannot be darkened into more contrast, and dividing by it
  // would not be meaningful either. Already at maximum separation or already
  // hopeless; either way the answer is "no scrim".
  if (backgroundLuma <= 0) {
    return {
      wantedAlpha: 0,
      alpha: 0,
      achievedContrast: achieved(0),
      overCeiling: false,
      impossible: contrastRatio(textLuminance, greyLuminance(0)) < targetContrast,
    };
  }

  const wantedBackgroundLuminance = (textLuminance + 0.05) / targetContrast - 0.05;

  // Dark text: the background has to get *brighter* to separate, and a black
  // scrim only ever moves it the other way. Report rather than paint.
  if (wantedBackgroundLuminance < 0) {
    return {
      wantedAlpha: Number.NaN,
      alpha: 0,
      achievedContrast: achieved(0),
      overCeiling: false,
      impossible: true,
    };
  }

  const wantedAlpha = 1 - delinearise(wantedBackgroundLuminance) / backgroundLuma;
  const alpha = Math.max(0, Math.min(MAX_SCRIM_ALPHA, wantedAlpha));

  return {
    wantedAlpha,
    alpha,
    achievedContrast: achieved(alpha),
    overCeiling: wantedAlpha > MAX_SCRIM_ALPHA,
    impossible: false,
  };
}

/** Text luminance for a profile's type colour, in linear light. */
export function textLuminanceOf(hexColour: string): number {
  const { r, g, b } = parseHexColour(hexColour);
  return relativeLuminance(r, g, b);
}

export { scrimCss, scrimAlphaAtDistance } from './scrim-gradient.js';

/* ─────────────── the pass ─────────────── */

/**
 * Templates whose type sits in the middle of the frame and so paint the
 * centre-weighted radial. Kept in step with the same split in
 * `src/qa/contrast.ts`, which grades what this paints.
 */
function shapeFor(scene: SceneResolved): 'radial' | 'linear' {
  return scene.template === 'stat-punch' || scene.template === 'title-card' ? 'radial' : 'linear';
}

/**
 * Sample offset into the shot, matching `measureContrast` and the golden
 * harness: far enough in that entrance tweens have settled.
 */
const SETTLED_OFFSET_SEC = 0.95;

export interface ScrimPassResult {
  storyboard: StoryboardResolved;
  warnings: string[];
  /** One line per solved shot, for the run report. */
  solved: { sceneId: string; solve: ScrimSolved }[];
}

/**
 * Solve every text-bearing shot's scrim against its own background.
 *
 * Runs **between retime and compose** — the one seam where reading pixels is
 * legitimate. Retime must stay a pure function of its inputs (see the note on
 * `audioEvents` in `src/retime/retime.ts`) and the composer says in its header
 * that it never touches the filesystem; both stay true because this writes its
 * answer onto the storyboard and the composer merely reads it.
 *
 * Results are memoised on `assetId` + band + shape. `assetId` is the sha256 of
 * the generation request, so two shots drawing the same clip into the same band
 * genuinely have the same background and the second costs nothing — which is
 * what keeps a 67-shot Tier D piece from paying for 67 ffmpeg invocations.
 */
export function solveScrims(
  sb: StoryboardResolved,
  style: StyleProfile,
): ScrimPassResult {
  const textLuminance = textLuminanceOf(style.type.color);
  const warnings: string[] = [];
  const solved: { sceneId: string; solve: ScrimSolved }[] = [];
  const memo = new Map<string, ScrimSolved | null>();

  /*
   * The finished frame, so each band is measured where the viewer will see it.
   *
   * Media is painted `object-fit: cover`, so a source whose shape differs from
   * the frame's is centre-cropped and part of it never appears. Without this the
   * solve reads pixels that are off screen and bakes the resulting alpha into the
   * HTML — see `bandInAssetSpace`. It is the identity while both are 16:9, which
   * is why nothing had noticed.
   */
  const frame = FRAME_SIZE[sb.meta.aspect];

  const scenes = sb.scenes.map((scene): SceneResolved => {
    if (!hasText(scene)) return scene;

    const background =
      scene.assets.find(a => a.kind === 'footage') ?? scene.assets.find(a => a.kind === 'avatar');
    // No footage means the template's own flat brand plate is the background,
    // and a profile gradient over a known colour is already correct. Leaving
    // `scrimSolved` null is how the composer is told to use the profile's.
    if (!background) return scene;

    const band = bandFor(scene);
    const shape = shapeFor(scene);
    const key = `${background.assetId}|${band}|${shape}|${scene.scrim.targetContrast}`;

    let solve = memo.get(key);
    if (solve === undefined) {
      solve = solveOne(scene, background.path, band, shape, textLuminance, style, warnings, frame);
      memo.set(key, solve);
    }
    if (!solve) return scene;

    solved.push({ sceneId: scene.id, solve });
    return { ...scene, scrimSolved: solve };
  });

  return { storyboard: { ...sb, scenes }, warnings, solved };
}

function solveOne(
  scene: SceneResolved,
  assetPath: string,
  band: keyof typeof BANDS,
  shape: 'radial' | 'linear',
  textLuminance: number,
  style: StyleProfile,
  warnings: string[],
  frame: { width: number; height: number },
): ScrimSolved | null {
  // Clamp into the clip: a shot may be trimmed shorter than the head margin.
  const offset = Math.min(SETTLED_OFFSET_SEC, Math.max(0, scene.durationSec - 0.1));
  const stats = measureBand(fromRoot(assetPath), offset, band, frame);
  if (!stats) {
    warnings.push(
      `${scene.id}: could not read a frame from ${assetPath} to solve its scrim; ` +
      `falling back to the profile gradient.`,
    );
    return null;
  }

  // `yMax` over the 32x12 grid, not `yHigh` — see `ScrimSolveInput.backgroundLuma`
  // for the measurement that settled it. `yHigh` is recorded alongside so the
  // decision stays arguable from the run's own data rather than from this note.
  const solve = solveScrimAlpha({
    backgroundLuma: stats.yMax,
    textLuminance,
    targetContrast: scene.scrim.targetContrast,
  });

  if (solve.impossible) {
    warnings.push(
      `${scene.id}: text colour ${style.type.color} is darker than its background, so no scrim ` +
      `can reach ${scene.scrim.targetContrast}:1 — this one needs lighter type or a different ` +
      `position, not more alpha.`,
    );
  } else if (solve.overCeiling) {
    warnings.push(
      `${scene.id}: the plate is too bright for this type — the solve wanted ` +
      `${solve.wantedAlpha.toFixed(2)} alpha, over the ${MAX_SCRIM_ALPHA} ceiling, and lands at ` +
      `${solve.achievedContrast.toFixed(2)}:1 against ${scene.scrim.targetContrast}:1. ` +
      `Flip to dark text or reposition (workbook: "that's not a scrim problem").`,
    );
  }

  /*
   * The edge alpha stays the profile's. The solve is about the region under the
   * type, which is the centre of the radial and the foot of the linear; the far
   * edge is a look decision the profile is entitled to keep, and overriding it
   * would quietly restyle every shot rather than fix a legibility bug.
   */
  const profileCss = shape === 'radial' ? style.canvas.scrimRadial : style.type.scrim;
  const edgeAlpha = scrimAlphaAt(profileCss, shape === 'radial' ? 1 : 1);

  return {
    alpha: Number(solve.alpha.toFixed(4)),
    wantedAlpha: Number.isFinite(solve.wantedAlpha) ? Number(solve.wantedAlpha.toFixed(4)) : -1,
    edgeAlpha: Number(Math.max(solve.alpha, edgeAlpha).toFixed(4)),
    backgroundLuma: stats.yMax,
    backgroundLuma90: stats.yHigh,
    achievedContrast: Number(solve.achievedContrast.toFixed(3)),
    overCeiling: solve.overCeiling,
    impossible: solve.impossible,
  };
}

/**
 * The CSS a scene's scrim variable should carry, or null to use the profile's.
 *
 * Called by the composer, which is why it takes only the scene: everything it
 * needs was measured and stored upstream.
 */
export function solvedScrimCss(scene: SceneResolved): { variable: string; css: string } | null {
  const solve = scene.scrimSolved;
  if (!solve) return null;
  const shape = shapeFor(scene);
  return {
    variable: shape === 'radial' ? '--hf-scrim-radial' : '--hf-scrim',
    css: scrimCss(shape, solve.alpha, solve.edgeAlpha),
  };
}
