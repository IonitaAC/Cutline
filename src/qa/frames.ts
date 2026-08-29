/**
 * Frame capture for golden frames — `hyperframes snapshot`.
 *
 * ## Why `snapshot` and not `render`
 *
 * A full `hyperframes render` of the 30s `trailer-ro` composition is ~82s of
 * headless Chrome on this machine, and then the frames still have to be extracted
 * from an H.264 file whose encoder is free to move a pixel. `snapshot` opens one
 * Chrome, seeks to each requested timestamp and writes a lossless PNG. Measured
 * warm on the same composition: ~7.5s fixed, ~0.5s per extra frame — seven frames
 * in ~11s. It is also the only way to get *lossless* frames, which is what makes a
 * threshold near 1.0 meaningful at all.
 *
 * ## `--describe false`, on every single invocation
 *
 * `hyperframes snapshot --describe` runs **Gemini vision analysis on the captured
 * frames, and it runs by default whenever `GEMINI_API_KEY` is set in the
 * environment**. Nothing in this repo sets that variable today, which means the
 * default is a trap: the day anyone exports it for an unrelated reason, every
 * golden capture starts shipping frames to a third-party model. `CLAUDE.md`'s
 * first hard constraint is "no API keys during testing".
 *
 * So the flag is passed explicitly, always, and it is not optional in the
 * signature below. This is the single most important line in this file.
 *
 * ## `--no-end`
 *
 * `--end` is the default and appends a readable end-of-timeline frame nobody
 * asked for. A golden set must contain exactly the frames its manifest names, or
 * the positional mapping from `--at` to output file silently shifts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { runHyperframes, HyperframesUnavailableError } from '../render/hyperframes-cli.js';
import { fromRoot } from '../util/paths.js';

/**
 * Which container the capture below actually runs in.
 *
 * Read by `src/qa/environment.ts` into the *blocking* half of a golden's
 * fingerprint, so it must describe the capture path and nothing else. Today
 * `runHyperframes` spawns the host CLI with no `--docker` flag, so the honest
 * answer is `none` — on every machine, whether or not a Docker daemon happens to
 * be installed beside it.
 *
 * That distinction is not academic. It was previously derived from
 * `docker --version` answering, which conflated *"a container produced these
 * pixels"* with *"this machine could produce containerised pixels"*. Installing
 * Docker Desktop then invalidated all 60 approved goldens without a single pixel
 * moving: `npm run golden` went to exit 2, "not evaluated", on 10 of 10 cases.
 *
 * // PLACEHOLDER: when the capture moves into `hyperframes snapshot --docker`,
 * // change this to the container image digest *in the same commit* as the flag.
 * // The two must never drift apart — that is the entire reason this constant
 * // lives here, next to the spawn, rather than in environment.ts.
 */
export const CAPTURE_CONTAINER = 'none';

export interface CaptureRequest {
  /** Ascending, in seconds, already rounded to milliseconds. */
  timestampsSec: number[];
  /** Directory the PNGs are written into. Created; existing PNGs are removed first. */
  outDir: string;
  /** Ms HyperFrames waits for the runtime to initialise before the first seek. */
  timeoutMs?: number;
  /** Project directory holding `index.html`. Defaults to the repo root. */
  cwd?: string;
}

export interface CapturedFrame {
  index: number;
  /** The timestamp that was requested. */
  timeSec: number;
  /** Absolute path of the PNG. */
  file: string;
  /** Basename, which is what the golden manifest records. */
  name: string;
}

export interface CaptureResult {
  frames: CapturedFrame[];
  durationMs: number;
}

/**
 * Timestamps go into a filename, so they must survive the trip.
 *
 * HyperFrames formats the captured time to three decimals (`1.9685` becomes
 * `frame-00-at-1.968s.png`). Rounding to milliseconds before the request keeps the
 * filename an exact record of what was asked for, which is the difference between
 * a golden set that can be re-derived and one that can only be trusted.
 */
export const toMillisecondPrecision = (seconds: number): number => Math.round(seconds * 1000) / 1000;

export function captureFrames(request: CaptureRequest): CaptureResult {
  const { timestampsSec, outDir } = request;

  if (timestampsSec.length === 0) throw new Error('captureFrames needs at least one timestamp');
  for (let i = 1; i < timestampsSec.length; i++) {
    if (timestampsSec[i]! <= timestampsSec[i - 1]!) {
      throw new Error(
        `Snapshot timestamps must be strictly ascending — output files are matched to requests ` +
        `positionally, so a reordered list would silently mislabel every frame. ` +
        `Got ${timestampsSec.join(', ')}`,
      );
    }
  }

  fs.mkdirSync(outDir, { recursive: true });
  for (const entry of fs.readdirSync(outDir)) {
    if (entry.endsWith('.png') || entry === 'contact-sheet.jpg') fs.rmSync(path.join(outDir, entry));
  }

  const started = Date.now();
  const result = runHyperframes(
    [
      'snapshot',
      '--at', timestampsSec.map(t => String(t)).join(','),
      '-o', outDir,
      // Exactly the frames asked for; see the header.
      '--no-end',
      // PLACEHOLDER-adjacent but not a placeholder: this is a permanent refusal,
      // not something to swap in later. Never remove — see the header.
      '--describe', 'false',
      '--timeout', String(request.timeoutMs ?? 8000),
    ],
    { cwd: request.cwd ?? fromRoot('.'), timeoutMs: 300_000 },
  );
  const durationMs = Date.now() - started;

  if (result.status !== 0) {
    throw new HyperframesUnavailableError(
      `hyperframes snapshot failed (exit ${result.status}).\n\n` +
      `  stdout: ${result.stdout.slice(-1000)}\n  stderr: ${result.stderr.slice(-1000)}`,
    );
  }

  /*
   * Match outputs to requests by the `frame-NN-` ordinal, then *verify* the
   * timestamp in the name agrees to within half a millisecond.
   *
   * Positional matching alone would be enough right up until a HyperFrames release
   * changed the ordering, at which point every golden would be compared against the
   * wrong frame and the harness would report drift on a composition that had not
   * moved. Checking both is two lines and removes the whole failure class.
   */
  const files = fs
    .readdirSync(outDir)
    .filter(f => /^frame-\d+-at-[\d.]+s\.png$/.test(f))
    .sort((a, b) => Number(/^frame-(\d+)/.exec(a)![1]) - Number(/^frame-(\d+)/.exec(b)![1]));

  if (files.length !== timestampsSec.length) {
    throw new Error(
      `Asked hyperframes snapshot for ${timestampsSec.length} frame(s) and got ${files.length}: ` +
      `${files.join(', ') || '(none)'}. ` +
      `A count mismatch means the --at list and the output files cannot be matched up.`,
    );
  }

  const frames: CapturedFrame[] = files.map((name, index) => {
    const requested = timestampsSec[index]!;
    const inName = Number(/at-([\d.]+)s\.png$/.exec(name)![1]);
    if (Math.abs(inName - requested) > 0.0005) {
      throw new Error(
        `hyperframes snapshot returned "${name}" where ${requested}s was requested (frame ${index}).\n` +
        `Frames are matched to timestamps by position; a disagreement means that mapping is wrong, ` +
        `and every comparison built on it would be meaningless.`,
      );
    }
    return { index, timeSec: requested, file: path.join(outDir, name), name };
  });

  return { frames, durationMs };
}
