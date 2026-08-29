/**
 * LOCAL TESTING ONLY — not part of the shipped pipeline.
 * See tools/local-gen/README.md.
 *
 * Bakes `assets/fixtures/fixture-selftest/`: eight 1920x1080 clips built from
 * FFmpeg's own synthetic sources, plus the `library.json` that describes them.
 *
 *   node tools/local-gen/bake-selftest.mjs
 *
 * ## What this is for, and what it is not
 *
 * It is **not** a stand-in for real footage. Step 2 of the plan bakes that with
 * locally-hosted models, and plan §11 asks for real stock clips besides.
 *
 * It exists because the fixture *seam* — `src/adapters/fixture.ts`, the library
 * schema, `--adapters`, the golden fingerprint — should be provable before any
 * of that is installed. A GPU environment that takes an afternoon to set up is a
 * bad place to first discover that the deterministic pick is not deterministic.
 *
 * ## Why these particular sources
 *
 * The mock adapters draw a flat, mid-tone colour card. Every legibility and
 * contrast gate in this project has only ever been measured against that, which
 * is the easiest possible background: one luminance, no detail, nothing moving
 * under the text. `assets/fixtures/README.md` asks the real set to span a fast
 * camera move and a near-static shot, very bright and very dark, and one clip
 * that already has text burned into it.
 *
 * These eight cover that spread deliberately, and two of them are chosen to be
 * actively hostile to a caption:
 *
 *   mandelbrot   high-frequency detail at every scale. A white caption over this
 *                is unreadable in a way no average-luminance contrast check can
 *                see, because the average is fine and the local variance is not.
 *   smptehdbars  hard vertical edges through 100% white and 0% black in the same
 *                frame. A scrim tuned on mid-grey fails at both ends at once.
 *
 * If the composed output survives those two, flat stock footage is easy. If it
 * does not, that is a finding worth having before a UI is built over it.
 *
 * ## Determinism
 *
 * FFmpeg's synthetic sources are pure functions of time, and these are encoded
 * with fixed arguments, so re-running produces byte-identical files. That is the
 * property golden frames rest on (`src/adapters/mock.ts` header), and it is why
 * this bakes files rather than generating at request time.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROVIDER = 'fixture-selftest';
const OUT_DIR = path.join(ROOT, 'assets', 'fixtures', PROVIDER);

/** Bump when a clip definition changes: it is the cache key for every asset served. */
const VERSION = '1';

const W = 1920;
const H = 1080;
const FPS = 30;
const SECONDS = 8; // trim headroom, so a 2-5s request gets a genuine sub-window

/**
 * `tags` are what `selectEntry` filters on, so they must describe the clip
 * honestly — a whip-pan tagged `static` is a layout bug nobody can trace back.
 */
const CLIPS = [
  {
    file: 'sel-mandelbrot-zoom.mp4',
    lavfi: `mandelbrot=size=${W}x${H}:rate=${FPS}:maxiter=180`,
    tags: { motion: 'dynamic', brightness: 'mid' },
    note: 'high-frequency detail at every scale; worst case for caption legibility',
  },
  {
    file: 'sel-bars-static.mp4',
    lavfi: `smptehdbars=size=${W}x${H}:rate=${FPS}`,
    tags: { motion: 'static', brightness: 'bright' },
    note: '100% white and 0% black in one frame; breaks a scrim tuned on mid-grey',
  },
  {
    file: 'sel-life-slow.mp4',
    lavfi: `life=size=${W}x${H}:rate=${FPS}:mold=10:ratio=0.1:death_color=#101010:life_color=#e8e8e8`,
    tags: { motion: 'slow', brightness: 'dark' },
    note: 'sparse bright detail on near-black; the low end of the exposure range',
  },
  {
    file: 'sel-cellauto-dynamic.mp4',
    lavfi: `cellauto=size=${W}x${H}:rate=${FPS}:rule=110:scroll=1`,
    tags: { motion: 'dynamic', brightness: 'bright' },
    note: 'continuous vertical scroll; motion under a lower-third',
  },
  {
    file: 'sel-gradient-slow.mp4',
    lavfi: `gradients=size=${W}x${H}:rate=${FPS}:c0=0x1b2a4a:c1=0xd94f8a:speed=0.02`,
    tags: { motion: 'slow', brightness: 'mid' },
    note: 'the flattering case, closest to what the mocks already provide',
  },
  {
    file: 'sel-testsrc-burntext.mp4',
    lavfi: `testsrc2=size=${W}x${H}:rate=${FPS}`,
    tags: { motion: 'dynamic', brightness: 'mid', hasBurntText: true },
    note: 'testsrc2 carries its own burned-in counter; tests text over text',
  },
  {
    file: 'sel-black-static.mp4',
    lavfi: `color=c=#050505:size=${W}x${H}:rate=${FPS}`,
    tags: { motion: 'static', brightness: 'dark' },
    note: 'near-black floor; the easiest possible caption background, as a control',
  },
  {
    file: 'sel-white-static.mp4',
    lavfi: `color=c=#f5f5f5:size=${W}x${H}:rate=${FPS}`,
    tags: { motion: 'static', brightness: 'bright' },
    note: 'near-white ceiling; white type on this must fail the contrast gate',
  },
];

function ffmpeg(args) {
  const result = spawnSync('ffmpeg', args, { encoding: 'utf-8', maxBuffer: 1 << 24 });
  if (result.error) throw new Error(`ffmpeg is not on PATH: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`ffmpeg failed:\n${result.stderr?.slice(-1200)}`);
}

function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  console.log(`baking ${CLIPS.length} clip(s) into assets/fixtures/${PROVIDER}/`);

  const entries = [];
  for (const clip of CLIPS) {
    const dest = path.join(OUT_DIR, clip.file);
    ffmpeg([
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', clip.lavfi,
      '-t', String(SECONDS),
      '-vf', `format=yuv420p,fps=${FPS}`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
      '-g', String(FPS * 2),
      '-an',
      dest,
    ]);

    const kb = Math.round(statSync(dest).size / 1024);
    console.log(`  ${clip.file.padEnd(30)} ${String(kb).padStart(6)} KB  ${clip.note}`);

    entries.push({
      file: clip.file,
      kind: 'footage',
      durationSec: SECONDS,
      width: W,
      height: H,
      hasAudio: false,
      tags: { ...clip.tags, aspect: '16:9' },
      producedBy: `ffmpeg lavfi: ${clip.lavfi.split('=')[0]}`,
      licence: 'CC0-1.0',
      nonCommercial: false,
      source: clip.note,
    });
  }

  const library = {
    schemaVersion: 1,
    providerId: PROVIDER,
    version: VERSION,
    note:
      'Synthetic self-test set, baked by tools/local-gen/bake-selftest.mjs. Proves the fixture ' +
      'seam without a GPU. NOT a substitute for real footage — see the script header.',
    entries,
  };

  const manifest = path.join(OUT_DIR, 'library.json');
  writeFileSync(manifest, `${JSON.stringify(library, null, 2)}\n`, 'utf-8');
  console.log('');
  console.log(`wrote assets/fixtures/${PROVIDER}/library.json (${entries.length} entries, version ${VERSION})`);
  console.log('');
  console.log('next:  npx tsx scripts/generate.ts --draft examples/trailer-en.storyboard.json \\');
  console.log(`         --run selftest --adapters ${PROVIDER}`);
}

if (!existsSync(path.join(ROOT, 'package.json'))) {
  throw new Error(`Expected the repo root at ${ROOT}`);
}
main();
