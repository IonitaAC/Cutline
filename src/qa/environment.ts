/**
 * What a golden frame is valid *on*.
 *
 * ## The thing that has to be said first
 *
 * `SESSION-LOG-2026-07-26.md` §15 planned to pin goldens on
 * `hyperframes render --docker`, so that an approved PNG would mean the same on
 * every machine. **Docker is installed and running as of 30 July 2026, but the
 * capture does not use it** — `src/qa/frames.ts` still spawns the host CLI. So
 * the plan remains unexecuted, and pretending otherwise would be the expensive
 * kind of wrong: a future session would inherit a golden set that silently means
 * less than its name claims.
 *
 * So goldens captured here are valid on **this machine, this Chrome, this
 * HyperFrames build** and nowhere else. That is written into every manifest as
 * the fingerprint below, and `scripts/golden.ts` refuses to report drift when the
 * fingerprint does not match — because a Chrome minor version bump moves text
 * antialiasing, and a diff that reports that as "the composition regressed" costs
 * more time than no diff at all.
 *
 * ### An installed daemon is not a containerised render
 *
 * `rendering.container` once read `docker --version` answering. Installing Docker
 * Desktop therefore flipped it from `none` to `docker-available-but-unused` and
 * put all 60 approved goldens into exit-2 "not evaluated" — without one pixel
 * moving, because Chrome still ran on the host either way. A field in `rendering`
 * must describe what produced the pixels; that one described the neighbours. It
 * now comes from `CAPTURE_CONTAINER` in `src/qa/frames.ts`, beside the spawn that
 * decides it, and Docker availability sits in `informational`, which gates
 * nothing.
 *
 * ### When the capture moves into a container
 *
 * // PLACEHOLDER: swap the capture in src/qa/frames.ts for a containerised
 * // `hyperframes render --docker` pass, and set CAPTURE_CONTAINER to the image
 * // digest in the same commit. At that point the environment guard in
 * // scripts/golden.ts stops being a guard and becomes a one-line assertion, and
 * // goldens become shareable across machines and CI. Nothing else in the harness
 * // needs to change: it already compares by fingerprint rather than by assuming.
 *
 * ## Which fields block and which only warn
 *
 * Split by what each one can actually move:
 *
 *   rendering    platform, arch, chrome, hyperframes — these decide what pixels
 *                come out of the browser. A difference invalidates the comparison,
 *                so the checker refuses to report drift.
 *   measurement  ffmpeg — decides what the *diff* says about two identical files.
 *                A difference is worth saying out loud but does not invalidate the
 *                frames themselves, so it warns.
 *   informational node — recorded because it is free and because "what was this
 *                machine" is the question a stale golden set always raises. It
 *                does not gate anything.
 */
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { z } from 'zod';
import { HYPERFRAMES_VERSION, chromeVersion } from '../render/hyperframes-cli.js';
import { ffmpegVersion } from './imagediff.js';
import { CAPTURE_CONTAINER } from './frames.js';

export const GoldenEnvironment = z.object({
  rendering: z.object({
    platform: z.string(),
    arch: z.string(),
    /** Null when `hyperframes browser path` could not be read. Recorded as null, not guessed. */
    chrome: z.string().nullable(),
    hyperframes: z.string(),
    /**
     * The container the *capture* ran in, sourced from `CAPTURE_CONTAINER` in
     * `src/qa/frames.ts`. `"none"` while frames come from the host CLI. Present so
     * that the day a golden set is captured in a container, the difference is a
     * field comparison rather than an archaeology exercise.
     *
     * Deliberately **not** "is Docker installed" — see `CAPTURE_CONTAINER`.
     */
    container: z.string(),
    /**
     * Which adapter set produced the assets this composition references.
     *
     * Belongs in `rendering` because it decides, quite literally, what pixels
     * come out of the browser: `mock` composes over an ffmpeg colour card with
     * `FOOTAGE` burned in, a fixture provider composes over real footage. Two
     * frames captured from the same storyboard under different adapter sets are
     * not comparable, and until this field existed nothing in the fingerprint
     * said so — a swap that happened to preserve cache keys would have been
     * reported as "the renderer regressed", which is the confidently-wrong
     * diagnosis this module was rewritten on 30 July to stop producing.
     *
     * **Defaulted to `mock`, not to `''`.** Every manifest approved before this
     * field existed was captured against the mock adapters — necessarily, since
     * no other set existed — so `mock` is the true historical value and those
     * manifests keep matching. Defaulting to `''` would have flipped all 60
     * goldens to "not evaluated" without a pixel moving: precisely the Docker
     * false alarm, repeated by someone who had read about it.
     */
    adapters: z.string().default('mock'),
  }),
  measurement: z.object({ ffmpeg: z.string().nullable() }),
  informational: z.object({
    node: z.string(),
    hostname: z.string(),
    /**
     * Whether a Docker CLI answered. Recorded because "could this set have been
     * containerised?" is a real question, and `informational` is the only block
     * that gates nothing — which is the correct weight for a fact that moves no
     * pixels while the capture runs on the host.
     *
     * Defaulted so manifests approved before this field existed still parse.
     */
    dockerAvailable: z.boolean().default(false),
  }),
});
export type GoldenEnvironment = z.infer<typeof GoldenEnvironment>;

/** True when a Docker CLI answers. Cheap, and the answer is load-bearing. */
function dockerAvailable(): boolean {
  const result = spawnSync('docker', ['--version'], { encoding: 'utf-8' });
  return !result.error && result.status === 0;
}

/**
 * @param adapters Which adapter set composed the assets under test. Passed in
 *   rather than detected, for the same reason `CAPTURE_CONTAINER` is a constant
 *   beside the spawn that decides it: only the caller that ran the compose knows
 *   what it ran, and a module that guessed would eventually guess wrong.
 */
export function currentEnvironment(adapters = 'mock'): GoldenEnvironment {
  return {
    rendering: {
      platform: process.platform,
      arch: process.arch,
      chrome: chromeVersion(),
      hyperframes: HYPERFRAMES_VERSION,
      container: CAPTURE_CONTAINER,
      adapters,
    },
    measurement: { ffmpeg: ffmpegVersion() },
    informational: {
      node: process.version,
      hostname: os.hostname(),
      dockerAvailable: dockerAvailable(),
    },
  };
}

/**
 * `user@host`, for an approval record.
 *
 * Lives here rather than beside either approval flow because both the golden
 * manifests and the rubric baseline record it, and "which machine, and who on
 * it" is the same question this module already answers for everything else.
 * It is a note about who to ask, never an identity claim.
 */
export function approver(): string {
  let user = 'unknown';
  try {
    user = os.userInfo().username;
  } catch {
    /* container without a passwd entry; the hostname still says something */
  }
  return `${user}@${os.hostname()}`;
}

export interface EnvironmentComparison {
  /** True when nothing in `rendering` moved. Only this decides whether drift is reportable. */
  renderingMatches: boolean;
  /** `field: approved → current` for every rendering difference. */
  renderingDifferences: string[];
  /** Same, for measurement. Reported, never blocking. */
  measurementDifferences: string[];
}

export function compareEnvironments(
  approved: GoldenEnvironment,
  current: GoldenEnvironment,
): EnvironmentComparison {
  const diff = (
    a: Record<string, unknown>,
    b: Record<string, unknown>,
  ): string[] =>
    Object.keys(a)
      .filter(key => String(a[key]) !== String(b[key]))
      .map(key => `${key}: approved ${String(a[key])} → now ${String(b[key])}`);

  const renderingDifferences = diff(approved.rendering, current.rendering);
  return {
    renderingMatches: renderingDifferences.length === 0,
    renderingDifferences,
    measurementDifferences: diff(approved.measurement, current.measurement),
  };
}

export function describeEnvironment(env: GoldenEnvironment): string {
  return (
    `${env.rendering.platform}/${env.rendering.arch} · chrome ${env.rendering.chrome ?? 'unknown'} · ` +
    `hyperframes ${env.rendering.hyperframes} · container ${env.rendering.container} · ` +
    `adapters ${env.rendering.adapters} · ` +
    `ffmpeg ${env.measurement.ffmpeg ?? 'unknown'} · node ${env.informational.node}`
  );
}
