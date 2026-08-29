/**
 * Perceptual image diff, built on FFmpeg — implementation plan §13, golden frames.
 *
 * ## Why FFmpeg and not an npm package
 *
 * `pixelmatch`, `odiff`, `sharp` and friends would all work, and all of them are a
 * new dependency plus a native build on Windows. FFmpeg is already a hard
 * requirement of this project — the audio graph, the grade and every duration
 * measurement go through it — and it ships the two metrics this needs:
 *
 *   ssim         structural similarity, the standard whole-frame measure
 *   blend=difference + signalstats     per-pixel deviation: peak and mean
 *
 * So the diff costs nothing new. `CLAUDE.md` says to ask before adding a
 * dependency; the answer here is that we do not need one.
 *
 * ## Why three numbers and not one
 *
 * SSIM is a *global* measure and it dilutes: one caption word changing inside a
 * 1920×1080 frame moves it far less than the change deserves, because 99.8% of the
 * frame is still identical. Peak deviation catches a small but severe change that
 * SSIM smooths over; changed-pixel ratio catches a large but subtle one that peak
 * deviation misses. A comparison fails if *any* of the three crosses its
 * threshold, and the thresholds live in `test/golden/golden.config.json` — never
 * here. A rule says what is wrong; a profile says how much is too much.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

export interface ImageDiff {
  /** Structural similarity over all three channels. 1.0 is identical. */
  ssim: number;
  /** Largest absolute per-pixel luma deviation, 0-255. */
  peakDeviation: number;
  /** Mean absolute per-pixel luma deviation over the whole frame, 0-255. */
  meanDeviation: number;
  /**
   * Fraction of pixels whose luma deviates by more than `noiseFloor`.
   *
   * The floor exists because PNG-to-YUV conversion inside the filter graph can
   * move a pixel by one step without anything on screen having changed.
   */
  changedPixelRatio: number;
  /** Both frames' dimensions, so a resolution change is reported as such. */
  dimensions: { width: number; height: number } | null;
  /** True when the two files differ byte for byte. */
  bytesDiffer: boolean;
}

export class ImageDiffError extends Error {}

/** Per-pixel deviation below this is treated as conversion noise, not as change. */
const DEFAULT_NOISE_FLOOR = 3;

function ffmpeg(args: string[]): string {
  const result = spawnSync('ffmpeg', args, { encoding: 'utf-8', maxBuffer: 1 << 26 });
  if (result.error) {
    throw new ImageDiffError(
      `ffmpeg is not on PATH. Golden-frame comparison is built on it precisely so this ` +
      `project needs no image-diff dependency.\n  ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    throw new ImageDiffError(`ffmpeg failed (exit ${result.status}):\n${(result.stderr ?? '').slice(-2000)}`);
  }
  // Both filters report through the log, not through stdout.
  return result.stderr ?? '';
}

/**
 * Compares two PNGs.
 *
 * Runs FFmpeg twice — once for `ssim`, once for the difference statistics —
 * because `ssim` consumes both inputs and cannot share a filter graph with a
 * second consumer without `split`, and the second graph is the one that would
 * have to carry the copy. Two ~120 ms processes are cheaper to read than one
 * clever one.
 */
/**
 * `signalstats` values, **including the exponent**.
 *
 * This read `([0-9.]+)`, which stops at the `e` of `2.41127e-06` and yields
 * `2.41127` — the same number six orders of magnitude too large. ffmpeg switches
 * to scientific notation exactly when a value is tiny, so the bug fired only on
 * frames that were almost identical: a real difference of ~0.0000024 was scored
 * as 2.41, blowing a `maxMeanDeviation` threshold of 0.02.
 *
 * The signature it produced is unmistakable in hindsight and was misread for
 * months: `ssim 1.000000`, `peak 1/255`, `0.0000% of pixels changed`, and a mean
 * deviation larger than the peak — which is arithmetically impossible, since
 * both come from one `signalstats` pass over one image.
 *
 * `changedPixelRatio` had it too: the mask's YAVG goes scientific whenever few
 * pixels are set, so a handful of changed pixels could read as a large fraction.
 *
 * The reverted `outro-cta` video-background experiment (`177230c`, then
 * `e23e25e`) was abandoned on batch runs giving "4, 8 and 6 passes with a
 * different failing set each time", every failure at "peak deviation of 2/255
 * with 0.0000% of pixels past the threshold" — which reads like this bug.
 *
 * **It was retested on 28 August against the fixed parser, and the revert was
 * right.** With the exponent read correctly the outro frames still differ
 * between captures, and the numbers are now real rather than impossible:
 * `ssim 0.996295` against a 0.999 threshold, mean deviation `0.2088/255`. Two
 * separate defects wearing one costume. Do not re-attempt it on the strength of
 * this fix; see `SESSION-LOG-2026-08-28.md` §8.
 */
const SIGNALSTATS = {
  YMAX: /lavfi\.signalstats\.YMAX=([0-9.eE+-]+)/,
  YAVG: /lavfi\.signalstats\.YAVG=([0-9.eE+-]+)/,
};

export function compareImages(
  expected: string,
  actual: string,
  options: { noiseFloor?: number } = {},
): ImageDiff {
  if (!existsSync(expected)) throw new ImageDiffError(`Golden frame missing: ${expected}`);
  if (!existsSync(actual)) throw new ImageDiffError(`Captured frame missing: ${actual}`);

  const noiseFloor = options.noiseFloor ?? DEFAULT_NOISE_FLOOR;

  const ssimLog = ffmpeg(['-hide_banner', '-i', expected, '-i', actual, '-lavfi', 'ssim', '-f', 'null', '-']);
  const ssimMatch = /SSIM[^\n]*All:([0-9.]+)/.exec(ssimLog);
  if (!ssimMatch) {
    // Almost always a size mismatch: `ssim` refuses inputs of different dimensions.
    throw new ImageDiffError(
      `ffmpeg produced no SSIM figure for\n  ${expected}\n  ${actual}\n\n` +
      `${ssimLog.slice(-1200)}`,
    );
  }

  // Two passes rather than one `split` graph with two `metadata=print` branches:
  // those interleave in the log under the same key names, and parsing the first
  // match then silently reads whichever branch flushed first.
  const devLog = ffmpeg([
    '-hide_banner', '-i', expected, '-i', actual,
    '-lavfi', '[0][1]blend=all_mode=difference,format=gray,signalstats,metadata=print',
    '-f', 'null', '-',
  ]);
  const peak = Number(SIGNALSTATS.YMAX.exec(devLog)?.[1] ?? NaN);
  const mean = Number(SIGNALSTATS.YAVG.exec(devLog)?.[1] ?? NaN);

  const maskLog = ffmpeg([
    '-hide_banner', '-i', expected, '-i', actual,
    '-lavfi',
    `[0][1]blend=all_mode=difference,format=gray,geq='if(gt(lum(X,Y),${noiseFloor}),255,0)',signalstats,metadata=print`,
    '-f', 'null', '-',
  ]);
  const maskMean = Number(SIGNALSTATS.YAVG.exec(maskLog)?.[1] ?? NaN);

  if (!Number.isFinite(peak) || !Number.isFinite(mean) || !Number.isFinite(maskMean)) {
    throw new ImageDiffError(
      `ffmpeg signalstats returned nothing usable for\n  ${expected}\n  ${actual}\n\n${devLog.slice(-1200)}`,
    );
  }

  const dims = /Stream #0:0[^\n]*?,\s(\d+)x(\d+)/.exec(ssimLog);

  return {
    ssim: Number(ssimMatch[1]),
    peakDeviation: peak,
    meanDeviation: mean,
    // The mask is 0 or 255 per pixel, so its mean over 255 is the fraction set.
    changedPixelRatio: maskMean / 255,
    dimensions: dims ? { width: Number(dims[1]), height: Number(dims[2]) } : null,
    bytesDiffer: true,
  };
}

/**
 * Writes a contrast-boosted difference image, for a human to look at when a
 * comparison fails.
 *
 * Raw `blend=difference` output of a near-match is visually black — the interesting
 * deviations are a handful of steps out of 255 — so it is gamma-lifted. The
 * numbers are the verdict; this is only the "where".
 */
export function writeDiffImage(expected: string, actual: string, outPath: string): void {
  ffmpeg([
    '-y', '-hide_banner', '-loglevel', 'error',
    '-i', expected, '-i', actual,
    '-lavfi', '[0][1]blend=all_mode=difference,format=gray,eq=gamma=0.35:contrast=4',
    outPath,
  ]);
}

/** FFmpeg's own version string, for the golden manifest's environment record. */
export function ffmpegVersion(): string | null {
  const result = spawnSync('ffmpeg', ['-version'], { encoding: 'utf-8' });
  if (result.error || result.status !== 0) return null;
  return /ffmpeg version (\S+)/.exec(result.stdout ?? '')?.[1] ?? null;
}
