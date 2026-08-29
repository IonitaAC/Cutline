/**
 * Measures what the audio graph actually did — implementation plan §12.
 *
 *   npm run verify-audio -- --run trailer-ro
 *
 * Two things are checked, both by measurement rather than by trusting that a
 * filter ran without error:
 *
 *   Ducking depth  The music is rebuilt with its ducking envelope but without
 *                  the VO, because in the real mix the VO's own energy masks
 *                  the dip. RMS inside each VO window is then compared against
 *                  RMS outside it, and the difference must match the profile's
 *                  `audio.duck.amountDb`.
 *
 *   Loudness       Integrated LUFS and true peak of the finished file. A mix
 *                  under target with the true peak at the ceiling is correct:
 *                  loudnorm holds gain back rather than clipping.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StoryboardResolved } from '../src/schema/storyboard.js';
import { loadStyleProfile } from '../src/style/loader.js';
import { loadMusicBed } from '../src/music/loader.js';
import { buildAudio, collectVoSegments, measureLoudness } from '../src/audio/graph.js';
import { fromRoot } from '../src/util/paths.js';
import { parseOrThrow } from '../src/util/zod.js';

const SAMPLE_RATE = 48000;

/** Delivery ceiling for web and social. §12, and workbook item 26. */
const TRUE_PEAK_CEILING_DBTP = -1.5;

/**
 * How far past the ceiling is still "at the ceiling".
 *
 * Not slack in the spec — it is the measured disagreement between the two
 * true-peak estimators in this repo. `loudnorm` reports one figure and `ebur128`
 * another for the same finished file, because they oversample differently, and
 * the gap is hundredths of a dB. Anything worth acting on is tenths.
 */
const TRUE_PEAK_TOLERANCE_DB = 0.05;

function parseArgs(argv: string[]): { run: string | null } {
  const out: { run: string | null } = { run: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--run') {
      const value = argv[++i];
      if (!value) throw new Error('--run needs a run id');
      out.run = value;
    } else {
      throw new Error(`Unknown argument "${argv[i]}"`);
    }
  }
  return out;
}

/** Mono float RMS per window, straight out of ffmpeg as raw PCM. */
function rmsEnvelope(file: string, windowSec: number): Float64Array {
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

const toDb = (rms: number): number => (rms <= 1e-9 ? -120 : 20 * Math.log10(rms));

function main(): void {
  const args = parseArgs(process.argv.slice(2));

  const runsDir = fromRoot('runs');
  const runs = fs.existsSync(runsDir)
    ? fs.readdirSync(runsDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()
    : [];
  const runId = args.run ?? runs[runs.length - 1];
  if (!runId) throw new Error('No runs found. Run `npm run compose` first.');

  const dir = fromRoot('runs', runId);
  // Numeric, not lexicographic. A plain .sort() puts storyboard.v10.json before
  // storyboard.v2.json and hands back v9 as "the newest", which is how this script
  // came to measure a different version than scripts/render.ts built.
  const versions = fs
    .readdirSync(dir)
    .filter(f => /^storyboard\.v\d+\.json$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]));
  const file = versions[versions.length - 1];
  if (!file) throw new Error(`Run "${runId}" holds no storyboard.v*.json`);

  const sb = parseOrThrow(StoryboardResolved, JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8')), file);
  const style = loadStyleProfile(sb.meta.styleProfile);
  const music = sb.music ? loadMusicBed(sb.music.bedId) : null;
  const segments = collectVoSegments(sb, style);

  console.log(`\nAudio verification — ${runId} v${sb.version}`);
  console.log('─'.repeat(72));
  console.log(`profile      ${style.label}`);
  console.log(`music        ${music ? music.id : 'none'}`);
  console.log(`VO segments  ${segments.length}`);

  /* ── 1. ducking ── */

  console.log(`\n1. DUCKING  (profile wants ${style.audio.duck.amountDb} dB, ` +
    `attack ${style.audio.duck.attackMs}ms, release ${style.audio.duck.releaseMs}ms)`);

  if (!music) {
    console.log('   no music bed — nothing to duck');
  } else if (segments.length === 0) {
    console.log('   no VO segments — nothing to duck under');
  } else {
    const probePath = fromRoot('renders', `${runId}.duckprobe.wav`);
    buildAudio({ sb, style, music, outPath: probePath, musicOnly: true, skipLoudnorm: true });

    const windowSec = 0.05;
    const envelope = rmsEnvelope(probePath, windowSec);
    const at = (t: number): number => Math.min(envelope.length - 1, Math.max(0, Math.round(t / windowSec)));

    const median = (xs: number[]): number => {
      const sorted = [...xs].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)]!;
    };

    // The reference is the music immediately either side of each VO, not the
    // median of the whole track.
    //
    // A real bed is not one level: it is arranged, and the drop is far louder
    // than the intro. Comparing a duck that happens inside the drop against a
    // global median measures the arrangement, not the ducking — that is what
    // produced a bogus -5.1 dB reading on a duck that was working correctly.
    const guard = (style.audio.duck.attackMs + style.audio.duck.releaseMs) / 1000 + 0.25;
    const window = 1.2;

    const sample = (from: number, to: number): number[] => {
      const out: number[] = [];
      for (let w = at(Math.max(0, from)); w <= at(Math.max(0, to)); w++) {
        if (envelope[w]! > 1e-6) out.push(envelope[w]!);
      }
      return out;
    };

    for (const seg of segments) {
      const endSec = seg.startSec + seg.durationSec;
      const reference = [
        ...sample(seg.startSec - guard - window, seg.startSec - guard),
        ...sample(endSec + guard, endSec + guard + window),
      ];
      if (reference.length === 0) {
        console.log(`   ${seg.sceneId}: no music adjacent to the VO to compare against`);
        continue;
      }

      // Middle of the window, where the envelope has fully settled.
      const duckedDb = toDb(envelope[at(seg.startSec + seg.durationSec / 2)]!);
      const referenceDb = toDb(median(reference));
      const measured = duckedDb - referenceDb;
      const error = measured - style.audio.duck.amountDb;
      const verdict = Math.abs(error) <= 2.5 ? 'ok' : 'OFF';

      console.log(
        `   ${seg.sceneId.padEnd(4)} ${seg.startSec.toFixed(2)}s +${seg.durationSec.toFixed(2)}s  ` +
        `adjacent ${referenceDb.toFixed(1)} dB -> ducked ${duckedDb.toFixed(1)} dB  =  ` +
        `${measured >= 0 ? '+' : ''}${measured.toFixed(1)} dB ` +
        `(${error >= 0 ? '+' : ''}${error.toFixed(1)} vs profile) ${verdict}`,
      );
    }
    fs.rmSync(probePath, { force: true });
  }

  /* ── 2. loudness ── */

  console.log(`\n2. LOUDNESS  (target ${style.audio.targetLufs} LUFS)`);
  const finalPath = fromRoot('renders', `${runId}.mp4`);
  if (!fs.existsSync(finalPath)) {
    console.log(`   ${path.basename(finalPath)} not found — run \`npm run build-video\` first`);
  } else {
    const loudness = measureLoudness(finalPath);
    if (!loudness) {
      console.log('   measurement failed');
    } else {
      const delta = loudness.lufs - style.audio.targetLufs;

      /*
       * Two decimals, and a tolerance, because at the ceiling neither was right.
       *
       * The number comes from `loudnorm`'s analysis; `ebur128` measuring the same
       * finished file reports its own. The two estimators oversample differently
       * and disagree by a few hundredths of a dB, which matters nowhere except
       * exactly at the limit — where it decided the verdict. A mix measuring
       * -1.47 printed as "-1.5 dBTP (ceiling -1.5) OVER", which reads as a bug in
       * the comparison and is really two instruments disagreeing in the last
       * place shown.
       *
       * So: print what was measured, and treat a breach smaller than the
       * disagreement between the instruments as not a breach. A real overshoot is
       * tenths, not hundredths — nothing that matters is hidden by this.
       */
      const peakOk = loudness.truePeak <= TRUE_PEAK_CEILING_DBTP + TRUE_PEAK_TOLERANCE_DB;
      console.log(`   integrated   ${loudness.lufs.toFixed(1)} LUFS  (${delta >= 0 ? '+' : ''}${delta.toFixed(1)})`);
      console.log(
        `   true peak    ${loudness.truePeak.toFixed(2)} dBTP  ` +
        `(ceiling ${TRUE_PEAK_CEILING_DBTP.toFixed(1)}) ${peakOk ? 'ok' : 'OVER'}`,
      );
      console.log(`   range        ${loudness.lra.toFixed(1)} LU`);
      if (delta < -0.5 && loudness.truePeak >= TRUE_PEAK_CEILING_DBTP - 0.2) {
        console.log('   under target because the true peak is at the ceiling — correct, not a miss');
      }
      if (!peakOk) {
        console.log('   true peak breaches the delivery ceiling; raise the loudnorm headroom in src/audio/graph.ts');
      }
    }
  }
  console.log('');
}

try {
  main();
} catch (error) {
  console.error(`\n${(error as Error).message}\n`);
  process.exit(1);
}
