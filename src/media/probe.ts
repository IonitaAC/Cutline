/**
 * ffprobe wrapper — implementation plan §11, rule 4: "ffprobe everything on
 * arrival. The returned duration is authoritative and overrides whatever the
 * storyboard planned."
 *
 * This is the single point where the pipeline learns how long an asset actually
 * is. Every duration downstream of here is measured, never requested — which is
 * the whole reason the retime pass exists.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

export interface ProbeResult {
  durationSec: number;
  width?: number;
  height?: number;
  hasAudio: boolean;
  hasVideo: boolean;
  videoCodec?: string;
  audioCodec?: string;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: string;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: { duration?: string };
}

export class ProbeError extends Error {}

export function probe(filePath: string): ProbeResult {
  if (!existsSync(filePath)) {
    throw new ProbeError(`Asset not found: ${filePath}`);
  }

  const result = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', filePath],
    { encoding: 'utf-8', maxBuffer: 1 << 24 },
  );

  if (result.error) {
    throw new ProbeError(
      `ffprobe is not on PATH. It ships with FFmpeg and is required to measure asset durations.\n` +
      `  ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    throw new ProbeError(`ffprobe failed on ${filePath}:\n${result.stderr}`);
  }

  let parsed: FfprobeOutput;
  try {
    parsed = JSON.parse(result.stdout) as FfprobeOutput;
  } catch (error) {
    throw new ProbeError(`ffprobe returned unparseable JSON for ${filePath}: ${(error as Error).message}`);
  }

  const streams = parsed.streams ?? [];
  const video = streams.find(s => s.codec_type === 'video');
  const audio = streams.find(s => s.codec_type === 'audio');

  // Container duration first: a stream duration can be missing or, on some
  // codecs, report the coded duration rather than the presentation duration.
  const durationSec = Number(parsed.format?.duration ?? video?.duration ?? audio?.duration ?? NaN);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new ProbeError(`ffprobe could not determine a duration for ${filePath}`);
  }

  const out: ProbeResult = {
    durationSec,
    hasAudio: Boolean(audio),
    hasVideo: Boolean(video),
  };
  if (video?.width) out.width = video.width;
  if (video?.height) out.height = video.height;
  if (video?.codec_name) out.videoCodec = video.codec_name;
  if (audio?.codec_name) out.audioCodec = audio.codec_name;
  return out;
}

/** True when ffprobe is callable. Used to fail early with a clear message. */
export function ffprobeAvailable(): boolean {
  const r = spawnSync('ffprobe', ['-version'], { encoding: 'utf-8' });
  return !r.error && r.status === 0;
}
