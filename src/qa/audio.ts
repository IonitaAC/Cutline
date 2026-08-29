/**
 * "Audio synced", measured — §13's fourth criterion.
 *
 * Two independent questions, both answered by measuring the built track rather
 * than by trusting that the filter graph ran:
 *
 *   **Placement.** Does each VO segment start where the retime pass said it
 *   would? The mix is rebuilt with the music omitted so `silencedetect` can see
 *   speech onsets at all, and each onset is compared against
 *   `segment.startSec + the source file's own lead-in silence`. Measuring the
 *   lead-in from the source rather than assuming it is what keeps this honest
 *   when the mock voice adapter is swapped for a real one: an ElevenLabs clip
 *   has its own, different, leading silence, and hardcoding the mock's 0.12s
 *   would turn a provider change into a fleet of false failures.
 *
 *   That reasoning was right and the first implementation still got it wrong,
 *   because the source scan could not resolve a lead short enough to fall under
 *   its own floor — while the mix scan could see it, since in the mix that head
 *   silence merges with the gap before the segment. See `SOURCE_MIN_DUR_SEC`.
 *
 *   **Ducking.** How far does the music actually dip under the VO? Same method
 *   as scripts/verify-audio.ts, and deliberately the same code: the music is
 *   rebuilt with its envelope but without the VO, because in the real mix the
 *   VO's own energy masks the dip, and the reference level is the music
 *   immediately either side of the VO rather than the median of the whole
 *   track — a real bed is arranged, so a global median measures the
 *   arrangement, not the duck. That mistake once reported -5.1 dB for a duck
 *   working correctly at -10.6 dB.
 *
 * This is the one criterion that genuinely needs generated assets: there is no
 * VO to place and nothing to duck under when the pipeline ran with
 * `--no-generate`.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { StoryboardResolved } from '../schema/storyboard.js';
import type { StyleProfile } from '../schema/style.js';
import type { MusicBed } from '../schema/music.js';
import { buildAudio, collectVoSegments, type VoSegment } from '../audio/graph.js';
import type { AudioEvidence } from './rubric.js';

const SAMPLE_RATE = 48000;

/* ─────────────── level measurement ─────────────── */

/** Mono float RMS per window, straight out of ffmpeg as raw PCM. */
export function rmsEnvelope(file: string, windowSec: number): Float64Array {
  const result = spawnSync(
    'ffmpeg',
    ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', '-'],
    { maxBuffer: 1 << 28 },
  );
  if (result.status !== 0) throw new Error(`ffmpeg failed reading ${file}`);

  const pcm = result.stdout;
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
  const windowSamples = Math.max(1, Math.round(windowSec * SAMPLE_RATE));
  const windows = Math.floor(samples.length / windowSamples);

  const envelope = new Float64Array(windows);
  for (let w = 0; w < windows; w++) {
    let sum = 0;
    for (let i = 0; i < windowSamples; i++) {
      const s = samples[w * windowSamples + i]! / 32768;
      sum += s * s;
    }
    envelope[w] = Math.sqrt(sum / windowSamples);
  }
  return envelope;
}

export const toDb = (rms: number): number => (rms <= 1e-9 ? -120 : 20 * Math.log10(rms));

/* ─────────────── ducking ─────────────── */

export interface DuckSample {
  sceneId: string;
  startSec: number;
  durationSec: number;
  /** Windows compared inside the fully-ducked interior of this segment. */
  windows: number;
  /** Median gain applied to the music while this VO plays, in dB. Negative is a duck. */
  measuredDb: number | null;
  /** measuredDb - profile amountDb. Signed. */
  errorDb: number | null;
}

const median = (xs: number[]): number => {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};

/**
 * Ducking depth per VO segment, measured as the ratio between the ducked music
 * and the *same music without the envelope*.
 *
 * This is deliberately a different instrument from the one in
 * scripts/verify-audio.ts, and the difference is not cosmetic.
 *
 * That script compares the level inside a VO window against the median level of
 * the music immediately either side of it. That was already an improvement on
 * comparing against the whole track — a bed is arranged, and its drop is far
 * louder than its intro — but it still measures *arrangement plus gain*, and it
 * samples the ducked level from a single 50 ms window at the segment midpoint.
 * With a percussive bed that is not enough: at 124 BPM a kick lands every
 * 484 ms, so whether the midpoint window happens to contain one moves the
 * reading by several dB. Measured on `recap-eveniment`, that estimator reported
 * the duck as -5.3 dB against a profile asking for -10 — an error of 4.65 dB on
 * a duck that is, in fact, exact.
 *
 * Building the bed twice — once with the envelope, once with an empty VO list
 * so the envelope collapses to `1` — cancels the arrangement completely,
 * because both files contain the identical music. What is left in the ratio is
 * only the gain the graph applied. The median across the segment's fully-ducked
 * interior then removes transient noise as well.
 *
 * Cost: one extra ffmpeg pass per case, about a second. Worth it — the previous
 * estimator's noise floor was wider than the tolerance the criterion is scored
 * against, which would have produced failures that say nothing about the mix.
 */
export function measureDucking(
  duckedPath: string,
  cleanPath: string,
  segments: VoSegment[],
  style: StyleProfile,
): DuckSample[] {
  const windowSec = 0.05;
  const ducked = rmsEnvelope(duckedPath, windowSec);
  const clean = rmsEnvelope(cleanPath, windowSec);

  const attack = style.audio.duck.attackMs / 1000;
  const at = (t: number): number =>
    Math.min(Math.min(ducked.length, clean.length) - 1, Math.max(0, Math.round(t / windowSec)));

  return segments.map(seg => {
    const endSec = seg.startSec + seg.durationSec;
    // The interior only: the ramps themselves are not a depth, and the release
    // begins exactly at the segment end.
    const from = at(seg.startSec + attack + 0.05);
    const to = at(endSec - 0.05);

    const gains: number[] = [];
    for (let w = from; w <= to; w++) {
      const reference = clean[w];
      const measured = ducked[w];
      if (reference === undefined || measured === undefined) continue;
      // Silence in the bed carries no information about a gain change.
      if (reference <= 1e-5) continue;
      gains.push(toDb(measured) - toDb(reference));
    }

    if (gains.length === 0) {
      return {
        sceneId: seg.sceneId,
        startSec: seg.startSec,
        durationSec: seg.durationSec,
        windows: 0,
        measuredDb: null,
        errorDb: null,
      };
    }

    const measuredDb = median(gains);
    return {
      sceneId: seg.sceneId,
      startSec: seg.startSec,
      durationSec: seg.durationSec,
      windows: gains.length,
      measuredDb,
      errorDb: measuredDb - style.audio.duck.amountDb,
    };
  });
}

/* ─────────────── placement ─────────────── */

interface SilenceSpan {
  startSec: number;
  endSec: number;
}

/** Silent spans as ffmpeg's `silencedetect` reports them. */
function silenceSpans(file: string, noiseDb: number, minDurSec: number): SilenceSpan[] {
  const result = spawnSync(
    'ffmpeg',
    ['-v', 'info', '-i', file, '-af', `silencedetect=noise=${noiseDb}dB:d=${minDurSec}`, '-f', 'null', '-'],
    { encoding: 'utf-8', maxBuffer: 1 << 26 },
  );
  const stderr = result.stderr ?? '';

  const spans: SilenceSpan[] = [];
  let open: number | null = null;
  for (const line of stderr.split(/\r?\n/)) {
    const start = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (start?.[1] !== undefined) open = Number(start[1]);
    const end = /silence_end:\s*(-?[\d.]+)/.exec(line);
    if (end?.[1] !== undefined) {
      spans.push({ startSec: open ?? 0, endSec: Number(end[1]) });
      open = null;
    }
  }
  return spans;
}

const ONSET_NOISE_DB = -50;

/**
 * The two scans use **different** minimum durations, and the asymmetry is the
 * whole point.
 *
 * `MIX_MIN_DUR_SEC` is long because the mix scan must not split a sentence at
 * its own pauses; every span it reports becomes a candidate onset, and a
 * detector that fires on every comma reports a dozen of them per segment.
 *
 * `SOURCE_MIN_DUR_SEC` is short because a source clip's head silence shifts the
 * measured onset **regardless of how short it is**. In the mix that silence is
 * not standing alone — it is contiguous with the gap before the segment — so the
 * two merge into one long span and the mix scan resolves the onset precisely.
 * A lead too short for the source scan to report therefore does not vanish; it
 * simply goes uncompensated.
 *
 * Getting this backwards is easy and was done once, on 6 August: raising the
 * source scan to match the mix scan looks like removing an inconsistency and
 * actually removes the correction. Measured, both ways:
 *
 * | source `d` | English leads detected | worst placement error |
 * |---|---|---|
 * | 0.08 (matched to mix) | 1 of 6 | 70.0 ms — three cases fail |
 * | 0.05 (original) | 5 of 6 | 49.4 ms — one case fails |
 * | **0.01** | **6 of 6** | **see below** |
 *
 * The clip that exposed it has a 47.5 ms lead, just under the old 0.05 floor —
 * which is exactly the 49.4 ms `recruiting-en` reported.
 *
 * Why it was invisible until real speech arrived: Piper's `en_US-lessac` bakes
 * 47-208 ms of silence into the head of most clips, `ro_RO-mihai` bakes none,
 * and the mock voice pads a uniform 0.12s that cleared every threshold. So the
 * seven Romanian cases read 0.0-0.3 ms, the three English ones read 2.4, 5.4 and
 * 49.4, and the criterion was measuring the instrument rather than the mix.
 */
const MIX_MIN_DUR_SEC = 0.08;
const SOURCE_MIN_DUR_SEC = 0.01;

/**
 * Leading silence baked into a source clip, in seconds.
 *
 * Deliberately sensitive: see `SOURCE_MIN_DUR_SEC`. Any head silence at all
 * shifts the onset in the mix, so the job here is to miss none of it.
 */
export function sourceLeadInSec(file: string): number {
  const spans = silenceSpans(file, ONSET_NOISE_DB, SOURCE_MIN_DUR_SEC);
  const first = spans[0];
  return first && first.startSec <= 0.02 ? first.endSec : 0;
}

export interface PlacementSample {
  sceneId: string;
  /** Where the retime pass placed the clip, plus its own lead-in silence. */
  expectedOnsetSec: number;
  /** Where speech actually starts in the built mix. Null when not found. */
  measuredOnsetSec: number | null;
  errorMs: number | null;
}

/**
 * Speech onsets in a VO-only mix, matched to the segments that should produce
 * them.
 *
 * Matching is nearest-onset within a one-second window rather than positional,
 * because a detector run at a fixed threshold can merge two segments that abut
 * or split one that pauses mid-sentence, and a positional match would then
 * report every later segment as wrong by seconds. An unmatched segment is
 * reported as unmatched, which fails the criterion — that is the honest outcome
 * for "the runner could not find the speech where it was supposed to be".
 */
export function measurePlacement(mixPath: string, segments: VoSegment[]): PlacementSample[] {
  const spans = silenceSpans(mixPath, ONSET_NOISE_DB, MIX_MIN_DUR_SEC);

  const onsets: number[] = [];
  if (spans.length === 0 || spans[0]!.startSec > 0.02) onsets.push(0);
  for (const span of spans) onsets.push(span.endSec);

  const leadIn = new Map<string, number>();
  for (const seg of segments) {
    if (!leadIn.has(seg.path)) leadIn.set(seg.path, fs.existsSync(seg.path) ? sourceLeadInSec(seg.path) : 0);
  }

  return segments.map(seg => {
    const expected = seg.startSec + (leadIn.get(seg.path) ?? 0);
    let best: number | null = null;
    for (const onset of onsets) {
      if (best === null || Math.abs(onset - expected) < Math.abs(best - expected)) best = onset;
    }
    const matched = best !== null && Math.abs(best - expected) <= 1;
    return {
      sceneId: seg.sceneId,
      expectedOnsetSec: expected,
      measuredOnsetSec: matched ? best : null,
      errorMs: matched ? (best! - expected) * 1000 : null,
    };
  });
}

/* ─────────────── one case ─────────────── */

/**
 * The same storyboard with nothing that speaks, **and nothing that ducks**.
 *
 * This is the control half of the A/B in `measureDucking`, and the only thing it
 * has to remove is the ducking envelope — both probes are already built
 * `musicOnly: true`, so the speech is not in either mix to begin with. Strip the
 * envelope and you get the bed the graph would have laid down with no VO under
 * it; that difference *is* the measured duck depth.
 *
 * ## The coupling, which has already broken once
 *
 * Until Stage 1 the envelope was derived from the speech assets themselves, so
 * filtering `kind === 'voice'` and clearing `hasAudio` on avatars removed it as a
 * side effect and this function looked like it was about speech. Stage 1 promoted
 * duck events onto the timeline — `src/audio/graph.ts` now builds the envelope
 * from `sb.audioEvents.filter(e => e.kind === 'duck')` — and the side effect
 * silently stopped happening. Control and treatment became byte-identical, the
 * measured delta collapsed to ~0 dB, and the rubric reported "not ducking" for a
 * mix that was ducking correctly. `scripts/verify-audio.ts`, which measures RMS
 * in windows either side of the VO instead of by A/B, disagreed by 14 dB and was
 * the one telling the truth (SESSION-LOG-2026-08-07 §3).
 *
 * **So: whoever owns duck authoring, this function has to strip it.** If the
 * envelope moves again, it moves here too, or the rubric goes quietly blind in
 * exactly the same way.
 */
function withoutSpeech(sb: StoryboardResolved): StoryboardResolved {
  return {
    ...sb,
    audioEvents: sb.audioEvents.filter(event => event.kind !== 'duck'),
    scenes: sb.scenes.map(scene => ({
      ...scene,
      assets: scene.assets
        .filter(asset => asset.kind !== 'voice')
        .map(asset => (asset.kind === 'avatar' ? { ...asset, hasAudio: false } : asset)),
    })),
  };
}

export interface CaseAudioResult {
  evidence: AudioEvidence;
  placements: PlacementSample[];
  ducks: DuckSample[];
  warnings: string[];
  wallMs: number;
}

export interface MeasureCaseAudioOptions {
  sb: StoryboardResolved;
  style: StyleProfile;
  music: MusicBed | null;
  /** Directory for the two probe WAVs. Both are deleted before returning. */
  workDir: string;
}

export function measureCaseAudio(options: MeasureCaseAudioOptions): CaseAudioResult {
  const { sb, style, music, workDir } = options;
  const started = Date.now();
  const warnings: string[] = [];
  const segments = collectVoSegments(sb, style);

  if (segments.length === 0) {
    return {
      evidence: {
        voSegments: 0,
        matchedSegments: 0,
        maxPlacementErrorMs: null,
        worstPlacementSceneId: null,
        hasMusic: music !== null,
        duckedSegments: 0,
        worstDuckErrorDb: null,
        worstDuckSceneId: null,
      },
      placements: [],
      ducks: [],
      warnings: ['no VO segments in this storyboard'],
      wallMs: Date.now() - started,
    };
  }

  fs.mkdirSync(workDir, { recursive: true });
  const voProbe = path.join(workDir, 'probe.vo-only.wav');
  const duckProbe = path.join(workDir, 'probe.music-ducked.wav');
  const cleanProbe = path.join(workDir, 'probe.music-flat.wav');

  /* ── placement, off a VO-only mix ── */

  // Loudnorm is skipped on purpose: it changes level, not timing, and the
  // two-pass form doubles the ffmpeg work for a measurement that cannot use it.
  const voMix = buildAudio({ sb, style, music: null, outPath: voProbe, skipLoudnorm: true, twoPass: false });
  warnings.push(...voMix.warnings);

  const placements = voMix.path ? measurePlacement(voMix.path, segments) : [];
  const matched = placements.filter(p => p.errorMs !== null);
  let worstPlacement: PlacementSample | null = null;
  for (const sample of matched) {
    if (!worstPlacement || Math.abs(sample.errorMs!) > Math.abs(worstPlacement.errorMs!)) worstPlacement = sample;
  }

  /* ── ducking, off a music-only mix ── */

  let ducks: DuckSample[] = [];
  let worstDuck: DuckSample | null = null;
  if (music) {
    const probe = buildAudio({
      sb,
      style,
      music,
      outPath: duckProbe,
      musicOnly: true,
      skipLoudnorm: true,
      twoPass: false,
    });
    // The same bed, same gain, same tail behaviour, with nothing to duck under:
    // the control half of the A/B. See measureDucking.
    const flat = buildAudio({
      sb: withoutSpeech(sb),
      style,
      music,
      outPath: cleanProbe,
      musicOnly: true,
      skipLoudnorm: true,
      twoPass: false,
    });
    if (probe.path && flat.path) {
      ducks = measureDucking(probe.path, flat.path, segments, style);
      for (const sample of ducks) {
        if (sample.errorDb === null) continue;
        if (!worstDuck || Math.abs(sample.errorDb) > Math.abs(worstDuck.errorDb!)) worstDuck = sample;
      }
    }
  }

  fs.rmSync(voProbe, { force: true });
  fs.rmSync(duckProbe, { force: true });
  fs.rmSync(cleanProbe, { force: true });

  return {
    evidence: {
      voSegments: segments.length,
      matchedSegments: matched.length,
      maxPlacementErrorMs: worstPlacement ? Math.abs(worstPlacement.errorMs!) : null,
      worstPlacementSceneId: worstPlacement ? worstPlacement.sceneId : null,
      hasMusic: music !== null,
      duckedSegments: ducks.filter(d => d.errorDb !== null).length,
      worstDuckErrorDb: worstDuck ? Math.abs(worstDuck.errorDb!) : null,
      worstDuckSceneId: worstDuck ? worstDuck.sceneId : null,
    },
    placements,
    ducks,
    warnings,
    wallMs: Date.now() - started,
  };
}
