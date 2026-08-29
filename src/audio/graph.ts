/**
 * Audio graph — implementation plan §12.
 *
 * "Chrome does not capture audio. Video frames come from the browser, audio is
 * assembled and muxed by FFmpeg. Design the audio graph as a separate build
 * step from the start."
 *
 * The rules, all mechanical, never a per-video decision:
 *   - VO always wins. Music ducks around every VO segment using the profile's
 *     amount, attack and release.
 *   - Music enters before the first cut and resolves or fades at the end. It
 *     never hard-stops unless the profile says so.
 *   - The final mix is normalised to `audio.targetLufs`.
 *
 * Ducking here is an explicit envelope, not `sidechaincompress`. A sidechain
 * compressor has to *detect* the VO; this pipeline already knows exactly where
 * every VO segment starts and ends, because the retime pass placed them. An
 * envelope computed from those timings is exact, reproducible, and produces the
 * same mix on every run — which a detector, being level-dependent, does not.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { StoryboardResolved } from '../schema/storyboard.js';
import type { StyleProfile } from '../schema/style.js';
import type { MusicBed } from '../schema/music.js';
import { energyAtTime, sectionBoundaries } from '../schema/music.js';
import { SfxLibrary, type SfxRole } from '../schema/sfx.js';
import { fromRoot } from '../util/paths.js';
import { hashToSeed } from '../util/rng.js';
import { parseOrThrow } from '../util/zod.js';

/** Above this many segments the envelope expression stops being readable. */
const MAX_ENVELOPE_SEGMENTS = 24;

export interface VoSegment {
  sceneId: string;
  /** File carrying the speech: a voice WAV, or an avatar clip with audio. */
  path: string;
  startSec: number;
  durationSec: number;
}

export interface AudioBuildResult {
  /** Absolute path to the mixed track, or null when there was nothing to mix. */
  path: string | null;
  voSegments: VoSegment[];
  warnings: string[];
  /** The filter graph, kept for the run report — this is hard to debug blind. */
  filterGraph: string;
}

function ffmpeg(args: string[]): string {
  const result = spawnSync('ffmpeg', args, { encoding: 'utf-8', maxBuffer: 1 << 26 });
  if (result.error) {
    throw new Error(`ffmpeg is not on PATH; the audio graph is built with it.\n  ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`ffmpeg failed building the audio graph:\n${result.stderr?.slice(-2000)}`);
  }
  return result.stderr ?? '';
}

const db = (value: number): number => 10 ** (value / 20);

/* ─────────────── VO discovery ─────────────── */

/**
 * Every scene's speech, placed on the timeline.
 *
 * A standalone `voice` asset wins over an `avatar` clip: when a scene has both,
 * the voice track is the clean one and the avatar's embedded audio would double
 * it. Placement is offset by half the profile's VO padding, because the retime
 * pass added that padding around the clip precisely so the cut does not land on
 * the first syllable.
 */
export function collectVoSegments(sb: StoryboardResolved, style: StyleProfile): VoSegment[] {
  const segments: VoSegment[] = [];
  const headPad = style.pacing.voPadSec / 2;

  for (const scene of sb.scenes) {
    const voice = scene.assets.find(a => a.kind === 'voice');
    const avatar = scene.assets.find(a => a.kind === 'avatar' && a.hasAudio);
    const source = voice ?? avatar;
    if (!source) continue;

    const startSec = scene.startSec + headPad;
    const durationSec = Math.min(source.durationSec, Math.max(0, scene.durationSec - headPad));
    if (durationSec <= 0.05) continue;

    segments.push({ sceneId: scene.id, path: fromRoot(source.path), startSec, durationSec });
  }
  return segments;
}

/* ─────────────── ducking envelope ─────────────── */

/**
 * Music gain over time, as an ffmpeg volume expression.
 *
 * Each segment contributes a trapezoid: ramp down over `attack` from its start,
 * hold, ramp back up over `release` from its end. `clip(x,0,1)` bounds each
 * ramp, and the segments combine with `max` so overlapping VO ducks once rather
 * than twice.
 */
export function duckExpression(
  events: DuckLike[],
  style: StyleProfile,
): { expression: string; exact: boolean } {
  if (events.length === 0) return { expression: '1', exact: true };

  /*
   * Depth, attack and release come from the events, not from the profile.
   *
   * They are the same numbers today — the timeline reads them off the profile
   * when it authors the event. Taking them from the event anyway is what makes
   * a per-segment duck possible later without touching this function, and more
   * immediately it means the expression rendered here is the one the storyboard
   * says it is, rather than one that happens to agree.
   */
  const first = events[0]!;
  const attack = Math.max(0.01, (first.attackMs ?? style.audio.duck.attackMs) / 1000);
  const release = Math.max(0.01, (first.releaseMs ?? style.audio.duck.releaseMs) / 1000);
  const floor = db(first.amountDb ?? style.audio.duck.amountDb);
  const depth = 1 - floor;

  const usable = events.slice(0, MAX_ENVELOPE_SEGMENTS);
  const envelopes = usable.map(seg => {
    const s = seg.startSec.toFixed(3);
    const e = (seg.startSec + seg.durationSec).toFixed(3);
    return `clip((t-${s})/${attack.toFixed(3)}\\,0\\,1)*clip((${e}+${release.toFixed(3)}-t)/${release.toFixed(3)}\\,0\\,1)`;
  });

  // ffmpeg's max() is binary, so fold.
  const combined = envelopes.reduce((acc, env) => (acc ? `max(${acc}\\,${env})` : env), '');

  return {
    expression: `1-${depth.toFixed(4)}*(${combined})`,
    exact: usable.length === events.length,
  };
}

/**
 * What `duckExpression` needs: a span, and optionally its own shape.
 *
 * Structurally satisfied by both `VoSegment` and a `duck` `AudioEvent`, which is
 * deliberate — the caller passes the timeline's events, and the shape stays
 * loose enough that a test can hand it a bare span.
 */
export interface DuckLike {
  startSec: number;
  durationSec: number;
  amountDb?: number | null;
  attackMs?: number | null;
  releaseMs?: number | null;
}

/* ─────────────── SFX placement ─────────────── */

export interface SfxPlacement {
  /** Absolute time in the finished video where the file starts. */
  startSec: number;
  /** The boundary it was chosen for — which is not `startSec` for a riser. */
  boundarySec: number;
  path: string;
  role: SfxRole;
  gainDb: number;
  /** Scene whose start this landed on. Diagnostic. */
  sceneId: string;
}

/** Where the curated manifest lives. Committed, unlike the raw drop beside it. */
const SFX_MANIFEST = 'assets/sfx/curated/sfx.manifest.json';

/**
 * SFX at section boundaries — plan §12, "SFX only at section boundaries".
 *
 * ## Two rules, both editorial
 *
 * **A hit is a fact about the bed, not about the edit.** `music.hits` marks
 * accents in the music, and `HANDOFF.md` §7.5 names it as the hook — but a
 * whoosh that fires in the middle of a shot is worse than no whoosh at all. So
 * every hit is snapped to the nearest *scene boundary*, and dropped if none is
 * near enough. The dropped count is reported: "two of four hits had no cut to
 * land on" is a fact about the edit worth seeing, not an error to swallow.
 *
 * **A riser arrives at the cut; an impact lands on it.** `leadInSec` is
 * subtracted from the placement, so a 1.5s build peaks on the boundary instead
 * of starting there. Clamped at zero — a riser near t=0 is truncated rather than
 * pushed into negative time.
 *
 * Returns `[]` — not an error — when the profile asks for no SFX, when there is
 * no music bed (no bed, no hits, no grid), or when the manifest is absent. That
 * last case matters: the curated directory can be missing on a machine that
 * cloned before it existed, and a render should degrade to silence rather than
 * fail.
 */
export function placeSfx(
  sb: StoryboardResolved,
  style: StyleProfile,
  music: MusicBed | null,
  warnings: string[],
): SfxPlacement[] {
  const setId = style.audio.sfxSet;
  if (!setId) return [];
  if (!music) return [];

  const manifestPath = fromRoot(SFX_MANIFEST);
  if (!existsSync(manifestPath)) {
    warnings.push(
      `style "${style.id}" asks for SFX set "${setId}" but ${SFX_MANIFEST} is missing; ` +
      `rendering without SFX (bake them: node tools/local-gen/bake-sfx.mjs)`,
    );
    return [];
  }

  let library: SfxLibrary;
  try {
    library = parseOrThrow(SfxLibrary, JSON.parse(readFileSync(manifestPath, 'utf-8')), SFX_MANIFEST);
  } catch (error) {
    warnings.push(`${SFX_MANIFEST} is unreadable, rendering without SFX: ${(error as Error).message}`);
    return [];
  }

  const set = library.sets[setId];
  if (!set) {
    warnings.push(
      `style "${style.id}" asks for SFX set "${setId}", which is not in ${SFX_MANIFEST}. ` +
      `Available: ${Object.keys(library.sets).join(', ')}. Rendering without SFX.`,
    );
    return [];
  }

  /*
   * The timeline decided where and what kind. This resolves it to a file.
   *
   * `retime` authors an `sfx` AudioEvent per accent it wants punctuated —
   * which cut, which musical accent it belongs to, and which roles would suit
   * it — because all of that is derivable from the storyboard and the profile
   * and a validator has to be able to see it. What could not move there is
   * everything below: reading the manifest, picking within a role, and checking
   * the WAV exists all need the filesystem, and retime has to stay a pure
   * function of its inputs or the composed HTML stops being reproducible.
   *
   * Recomputing the placement here as well was the obvious shape and the wrong
   * one: two derivations of one decision, with nothing keeping them agreed, is
   * the drift this repo has already paid for twice.
   */
  const events = sb.audioEvents.filter(e => e.kind === 'sfx');
  if (events.length === 0) return [];

  const placements: SfxPlacement[] = [];

  for (const event of events) {
    // Roles are ordered best-first by the timeline; fall back to the whole set
    // when this set has no entry of any preferred role.
    const pool = set.entries.filter(e => event.roles.includes(e.role));
    const candidates = pool.length > 0 ? pool : set.entries;
    if (candidates.length === 0) continue;

    // Seeded on the scene id, so the same edit always sounds the same, and
    // varied across boundaries so repeats do not read as a loop.
    const entry = candidates[hashToSeed(`${setId}:${event.sceneId}`) % candidates.length]!;
    const file = fromRoot('assets', 'sfx', 'curated', entry.file);
    if (!existsSync(file)) {
      warnings.push(`SFX ${entry.file} listed in the manifest is not on disk; skipped`);
      continue;
    }

    placements.push({
      startSec: Math.max(0, event.atSec - entry.leadInSec),
      boundarySec: event.atSec,
      path: file,
      role: entry.role,
      gainDb: style.audio.sfxGainDb + entry.gainTrimDb,
      sceneId: event.sceneId ?? '',
    });
  }

  return placements.sort((a, b) => a.startSec - b.startSec);
}

/**
 * How far a musical accent may be from a cut and still claim it.
 *
 * **This is not "how far the sound may drift".** The sound always plays *on the
 * cut*; the accent only decides which cut. So a generous value costs nothing
 * audible — it just means the chosen cut is the one nearest the section change
 * rather than one exactly on it.
 *
 * The first version used 0.25s, reasoned as half a beat at 120 BPM, on the
 * mistaken assumption that the sound landed at the accent. Measured on
 * `trailer-ro` against `bed-hype-01`, the nearest cuts to the three in-range
 * accents sit 0.585s, 0.516s and 0.290s away — so **nothing was placed at all**,
 * and the feature looked implemented while being silent.
 *
 * That gap is structural rather than bad luck: retime quantizes cuts to the
 * *beat grid*, and a section start annotated at a round 8.0s is not on it. One
 * second is roughly the longest shot `rapid-trailer` allows, so a cut further
 * away than this belongs to a different moment in the edit.
 */
const SFX_SNAP_TOLERANCE_SEC = 1.0;

/* ─────────────── build ─────────────── */

export interface BuildAudioOptions {
  sb: StoryboardResolved;
  style: StyleProfile;
  music: MusicBed | null;
  outPath: string;
  /** Two-pass loudnorm is accurate but doubles the work. */
  twoPass?: boolean;
  /**
   * Build the music bed with its ducking envelope but without the VO itself.
   *
   * Verification hook: with the VO present its own energy masks the duck, so
   * the only way to measure how deep the music actually dips is to remove what
   * is ducking it. Never used by the render path.
   */
  musicOnly?: boolean;
  /** Skip loudness normalisation, so a measurement reflects the raw mix. */
  skipLoudnorm?: boolean;
}

export function buildAudio(options: BuildAudioOptions): AudioBuildResult {
  const { sb, style, music, outPath } = options;
  const warnings: string[] = [];
  const segments = collectVoSegments(sb, style);

  if (!music && segments.length === 0) {
    return { path: null, voSegments: [], warnings: ['no music bed and no VO: the render will be silent'], filterGraph: '' };
  }

  const total = sb.totalDurationSec;
  const inputs: string[] = [];
  const chains: string[] = [];
  const mixLabels: string[] = [];
  let inputIndex = 0;

  /* ── music ── */

  if (music) {
    const bedPath = fromRoot(music.path);
    if (!existsSync(bedPath)) throw new Error(`Music bed file missing: ${bedPath}`);

    // Loop rather than run out. A bed shorter than the video is normal.
    if (music.durationSec < total) {
      inputs.push('-stream_loop', '-1');
      warnings.push(
        `music bed ${music.id} is ${music.durationSec}s for a ${total.toFixed(1)}s video; looping ` +
        `(a seam at ${music.durationSec}s is likely audible — a longer bed is the real fix)`,
      );
    }
    inputs.push('-i', bedPath);

    /*
     * The timeline's duck events, not the VO segments collected here.
     *
     * They describe the same spans — the timeline derives them the same way —
     * but one of the two has to be authoritative or they are free to disagree,
     * and the one a validator can read is the timeline. `segments` is still what
     * carries the VO *audio* into the mix, because that needs file paths.
     */
    const ducks = sb.audioEvents
      .filter(e => e.kind === 'duck')
      .map(e => ({
        startSec: e.atSec,
        durationSec: e.durationSec,
        amountDb: e.amountDb,
        attackMs: e.attackMs,
        releaseMs: e.releaseMs,
      }));
    const { expression, exact } = duckExpression(ducks, style);
    if (!exact) {
      warnings.push(
        `more than ${MAX_ENVELOPE_SEGMENTS} VO segments; ducking envelope truncated. ` +
        `Later segments will not duck the music.`,
      );
    }

    const musicChain = [
      `[${inputIndex}:a]atrim=0:${total.toFixed(3)}`,
      `asetpts=N/SR/TB`,
      `volume=${db(style.audio.musicGainDb).toFixed(4)}`,
      `volume='${expression}':eval=frame`,
      endBehaviourFilter(style, total),
      `aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo`,
    ].join(',');

    chains.push(`${musicChain}[music]`);
    mixLabels.push('[music]');
    inputIndex += 1;
  }

  /* ── VO ── */

  for (const segment of options.musicOnly ? [] : segments) {
    if (!existsSync(segment.path)) {
      warnings.push(`${segment.sceneId}: VO source missing at ${segment.path}; skipped`);
      continue;
    }
    inputs.push('-i', segment.path);

    const delayMs = Math.round(segment.startSec * 1000);
    const chain = [
      `[${inputIndex}:a]atrim=0:${segment.durationSec.toFixed(3)}`,
      `asetpts=N/SR/TB`,
      `volume=${db(style.audio.voGainDb).toFixed(4)}`,
      `aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo`,
      `adelay=${delayMs}|${delayMs}`,
    ].join(',');

    chains.push(`${chain}[vo${inputIndex}]`);
    mixLabels.push(`[vo${inputIndex}]`);
    inputIndex += 1;
  }

  /* ── SFX ── */

  /*
   * Skipped under `musicOnly`, exactly as the VO above is.
   *
   * That path rebuilds the music with its ducking envelope but without the VO,
   * so `verify-audio` can see how far the music actually dips — with the VO
   * present its own energy masks the duck. SFX sit *on* section boundaries,
   * which is precisely where a duck measurement window falls, so leaving them in
   * would put a boom inside the measurement and corrupt the one number that
   * whole code path exists to produce.
   */
  const sfx = options.musicOnly ? [] : placeSfx(sb, style, music, warnings);
  for (const placement of sfx) {
    inputs.push('-i', placement.path);

    const delayMs = Math.round(placement.startSec * 1000);
    const chain = [
      `[${inputIndex}:a]asetpts=N/SR/TB`,
      `volume=${db(placement.gainDb).toFixed(4)}`,
      `aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo`,
      `adelay=${delayMs}|${delayMs}`,
    ].join(',');

    chains.push(`${chain}[sfx${inputIndex}]`);
    mixLabels.push(`[sfx${inputIndex}]`);
    inputIndex += 1;
  }

  if (sfx.length > 0) {
    warnings.push(
      `${sfx.length} SFX placed at section boundaries: ` +
      sfx.map(p => `${p.sceneId}@${p.boundarySec.toFixed(2)}s (${p.role})`).join(', '),
    );
  }

  if (mixLabels.length === 0) {
    return { path: null, voSegments: segments, warnings, filterGraph: '' };
  }

  /* ── mix ── */

  // normalize=0: amix's default divides by the input count, which would make
  // the music quieter simply because a VO exists. Gains are set deliberately
  // above and must not be silently rescaled.
  const mix =
    mixLabels.length === 1
      ? `${mixLabels[0]}anull[mixed]`
      : `${mixLabels.join('')}amix=inputs=${mixLabels.length}:normalize=0:dropout_transition=0[mixed]`;

  const filterGraph = [...chains, mix].join(';');

  mkdirSync(path.dirname(outPath), { recursive: true });

  // `apad` before anything else downstream.
  //
  // `-t` truncates but never extends. Without padding, a mix whose last element
  // ends early — a storyboard with no music bed ends with its final VO — yields
  // a short audio track, and `-shortest` at mux time then trims the *picture*
  // to match. That silently shipped a 26.7s render of a 32.0s storyboard.
  let tail = `[mixed]apad[out]`;

  if (!options.skipLoudnorm) {
    const measured = options.twoPass !== false ? measureForLoudnorm(inputs, filterGraph, total) : null;
    const loudnorm = measured
      // TP target -2.0, not the -1.5 delivery ceiling: the mix is normalised as
      // PCM and then encoded to AAC, and a lossy codec routinely reconstructs
      // peaks above the source's. Normalising straight to the ceiling shipped
      // -1.1 dBTP. The 0.5 dB is headroom for that overshoot.
      ? `loudnorm=I=${style.audio.targetLufs}:TP=-2.0:LRA=11:measured_I=${measured.input_i}:` +
        `measured_TP=${measured.input_tp}:measured_LRA=${measured.input_lra}:measured_thresh=${measured.input_thresh}:` +
        `offset=${measured.target_offset}:linear=true:print_format=summary`
      : `loudnorm=I=${style.audio.targetLufs}:TP=-2.0:LRA=11`;
    tail = `[mixed]apad,${loudnorm}[out]`;

    if (!measured) {
      warnings.push('loudness normalised in one pass; the result can miss the target by a dB or so');
    }
  }

  ffmpeg([
    '-y',
    ...inputs,
    '-filter_complex', `${filterGraph};${tail}`,
    '-map', '[out]',
    '-t', total.toFixed(3),
    '-c:a', 'pcm_s16le',
    '-ar', '48000',
    outPath,
  ]);

  return { path: outPath, voSegments: segments, warnings, filterGraph };
}

/**
 * Plan §12: "Music enters before the first cut, and resolves or fades at the
 * end. Never hard-stops unless the profile says so."
 *
 * A true `resolve` needs the bed to reach a musical resolution, which a manifest
 * cannot express yet — this approximates it with a short fade and should be
 * revisited once real beds land with annotated resolution points.
 */
function endBehaviourFilter(style: StyleProfile, totalSec: number): string {
  switch (style.audio.musicEndsWith) {
    case 'hard-stop':
      return 'anull';
    case 'fade': {
      const d = Math.min(2.5, totalSec * 0.12);
      return `afade=t=out:st=${(totalSec - d).toFixed(3)}:d=${d.toFixed(3)}`;
    }
    case 'resolve':
    default: {
      const d = Math.min(1.5, totalSec * 0.08);
      return `afade=t=out:st=${(totalSec - d).toFixed(3)}:d=${d.toFixed(3)}`;
    }
  }
}

interface LoudnessMeasurement {
  input_i: string;
  input_tp: string;
  input_lra: string;
  input_thresh: string;
  target_offset: string;
}

/**
 * First loudnorm pass. Single-pass loudnorm guesses from a running window and
 * routinely lands a decibel or two off; the two-pass form hits the target.
 */
function measureForLoudnorm(inputs: string[], filterGraph: string, totalSec: number): LoudnessMeasurement | null {
  try {
    const stderr = ffmpeg([
      '-y',
      ...inputs,
      '-filter_complex', `${filterGraph};[mixed]loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json[out]`,
      '-map', '[out]',
      '-t', totalSec.toFixed(3),
      '-f', 'null', '-',
    ]);

    const start = stderr.lastIndexOf('{');
    const end = stderr.lastIndexOf('}');
    if (start < 0 || end <= start) return null;

    const parsed = JSON.parse(stderr.slice(start, end + 1)) as LoudnessMeasurement;
    return parsed.input_i ? parsed : null;
  } catch {
    // A failed measurement is not a failed render: fall back to one pass.
    return null;
  }
}

export interface LoudnessReport {
  /** Integrated loudness, LUFS. */
  lufs: number;
  /** True peak, dBTP. Loudnorm will not push past its ceiling to hit a target. */
  truePeak: number;
  /** Loudness range. */
  lra: number;
}

/**
 * Measured loudness of a finished file, for verification.
 *
 * True peak is reported alongside because it explains an apparent miss: if the
 * mix is already at the ceiling, loudnorm holds gain back rather than clipping,
 * and landing under the LUFS target is the correct outcome, not a failure.
 */
export function measureLoudness(filePath: string): LoudnessReport | null {
  try {
    const stderr = ffmpeg(['-i', filePath, '-af', 'loudnorm=print_format=json', '-f', 'null', '-']);
    const start = stderr.lastIndexOf('{');
    const end = stderr.lastIndexOf('}');
    if (start < 0 || end <= start) return null;

    const parsed = JSON.parse(stderr.slice(start, end + 1)) as Record<string, string>;
    const lufs = Number(parsed['input_i']);
    const truePeak = Number(parsed['input_tp']);
    const lra = Number(parsed['input_lra']);
    if (!Number.isFinite(lufs)) return null;

    return {
      lufs,
      truePeak: Number.isFinite(truePeak) ? truePeak : NaN,
      lra: Number.isFinite(lra) ? lra : NaN,
    };
  } catch {
    return null;
  }
}
