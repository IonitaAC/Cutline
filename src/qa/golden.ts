/**
 * The golden-frame store — implementation plan §13.
 *
 * "Render frames at fixed timestamps for each eval prompt, perceptual-diff against
 * approved PNGs in `test/golden/`, fail on drift above threshold. Approve new
 * goldens explicitly with `scripts/golden.ts --approve`."
 *
 * This module owns three things: which timestamps to sample, what a stored golden
 * set looks like on disk, and what counts as drift. The CLI in `scripts/golden.ts`
 * owns composing, capturing and printing.
 *
 * ══════════════════════════════════════════════════════════════════════════════
 * Timestamps: the only interesting decision in the file
 * ══════════════════════════════════════════════════════════════════════════════
 *
 * The choice is between fixed absolute timestamps (detect timing drift, brittle
 * within a frame of a scene boundary) and scene-relative ones (robust, blind to
 * timing drift). Both halves of that trade turned out to be measurable rather than
 * arguable, so here are the measurements.
 *
 * **Capturing inside a tween is not reproducible, and that is the real brittleness.**
 * Six `hyperframes snapshot` runs over the same unchanged `index.html`
 * (`trailer-ro` v10):
 *
 *   t = 7.000s   two distinct results across runs, SSIM 0.996327 between them,
 *                peak deviation 70/255, 0.185% of pixels moved, all of it inside a
 *                316×39 box — one caption line.
 *   everything else   byte-identical, SSIM exactly 1.000000.
 *
 * 7.000s is 0.226s into `s6`, whose caption entry tween runs from +0.18s for 0.45s
 * (`templates/broll-caption/render.ts`). The frame was caught mid-animation. Seven
 * timestamps chosen to sit *outside* every entry and exit tween were then captured
 * three more times: 21 frame pairs, all byte-identical.
 *
 * So the rule is not "avoid scene boundaries", it is **avoid tweens**. Each scene
 * has a settled window
 *
 *      [ start + headMarginSec , start + durationSec - tailMarginSec ]
 *
 * and a scene whose window is empty — every `stat-punch` in `rapid-trailer`, which
 * is ~1.0s long — is simply not a place a golden frame can live. Saying so is
 * better than sampling it and blaming the harness later.
 *
 * **What is stored is still an absolute number.** The window midpoint is computed
 * once, at approval, and frozen into the manifest as a plain timestamp. Checks
 * re-capture at that exact second. So timing drift is still detected — and Phase 5
 * proved timing drift is real: one caption edit moved 12 of 20 scene boundaries by
 * up to a beat.
 *
 * **And the manifest records which scene was on screen.** When a boundary crosses a
 * golden timestamp, the checker can say
 *
 *      scene at 7.955s changed: s6 broll-caption → s7 stat-punch
 *
 * instead of "SSIM 0.71". The first sentence tells you the retime pass moved; the
 * second tells you to go and find out. That is the whole reason the scene id is in
 * the manifest.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { StoryboardResolved } from '../schema/storyboard.js';
import { fromRoot } from '../util/paths.js';
import { parseOrThrow } from '../util/zod.js';
import { GoldenEnvironment } from './environment.js';
import type { ImageDiff } from './imagediff.js';
import { toMillisecondPrecision } from './frames.js';

/* ═══════════════════ configuration ═══════════════════ */

const CONFIG_VERSION = 1;

/**
 * Thresholds live here and nowhere else.
 *
 * The project holds this line hard in `src/lint/` and in `styles/*.json`: a rule
 * says *what* is wrong, a profile says *how much* is too much. A golden threshold
 * inlined at the call site is the same mistake — the number would then be
 * unarguable without a code change, and these numbers exist precisely to be
 * argued with as the pipeline changes.
 */
export const GoldenConfig = z.looseObject({
  configVersion: z.literal(CONFIG_VERSION),
  /** Cases sampled when neither --case nor --all is given. */
  defaultCases: z.array(z.string().min(1)).min(1),
  capture: z.object({
    /** Ms HyperFrames waits for the runtime to settle before the first seek. */
    timeoutMs: z.number().int().positive(),
    /** Clear of every template's entry tween. See the header. */
    headMarginSec: z.number().nonnegative(),
    /** Clear of every template's exit tween. */
    tailMarginSec: z.number().nonnegative(),
    /** Upper bound on frames per case: each one costs ~0.5s of Chrome. */
    maxFramesPerCase: z.number().int().positive(),
  }),
  thresholds: z.object({
    /** Structural similarity, whole frame. Below this is drift. */
    minSsim: z.number().min(0).max(1),
    /** Largest per-pixel luma deviation, 0-255. Above this is drift. */
    maxPeakDeviation: z.number().min(0).max(255),
    /** Mean per-pixel luma deviation, 0-255. Above this is drift. */
    maxMeanDeviation: z.number().min(0).max(255),
    /** Fraction of pixels deviating by more than `noiseFloor`. Above this is drift. */
    maxChangedPixelRatio: z.number().min(0).max(1),
    /** Per-pixel deviation treated as PNG→YUV conversion noise rather than change. */
    noiseFloor: z.number().int().min(0).max(255),
  }),
});
export type GoldenConfig = z.infer<typeof GoldenConfig>;

export const goldenRoot = (): string => fromRoot('test', 'golden');
export const configPath = (): string => path.join(goldenRoot(), 'golden.config.json');

export function loadGoldenConfig(): GoldenConfig {
  const file = configPath();
  if (!fs.existsSync(file)) {
    throw new Error(
      `Golden configuration missing: ${path.relative(fromRoot('.'), file)}\n` +
      'It holds the drift thresholds. Without it there is no answer to "how much is too much", ' +
      'and defaulting to one silently in code is exactly what this file exists to prevent.',
    );
  }
  return parseOrThrow(GoldenConfig, JSON.parse(fs.readFileSync(file, 'utf-8')), 'test/golden/golden.config.json');
}

/* ═══════════════════ manifest ═══════════════════ */

const MANIFEST_VERSION = 1;

export const GoldenFrame = z.object({
  index: z.number().int().nonnegative(),
  /** Absolute, frozen at approval, in seconds to millisecond precision. */
  timeSec: z.number().nonnegative(),
  file: z.string().min(1),
  sha256: z.string().length(64),
  /** What was on screen when this was approved — the diagnostic, see the header. */
  scene: z.object({
    id: z.string().min(1),
    template: z.string().min(1),
    startSec: z.number().nonnegative(),
    durationSec: z.number().positive(),
    /** How far into the scene the sample sits. Recorded so a moved scene is legible. */
    offsetSec: z.number().nonnegative(),
    /** The settled window this timestamp was the midpoint of. */
    windowSec: z.tuple([z.number(), z.number()]),
  }),
});
export type GoldenFrame = z.infer<typeof GoldenFrame>;

export const GoldenManifest = z.object({
  manifestVersion: z.literal(MANIFEST_VERSION),
  caseId: z.string().min(1),
  approvedAt: z.string().min(1),
  /** user@host. Approval is a human act and the record says who. */
  approvedBy: z.string().min(1),
  approvedWith: z.string().min(1),
  /**
   * What the goldens were approved *against*.
   *
   * The two hashes are the point. A golden set whose `index.html` hash no longer
   * matches is not necessarily wrong — that is what the pixel diff is for — but a
   * failing diff plus an unchanged composition hash means the *renderer* moved,
   * while a failing diff with a changed hash means the *composition* moved. Those
   * are two different bugs and two different owners.
   */
  source: z.object({
    runId: z.string().min(1),
    version: z.number().int().positive(),
    prompt: z.string().min(1),
    styleProfile: z.string().min(1),
    language: z.string().min(1),
    targetDurationSec: z.number().positive(),
    musicBedId: z.string().nullable(),
    totalDurationSec: z.number().positive(),
    sceneCount: z.number().int().positive(),
    storyboardSha256: z.string().length(64),
    compositionSha256: z.string().length(64),
  }),
  environment: GoldenEnvironment,
  thresholds: GoldenConfig.shape.thresholds,
  frames: z.array(GoldenFrame).min(1),
});
export type GoldenManifest = z.infer<typeof GoldenManifest>;

/**
 * Which adapter set the golden store being read or written belongs to.
 *
 * A frame captured over a mock colour card and a frame captured over real
 * footage are answers to different questions, so they cannot share a directory —
 * approving one would silently destroy the other. The mock set is the canonical
 * regression net (fast, deterministic, needs no media on disk) and keeps the
 * unprefixed path it has always had; every other provider gets its own subtree,
 * so both can be approved at once and `npm run golden` on mocks still catches a
 * renderer change on a machine where no fixtures have been baked.
 *
 * Module-level rather than threaded through twenty call sites, and set once by
 * `scripts/golden.ts` before it touches the store.
 */
let ACTIVE_PROVIDER = 'mock';

export function setGoldenProvider(providerId: string): void {
  ACTIVE_PROVIDER = providerId;
}

export function goldenProvider(): string {
  return ACTIVE_PROVIDER;
}

/** `@`-prefixed so a provider subtree can never collide with a case id. */
const providerRoot = (): string =>
  ACTIVE_PROVIDER === 'mock' ? goldenRoot() : path.join(goldenRoot(), `@${ACTIVE_PROVIDER}`);

export const caseDir = (caseId: string): string => path.join(providerRoot(), caseId);
export const manifestFile = (caseId: string): string => path.join(caseDir(caseId), 'manifest.json');
export const framesDir = (caseId: string): string => path.join(caseDir(caseId), 'frames');

export function hashFile(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function readGoldenManifest(caseId: string): GoldenManifest | null {
  const file = manifestFile(caseId);
  if (!fs.existsSync(file)) return null;
  return parseOrThrow(GoldenManifest, JSON.parse(fs.readFileSync(file, 'utf-8')), `test/golden/${caseId}/manifest.json`);
}

export function writeGoldenManifest(manifest: GoldenManifest): string {
  const file = manifestFile(manifest.caseId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
  return file;
}

export { approver } from './environment.js';

/** Every case with an approved golden set on disk, sorted. */
export function listApprovedCases(): string[] {
  const root = providerRoot();
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    // `@…` entries are other providers' subtrees, not cases of this one.
    .filter(e => e.isDirectory() && !e.name.startsWith('@') && fs.existsSync(manifestFile(e.name)))
    .map(e => e.name)
    .sort();
}

/* ═══════════════════ timestamp selection ═══════════════════ */

export interface SettledWindow {
  sceneId: string;
  template: string;
  startSec: number;
  durationSec: number;
  from: number;
  to: number;
  /** Midpoint, rounded to milliseconds. */
  at: number;
}

/**
 * Every scene wide enough to hold a frame clear of its own animation.
 *
 * Margins come from configuration, but the defaults are derived from the widest
 * tween schedules in `templates/`, measured by reading them rather than guessed:
 *
 *   entry   `split-focus` caption band and `outro-cta` CTA both start at +0.50s
 *           and run 0.45s, settling at +0.95s. `broll-caption` settles at +0.63s.
 *   exit    `broll-caption` starts its exit at `duration - 0.35s`; the hard-kill
 *           `tl.set` lands on the clip boundary itself.
 */
export function settledWindows(
  sb: StoryboardResolved,
  headMarginSec: number,
  tailMarginSec: number,
): SettledWindow[] {
  const windows: SettledWindow[] = [];
  for (const scene of sb.scenes) {
    const from = scene.startSec + headMarginSec;
    const to = scene.startSec + scene.durationSec - tailMarginSec;
    if (to <= from) continue;
    windows.push({
      sceneId: scene.id,
      template: scene.template,
      startSec: scene.startSec,
      durationSec: scene.durationSec,
      from,
      to,
      at: toMillisecondPrecision((from + to) / 2),
    });
  }
  return windows;
}

/**
 * Picks up to `maxFrames` windows spread evenly over the timeline.
 *
 * Even spread, not "the widest windows": a golden set that clusters in the calm
 * middle of a video would never notice an opener or an outro breaking, and those
 * are the two shots a reviewer looks at first.
 */
export function chooseSamples(windows: SettledWindow[], maxFrames: number): SettledWindow[] {
  if (windows.length <= maxFrames) return windows;
  const picked: SettledWindow[] = [];
  for (let i = 0; i < maxFrames; i++) {
    const index = Math.round((i * (windows.length - 1)) / (maxFrames - 1));
    const window = windows[index]!;
    if (!picked.includes(window)) picked.push(window);
  }
  return picked;
}

/** Which scene covers `timeSec`, on the half-open interval the edit loop already uses. */
export function sceneAt(sb: StoryboardResolved, timeSec: number): StoryboardResolved['scenes'][number] | null {
  return sb.scenes.find(s => timeSec >= s.startSec && timeSec < s.startSec + s.durationSec) ?? null;
}

/* ═══════════════════ baseline integrity ═══════════════════ */

/**
 * Is the approved baseline still the thing that was approved?
 *
 * The manifest records a SHA-256 per frame, and until this existed nothing read
 * it. That was a real hole rather than a tidiness one: a golden PNG is an
 * ordinary file, and files get damaged by a partial sync, a bad copy, an
 * interrupted `--approve`, or a well-meaning image optimiser walking the repo. A
 * damaged baseline still diffs perfectly happily — it just diffs against the
 * wrong reference, and every frame reports drift.
 *
 * The consequence of not checking was a *confidently wrong* diagnosis. With the
 * composition byte-identical, the only remaining explanation the checker had was
 * "the renderer moved", so a brightened-by-2/255 golden was reported as a Chrome
 * or driver regression. That sends the next session hunting something that does
 * not exist, which is precisely the cost the environment guard was built to
 * avoid — the same mistake, one layer down.
 *
 * So: verify first, and let the renderer-moved conclusion be *earned* by having
 * ruled this out.
 */
export type IntegrityProblemKind = 'missing' | 'changed';

export interface IntegrityProblem {
  kind: IntegrityProblemKind;
  /** Manifest-relative, as recorded. */
  file: string;
  timeSec: number;
  recordedSha256: string;
  /** Null when the file is gone. */
  actualSha256: string | null;
}

export interface GoldenIntegrity {
  ok: boolean;
  /** How many frames hashed to exactly what the manifest recorded. */
  verified: number;
  problems: IntegrityProblem[];
  /**
   * PNGs in `frames/` that no manifest entry names.
   *
   * Cannot affect a verdict — comparison is driven by the manifest, not by the
   * directory — so this never blocks. It is reported because the most likely way
   * to produce one is an `--approve` that died between clearing the directory and
   * writing the manifest, and that is worth knowing while looking at the rest.
   */
  unreferenced: string[];
}

export function verifyGoldenIntegrity(manifest: GoldenManifest): GoldenIntegrity {
  const dir = caseDir(manifest.caseId);
  const problems: IntegrityProblem[] = [];
  let verified = 0;

  for (const frame of manifest.frames) {
    const file = path.join(dir, frame.file);
    if (!fs.existsSync(file)) {
      problems.push({
        kind: 'missing',
        file: frame.file,
        timeSec: frame.timeSec,
        recordedSha256: frame.sha256,
        actualSha256: null,
      });
      continue;
    }
    const actual = hashFile(file);
    if (actual !== frame.sha256) {
      problems.push({
        kind: 'changed',
        file: frame.file,
        timeSec: frame.timeSec,
        recordedSha256: frame.sha256,
        actualSha256: actual,
      });
      continue;
    }
    verified++;
  }

  const named = new Set(manifest.frames.map(f => path.basename(f.file)));
  const frames = framesDir(manifest.caseId);
  const unreferenced = fs.existsSync(frames)
    ? fs.readdirSync(frames).filter(name => name.endsWith('.png') && !named.has(name)).sort()
    : [];

  return { ok: problems.length === 0, verified, problems, unreferenced };
}

/* ═══════════════════ verdict ═══════════════════ */

/**
 * Applies the configured thresholds to one comparison.
 *
 * Any single breach is drift. SSIM alone would miss a small severe change — one
 * word rewritten inside 1920×1080 barely moves it — and peak deviation alone would
 * miss a large subtle one, such as a whole-frame grade shift of two steps.
 */
export function judge(diff: ImageDiff, thresholds: GoldenConfig['thresholds']): string[] {
  const breaches: string[] = [];
  if (diff.ssim < thresholds.minSsim) {
    breaches.push(`ssim ${diff.ssim.toFixed(6)} < ${thresholds.minSsim}`);
  }
  if (diff.peakDeviation > thresholds.maxPeakDeviation) {
    breaches.push(`peak deviation ${diff.peakDeviation.toFixed(1)}/255 > ${thresholds.maxPeakDeviation}`);
  }
  if (diff.meanDeviation > thresholds.maxMeanDeviation) {
    breaches.push(`mean deviation ${diff.meanDeviation.toFixed(4)}/255 > ${thresholds.maxMeanDeviation}`);
  }
  if (diff.changedPixelRatio > thresholds.maxChangedPixelRatio) {
    breaches.push(
      `changed pixels ${(diff.changedPixelRatio * 100).toFixed(4)}% > ` +
      `${(thresholds.maxChangedPixelRatio * 100).toFixed(4)}%`,
    );
  }
  return breaches;
}
