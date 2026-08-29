/**
 * LOCAL TESTING ONLY as a *script* — but unlike its neighbours, **its output
 * ships**. See tools/local-gen/README.md.
 *
 * Curates a handful of sounds out of the raw SFX drop and normalises them into
 * `assets/sfx/curated/`, which is committed.
 *
 *   node tools/local-gen/bake-sfx.mjs
 *   node tools/local-gen/bake-sfx.mjs --list     # show the selection, write nothing
 *
 * ## What this is and is not
 *
 * The raw drop in `assets/sfx/` is 1,366 files, 1.2 GB, 62 categories, and is
 * gitignored. §12 puts SFX only at section boundaries, so a 30s trailer uses two
 * or three. A hundred-to-one ratio means the work is choosing, not sourcing.
 *
 * **The script does the normalising; the table below does the taste.** Every
 * selection is written out by hand with a reason, because "which boom" is an
 * editorial decision and burying it in a glob would make it unrepeatable — the
 * raw drop is not in git, so a future session cannot re-derive a choice it
 * cannot read.
 *
 * ## Why the raw categories could not be used as-is
 *
 * They describe the sound's origin, not its job, and several are actively wrong
 * for this tool: `Blast` is sci-fi gun fire, `Hit` is punches, and the drop also
 * carries `Sponge Bob`, `Blab` and `Movie Sounds`. A promo tool for an identity
 * platform cannot use any of those, whatever their filenames promise. So the
 * manifest's `role` is assigned here, deliberately, per file.
 *
 * ## Normalisation
 *
 * Sources are a mix of 44.1kHz/16-bit and 48kHz/24-bit, some MP3, some carrying
 * embedded cover art as a second (mjpeg) stream. Everything becomes 48 kHz
 * stereo 16-bit PCM WAV with the art stripped, matching what the audio graph
 * already forces every other bus to (`aformat` in src/audio/graph.ts). Leading
 * silence is trimmed, because a sound placed on a cut must *start* on the cut.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RAW = path.join(ROOT, 'assets', 'sfx');
const OUT = path.join(RAW, 'curated');

/** Bump when the selection changes. Recorded in the manifest, not a cache key. */
const VERSION = '1';

/**
 * The licence the user confirmed for this drop. Recorded per entry rather than
 * once at the top, because a future drop may mix sources and the manifest has
 * to be able to say so per file.
 */
const LICENCE = 'royalty-free';

/**
 * The selection.
 *
 * `out` names are role-first so the curated directory reads as a palette rather
 * than as somebody's downloads folder.
 */
const SELECTION = {
  'trailer-impact': {
    note:
      'For rapid-trailer: cuts land every 0.6-2.2s, so everything here is short ' +
      'and percussive. Nothing longer than the shortest shot it could sit under.',
    entries: [
      {
        out: 'impact-boom-soft.wav',
        src: 'Boom/Medium/Medium Cinematic Boom 10.wav',
        role: 'impact',
        gainTrimDb: -3,
        why: 'shortest cinematic boom in the drop at 2.55s; the rest run 3.5-7.8s',
      },
      {
        out: 'whoosh-short-01.wav',
        src: 'Swoosh/Swoosh 01 - 01.wav',
        role: 'whoosh',
        gainTrimDb: 0,
        why: 'clean 0.26s swoosh, no tail, sits under a hard cut without ringing',
      },
      {
        out: 'whoosh-short-02.wav',
        src: 'Whoosh/1.wav',
        role: 'whoosh',
        gainTrimDb: -1,
        why: 'a second whoosh with a different contour, so repeats do not read as a loop',
      },
      {
        out: 'accent-tick.wav',
        src: 'Whooshes/fast woosh 2.mp3',
        role: 'accent',
        gainTrimDb: -2,
        why: '0.27s, small enough to mark a boundary without announcing it',
      },
    ],
  },

  'trailer-swell': {
    note:
      'For hype-trailer: slower cuts and a musical drop to arrive at, so this set ' +
      'can carry risers. Risers are placed early — see leadInSec — because the ' +
      'point is arriving at the cut, not starting on it.',
    entries: [
      {
        out: 'riser-oscillating.wav',
        src: 'Transition/Oscillating Sci-fi Transition 05.wav',
        role: 'riser',
        gainTrimDb: -4,
        leadInSec: 1.2,
        why: '1.51s build; leads in so its peak lands on the boundary',
      },
      {
        out: 'riser-long.wav',
        src: 'Transition/Long Sci-fi Transition 01.wav',
        role: 'riser',
        gainTrimDb: -5,
        leadInSec: 1.5,
        why: 'longer 1.95s build for a section change rather than a shot change',
      },
      {
        out: 'whoosh-slice.wav',
        src: 'Whooshes/Slice Woosh.wav',
        role: 'whoosh',
        gainTrimDb: -2,
        why: '1.30s with a tail, for a dissolve rather than a cut',
      },
      {
        out: 'impact-boom-soft.wav',
        src: 'Boom/Medium/Medium Cinematic Boom 10.wav',
        role: 'impact',
        gainTrimDb: -3,
        why: 'same boom as trailer-impact, so a drop has something to land on',
      },
    ],
  },
};

function ffmpeg(args) {
  const result = spawnSync('ffmpeg', args, { encoding: 'utf-8', maxBuffer: 1 << 24 });
  if (result.error) throw new Error(`ffmpeg is not on PATH: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`ffmpeg failed:\n${result.stderr?.slice(-1200)}`);
}

function probeDuration(file) {
  const result = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file],
    { encoding: 'utf-8' },
  );
  return Number((result.stdout ?? '0').trim());
}

/**
 * 48 kHz stereo 16-bit PCM, art stripped, leading silence removed.
 *
 * `-map 0:a:0` is what drops the embedded cover art: several sources carry an
 * mjpeg stream, and a WAV with a video stream in it confuses everything
 * downstream that reasonably assumes an audio file contains audio.
 */
function normalise(source, dest) {
  ffmpeg([
    '-y', '-v', 'error',
    '-i', source,
    '-map', '0:a:0',
    '-af', 'silenceremove=start_periods=1:start_threshold=-60dB:start_silence=0',
    '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le',
    dest,
  ]);
}

function main() {
  const listOnly = process.argv.includes('--list');

  if (!existsSync(RAW)) {
    throw new Error(`No raw SFX library at ${RAW}`);
  }

  console.log(`raw        ${path.relative(ROOT, RAW)}  (gitignored)`);
  console.log(`curated    ${path.relative(ROOT, OUT)}  (committed)`);
  console.log(`licence    ${LICENCE}`);
  console.log('');

  // Fail before writing anything if a source moved: a half-baked curated
  // directory beside a manifest that describes the whole set is worse than a
  // refusal, because the manifest is what everything downstream trusts.
  const missing = [];
  for (const set of Object.values(SELECTION)) {
    for (const entry of set.entries) {
      if (!existsSync(path.join(RAW, entry.src))) missing.push(entry.src);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `These sources are not in the raw drop:\n${missing.map(m => `  ${m}`).join('\n')}\n\n` +
      `The raw library is gitignored, so it differs between machines. Update SELECTION\n` +
      `in this script rather than reaching for whatever else is in the folder.`,
    );
  }

  if (!listOnly) {
    rmSync(OUT, { recursive: true, force: true });
    mkdirSync(OUT, { recursive: true });
  }

  const sets = {};
  for (const [setId, set] of Object.entries(SELECTION)) {
    console.log(`${setId}`);
    const entries = [];
    const written = new Set();

    for (const entry of set.entries) {
      const source = path.join(RAW, entry.src);
      const dest = path.join(OUT, entry.out);

      // A file shared between sets is normalised once and referenced twice.
      if (!listOnly && !written.has(entry.out) && !existsSync(dest)) normalise(source, dest);
      written.add(entry.out);

      const durationSec = listOnly ? probeDuration(source) : probeDuration(dest);
      const kb = listOnly ? 0 : Math.round(statSync(dest).size / 1024);

      entries.push({
        file: entry.out,
        role: entry.role,
        durationSec: Math.round(durationSec * 1000) / 1000,
        gainTrimDb: entry.gainTrimDb ?? 0,
        leadInSec: entry.leadInSec ?? 0,
        source: `assets/sfx/${entry.src}`,
        licence: LICENCE,
        nonCommercial: false,
        provenanceUncertain: false,
      });

      console.log(
        `  ${entry.role.padEnd(7)} ${entry.out.padEnd(24)} ${durationSec.toFixed(2)}s` +
        `${kb ? ` ${String(kb).padStart(4)} KB` : ''}  ${entry.why}`,
      );
    }
    sets[setId] = { note: set.note, entries };
    console.log('');
  }

  if (listOnly) {
    console.log('--list: nothing written.');
    return;
  }

  const library = {
    schemaVersion: 1,
    version: VERSION,
    note:
      'Curated by tools/local-gen/bake-sfx.mjs from the raw drop in assets/sfx/, which is ' +
      'gitignored (1366 files, ~1.2 GB). These few are committed so a fresh clone renders ' +
      'with sound. Every entry records the source path it was cut from.',
    sets,
  };

  const manifest = path.join(OUT, 'sfx.manifest.json');
  writeFileSync(manifest, `${JSON.stringify(library, null, 2)}\n`, 'utf-8');

  const total = Object.values(sets)
    .flatMap(s => s.entries.map(e => e.file))
    .filter((f, i, a) => a.indexOf(f) === i)
    .reduce((sum, f) => sum + statSync(path.join(OUT, f)).size, 0);

  console.log(`wrote ${path.relative(ROOT, manifest).split(path.sep).join('/')}`);
  console.log(`      ${Object.keys(sets).length} set(s), ${(total / 1024).toFixed(0)} KB of audio — small enough to commit`);
}

if (!existsSync(path.join(ROOT, 'package.json'))) throw new Error(`Expected the repo root at ${ROOT}`);
main();
