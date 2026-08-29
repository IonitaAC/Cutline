/**
 * Final render — implementation plan §3 step 9.
 *
 * Three stages, deliberately separate:
 *
 *   1. HyperFrames renders picture only. Chrome cannot capture audio, so the
 *      composition is a silent video by design (§12).
 *   2. The audio graph is assembled by FFmpeg from the same resolved storyboard
 *      the composition came from.
 *   3. Picture and sound are muxed, and the grade is applied in the same pass.
 *
 * Keeping them separate is what lets the preview loop skip stages 2 and 3
 * entirely: scrubbing needs picture, not a normalised mix.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { StoryboardResolved } from '../schema/storyboard.js';
import type { StyleProfile } from '../schema/style.js';
import type { MusicBed } from '../schema/music.js';
import { buildAudio, measureLoudness, type LoudnessReport, type VoSegment } from '../audio/graph.js';
import { buildGrade } from './grade.js';
import { probe, type ProbeResult } from '../media/probe.js';
import { fromRoot } from '../util/paths.js';

export type Quality = 'draft' | 'standard' | 'high';

export interface RenderOptions {
  sb: StoryboardResolved;
  style: StyleProfile;
  music: MusicBed | null;
  runId: string;
  quality?: Quality;
  /** Pinned so a project re-renders identically over time. */
  hyperframesVersion?: string;
  outPath?: string;
}

export interface RenderResult {
  outPath: string;
  videoOnlyPath: string;
  audioPath: string | null;
  voSegments: VoSegment[];
  graded: boolean;
  probe: ProbeResult;
  loudness: LoudnessReport | null;
  warnings: string[];
  timings: { videoMs: number; audioMs: number; muxMs: number };
}

/**
 * How to invoke npx without a shell.
 *
 * On Windows `npx` is `npx.cmd`, and since the CVE-2024-27980 fix Node refuses
 * to spawn `.cmd` without `shell: true` (EINVAL). Turning the shell on would
 * mean quoting every argument, and this project's own path contains spaces —
 * precisely where that goes wrong.
 *
 * npm ships `npx-cli.js` next to the node binary, so running it with the
 * current interpreter sidesteps both problems and keeps arguments literal.
 */
function npxCommand(): { command: string; prefix: string[] } {
  const bundled = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  if (existsSync(bundled)) return { command: process.execPath, prefix: [bundled] };
  return { command: process.platform === 'win32' ? 'npx.cmd' : 'npx', prefix: [] };
}

function run(command: string, args: string[], cwd?: string): string {
  const result = spawnSync(command, args, {
    encoding: 'utf-8',
    maxBuffer: 1 << 26,
    ...(cwd ? { cwd } : {}),
  });
  if (result.error) throw new Error(`${command} is not runnable: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${command} failed (exit ${result.status}):\n${(result.stderr ?? '').slice(-2500)}`);
  }
  return result.stderr ?? '';
}

export function renderFinal(options: RenderOptions): RenderResult {
  const { sb, style, music, runId } = options;
  const quality = options.quality ?? 'standard';
  const version = options.hyperframesVersion ?? '0.7.70';
  const warnings: string[] = [];

  const rendersDir = fromRoot('renders');
  mkdirSync(rendersDir, { recursive: true });

  const videoOnlyPath = path.join(rendersDir, `${runId}.picture.mp4`);
  const audioPath = path.join(rendersDir, `${runId}.mix.wav`);
  const outPath = options.outPath ?? path.join(rendersDir, `${runId}.mp4`);

  /* ── 1. picture ── */

  const videoStart = Date.now();
  const npx = npxCommand();
  // No composition argument: HyperFrames renders the project-root index.html, and
  // there is exactly one of those for every run and every version in the repo.
  // Which version it holds is therefore not knowable from here — the caller checks
  // it against runs/<runId>/composed.json before spending the render (see
  // src/compose/manifest.ts and scripts/render.ts). Do not "fix" this by pointing
  // at runs/<runId>/index.html: HyperFrames adopts stray HTML files as composition
  // roots, which this project has already paid for once.
  run(npx.command, [
    ...npx.prefix,
    '--yes', `hyperframes@${version}`, 'render',
    '-q', quality,
    '-o', videoOnlyPath,
    '--quiet',
  ], fromRoot('.'));
  const videoMs = Date.now() - videoStart;

  if (!existsSync(videoOnlyPath)) {
    throw new Error(`HyperFrames reported success but produced no file at ${videoOnlyPath}`);
  }

  /* ── 2. sound ── */

  const audioStart = Date.now();
  const audio = buildAudio({ sb, style, music, outPath: audioPath });
  warnings.push(...audio.warnings);
  const audioMs = Date.now() - audioStart;

  /* ── 3. mux + grade ── */

  const { grade, warnings: gradeWarnings } = buildGrade(style);
  warnings.push(...gradeWarnings);

  const muxStart = Date.now();
  const args = ['-y', '-i', path.resolve(videoOnlyPath)];
  if (audio.path) args.push('-i', path.resolve(audio.path));

  if (grade) {
    args.push('-filter_complex', grade.filter, '-map', '[v]');
    args.push('-c:v', 'libx264', '-preset', 'medium', '-crf', quality === 'draft' ? '23' : '18', '-pix_fmt', 'yuv420p');
  } else {
    args.push('-map', '0:v');
    // No grade means no re-encode: copying preserves the frames HyperFrames
    // produced exactly, which keeps golden-frame comparisons meaningful.
    args.push('-c:v', 'copy');
  }

  if (audio.path) {
    args.push('-map', '1:a', '-c:a', 'aac', '-b:a', '192k');
  } else {
    args.push('-an');
    warnings.push('no audio track was produced; the render is silent');
  }

  args.push('-movflags', '+faststart', '-shortest', path.resolve(outPath));

  // ffmpeg runs from the LUT directory when grading, so the .cube can be named
  // without a drive-letter colon inside the filter string.
  run('ffmpeg', args, grade ? grade.cwd : undefined);
  const muxMs = Date.now() - muxStart;

  const measured = probe(outPath);

  // The deliverable must be exactly as long as the storyboard says. Truncation
  // here is silent and easy to miss — a short audio track plus `-shortest` will
  // happily trim the picture — so it fails loudly rather than shipping.
  const drift = measured.durationSec - sb.totalDurationSec;
  if (Math.abs(drift) > 0.05) {
    // Remove it, or the next person finds a wrong-length MP4 sitting where the
    // deliverable belongs and no indication it was rejected.
    rmSync(outPath, { force: true });
    throw new Error(
      `Rendered ${measured.durationSec.toFixed(3)}s but the storyboard is ${sb.totalDurationSec.toFixed(3)}s ` +
      `(${drift >= 0 ? '+' : ''}${drift.toFixed(3)}s). The output was truncated or padded, so it has been deleted. ` +
      `Check that the audio graph pads to the full duration.`,
    );
  }

  return {
    outPath,
    videoOnlyPath,
    audioPath: audio.path,
    voSegments: audio.voSegments,
    graded: Boolean(grade),
    probe: measured,
    loudness: audio.path ? measureLoudness(outPath) : null,
    warnings,
    timings: { videoMs, audioMs, muxMs },
  };
}
