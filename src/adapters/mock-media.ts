/**
 * Media generation for the mock adapters — implementation plan §11.
 *
 * "A static gradient PNG tells you nothing." These produce real MP4 and WAV
 * files with real durations, real motion and the scene id burned in, so a
 * composed preview shows which asset landed where and the retime pass has
 * genuine measured durations to work with.
 *
 * Everything is derived from the asset id: colour, motion phase, tone. The same
 * request always produces a byte-identical file.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fromRoot } from '../util/paths.js';
import { hashToSeed, makeRng } from '../util/rng.js';

const WORK_DIR = 'assets/cache/.work';

/**
 * The scratch file ffmpeg wrote, removed once it has been copied out.
 *
 * ffmpeg cannot write straight to `destPath`: it runs with its working
 * directory set to `WORK_DIR` so `drawtext` can name fonts without a colon in
 * the path (see `workspace`). So every asset lands here first and is copied on.
 *
 * Nothing reads the scratch file afterwards — `-y` overwrites it unconditionally
 * on the next call, so it was never a cache — and until 25 Aug 2026 nothing
 * removed it either. Measured before this line existed: **920 files, 100 MB**,
 * accumulating since 8 August at roughly 10 MB a day, one per generated asset
 * per run. The two `.ttf` files in that directory are the fonts `workspace()`
 * copies in and are deliberately kept.
 */
function discardScratch(file: string): void {
  // A scratch file that cannot be deleted is not worth failing a generation
  // over: the asset is already copied out and correct.
  try {
    rmSync(file, { force: true });
  } catch {
    /* left behind; the next run overwrites it */
  }
}
const FPS = 30;

/**
 * Where the mock adapters get their burn-in font, per platform.
 *
 * **The `win32` entries must not change.** The scene id is burned into every
 * mock clip with `drawtext`, so the font decides pixels, and all ten approved
 * golden sets were captured on Windows against Arial. Reordering or
 * substituting a win32 candidate would move every one of them.
 *
 * The other platforms are free to differ, because a capture made on them
 * **already cannot be compared**: `platform` and `arch` are blocking fields in
 * the golden fingerprint (`src/qa/environment.ts`), so a Linux or macOS run is
 * reported "not evaluated" rather than diffed. Choosing a different face there
 * costs nothing that the platform change had not already cost.
 *
 * Linux leads with Liberation Sans because it is metrically compatible with
 * Arial: a burn-in occupies the same box, so the label still fits the frame it
 * was sized for. macOS leads with Arial itself.
 *
 * Ordered best-first — the first that exists wins. Override either with
 * `MOCK_FONT_BOLD` / `MOCK_FONT_REGULAR` on a machine that has none of them.
 *
 * Until 28 Aug 2026 this was two hardcoded `C:/Windows/Fonts` paths, which made
 * `npm run compose` — on `mock`, the shipping default — fail on the first call
 * on any non-Windows machine.
 */
interface FontSpec {
  /** Environment variable that overrides the search outright. */
  env: string;
  byPlatform: Record<string, string[]>;
}

const SYSTEM_FONTS: Record<string, FontSpec> = {
  'mock-bold.ttf': {
    env: 'MOCK_FONT_BOLD',
    byPlatform: {
      win32: ['C:/Windows/Fonts/arialbd.ttf'],
      darwin: ['/System/Library/Fonts/Supplemental/Arial Bold.ttf', '/Library/Fonts/Arial Bold.ttf'],
      linux: [
        '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
        '/usr/share/fonts/liberation-sans/LiberationSans-Bold.ttf',
        '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
        '/usr/share/fonts/truetype/freefont/FreeSansBold.ttf',
      ],
    },
  },
  'mock-regular.ttf': {
    env: 'MOCK_FONT_REGULAR',
    byPlatform: {
      win32: ['C:/Windows/Fonts/arial.ttf'],
      darwin: ['/System/Library/Fonts/Supplemental/Arial.ttf', '/Library/Fonts/Arial.ttf'],
      linux: [
        '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
        '/usr/share/fonts/liberation-sans/LiberationSans-Regular.ttf',
        '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
        '/usr/share/fonts/truetype/freefont/FreeSans.ttf',
      ],
    },
  },
};

/**
 * The first candidate that exists, or an error naming every path that was
 * tried. Listing them matters: the old message named one Windows path on a
 * machine that was never going to have it, which reads as "install Arial"
 * rather than "this tool has not been run here".
 */
function resolveFont(name: string, spec: FontSpec): string {
  const override = process.env[spec.env];
  if (override) {
    if (!existsSync(override)) {
      throw new Error(`${spec.env} points at a file that does not exist: ${override}`);
    }
    return override;
  }

  const candidates = spec.byPlatform[process.platform] ?? [];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found) return found;

  const tried = candidates.length
    ? candidates.map((candidate) => `  ${candidate}`).join('\n')
    : `  (no candidates registered for platform "${process.platform}")`;
  throw new Error(
    `Mock adapter needs a font for ${name}; none of these exist:\n${tried}\n` +
      `Install one, or point ${spec.env} at a .ttf/.otf file.`,
  );
}

/**
 * ffmpeg runs with its working directory here and refers to fonts by bare
 * filename. An absolute Windows path inside a filter string has to survive both
 * the filtergraph parser and drawtext's own option parser, which each treat `:`
 * as a separator — it does not survive. Removing the colon removes the problem.
 * A macOS candidate contains a space, which is the same class of problem, and
 * copying to a bare name solves that one too.
 */
function workspace(): string {
  const dir = fromRoot(WORK_DIR);
  mkdirSync(dir, { recursive: true });
  for (const [name, spec] of Object.entries(SYSTEM_FONTS)) {
    const target = path.join(dir, name);
    if (!existsSync(target)) {
      copyFileSync(resolveFont(name, spec), target);
    }
  }
  return dir;
}

function ffmpeg(args: string[], cwd: string): void {
  const result = spawnSync('ffmpeg', args, { cwd, encoding: 'utf-8', maxBuffer: 1 << 24 });
  if (result.error) {
    throw new Error(`ffmpeg is not on PATH; the mock adapters generate real media with it.\n  ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`ffmpeg failed:\n${result.stderr?.slice(-1500)}`);
  }
}

/** A saturated, readable colour derived from the asset id. */
function paletteFor(assetId: string): { base: string; accent: string } {
  const rng = makeRng(hashToSeed(assetId));
  const hue = Math.floor(rng.range(0, 360));
  return { base: hslToHex(hue, 38, 16), accent: hslToHex((hue + 40) % 360, 72, 58) };
}

function hslToHex(h: number, s: number, l: number): string {
  const sat = s / 100;
  const lig = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = sat * Math.min(lig, 1 - lig);
  const f = (n: number) => lig - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const to = (v: number) => Math.round(v * 255).toString(16).padStart(2, '0');
  return `#${to(f(0))}${to(f(8))}${to(f(4))}`;
}

/* ─────────────── video ─────────────── */

export interface MockVideoOptions {
  destPath: string;
  /** 'FOOTAGE' or 'AVATAR'. Burned in so a render says which adapter produced it. */
  label: string;
  sceneId: string;
  assetId: string;
  durationSec: number;
  width?: number;
  height?: number;
  /**
   * Mux a speech-shaped audio track. Avatar clips carry their own lip-synced
   * VO from every real provider, so a silent avatar mock would hide the entire
   * ducking and A/V-sync path until integration day.
   */
  withAudio?: boolean;
}

/**
 * Speech-shaped gate: a carrier chopped into syllable-length bursts, with a
 * short silence at each end so a cut on the boundary does not clip the first or
 * last "syllable". `lt(a,b)`, not `a<b` — ffmpeg's evaluator rejects the
 * operator form and reports it as an unhelpful "Missing ')'".
 */
function speechGate(assetId: string, durationSec: number): { carrier: number; filter: string } {
  const rng = makeRng(assetId);
  const carrier = Math.round(rng.range(150, 260));
  const tail = Math.max(0.12, durationSec - 0.12).toFixed(3);
  return {
    carrier,
    filter: `volume='between(t\\,0.12\\,${tail})*(0.35+0.65*lt(mod(t\\,0.25)\\,0.175))':eval=frame`,
  };
}

/**
 * A slow push plus a sweeping bar. Real motion matters: composing against a
 * still exposes none of the layout and contrast problems that a moving,
 * grainy plate does, which is the point plan §11 makes about fixtures.
 */
export function renderMockVideo(options: MockVideoOptions): void {
  const dir = workspace();
  const width = options.width ?? 1920;
  const height = options.height ?? 1080;
  const { base, accent } = paletteFor(options.assetId);
  const short = options.assetId.slice(0, 8);

  // Motion is driven by `t`; drawbox geometry expressions do not expose the
  // frame index and report `n` as an undefined constant.
  const sweepWidth = Math.round(width * 0.18);
  const travel = width + sweepWidth;

  /*
   * Type scales with the frame, because the frame is no longer always 1920 wide.
   *
   * These sizes were absolute and tuned for 16:9. The moment the mock started
   * honouring `9:16` the scene label — 190px against a 1080px frame — ran off
   * both edges, which made every portrait still unreadable and portrait QA
   * pointless on the shipping default adapter.
   *
   * The factor is **width**, not height: what overflows is horizontal. The
   * vertical offsets take the same factor so the block stays proportional rather
   * than spreading down a tall frame and colliding with the lower third, which
   * is where captions live.
   *
   * **At 16:9 the factor is exactly 1**, so every value round-trips to the
   * integer it already was and the bytes do not move. That is what keeps the ten
   * approved golden sets valid — all of them are 16:9.
   */
  const scale = width / 1920;
  const px = (value: number): number => Math.round(value * scale);

  /*
   * Burn-in text is cosmetic, and it is interpolated into an ffmpeg `drawtext`
   * filter *string* — so a value carrying `'`, `:`, `\\`, `%`, `,`, `;` or `[`
   * escapes the quoted argument and becomes filtergraph syntax. `sceneId` is
   * derived from the storyboard's own prompt/script/text (`sceneHint` in
   * `mock.ts`), which on the CLI or from a shared `.storyboard.json` is not
   * necessarily the operator's own words. Proved injectable: a crafted prompt
   * made ffmpeg parse `textfile=…` and `fontcolor=…` out of the label.
   *
   * These are placeholders on the default adapter, so the fix is to keep only
   * characters that cannot mean anything to the filter parser, not to escape and
   * hope the escaping is exhaustive. Letters, digits, space and a few safe marks
   * survive; everything else is dropped. `label` is a constant and `short` is a
   * hex slice, but both go through it too — one boundary is easier to trust than
   * three separate arguments about who controls what.
   */
  const safe = (text: string): string => text.replace(/[^A-Za-z0-9 ._-]/g, '');

  const filter = [
    `drawbox=x='(t*${Math.round(travel / Math.max(options.durationSec, 0.1))})-${travel}*trunc(t*${Math.round(travel / Math.max(options.durationSec, 0.1))}/${travel})-${sweepWidth}':y=0:w=${sweepWidth}:h=${height}:color=${accent}@0.18:t=fill`,
    `drawtext=fontfile=mock-bold.ttf:text='${safe(options.label)}':x=(w-tw)/2:y=h/2-${px(170)}:fontsize=${px(110)}:fontcolor=white@0.92`,
    `drawtext=fontfile=mock-bold.ttf:text='${safe(options.sceneId)}':x=(w-tw)/2:y=h/2-${px(30)}:fontsize=${px(190)}:fontcolor=${accent}`,
    `drawtext=fontfile=mock-regular.ttf:text='${safe(short)}':x=(w-tw)/2:y=h/2+${px(200)}:fontsize=${px(54)}:fontcolor=white@0.55`,
    `drawtext=fontfile=mock-regular.ttf:text='%{pts\\:hms}':x=w-tw-${px(60)}:y=h-th-${px(50)}:fontsize=${px(44)}:fontcolor=white@0.45`,
  ].join(',');

  const temp = path.join(dir, `out-${short}.mp4`);
  const duration = options.durationSec.toFixed(3);

  const args = [
    '-y',
    '-f', 'lavfi',
    '-i', `color=c=${base}:s=${width}x${height}:r=${FPS}:d=${duration}`,
  ];

  if (options.withAudio) {
    const gate = speechGate(options.assetId, options.durationSec);
    args.push('-f', 'lavfi', '-i', `sine=frequency=${gate.carrier}:sample_rate=48000:duration=${duration}`);
    args.push('-af', gate.filter);
  }

  args.push(
    '-vf', filter,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p',
    '-g', String(FPS * 2),
  );
  if (options.withAudio) args.push('-c:a', 'aac', '-b:a', '128k', '-shortest');

  args.push(path.basename(temp));
  ffmpeg(args, dir);

  mkdirSync(path.dirname(options.destPath), { recursive: true });
  copyFileSync(temp, options.destPath);
  discardScratch(temp);
}

/* ─────────────── audio ─────────────── */

export interface MockAudioOptions {
  destPath: string;
  assetId: string;
  durationSec: number;
}

/**
 * Speech-shaped rather than a flat tone: a carrier that gates on and off in
 * syllable-length bursts. It is not speech, but it has an envelope, so ducking
 * and VO-boundary logic have something real to react to.
 */
export function renderMockVoice(options: MockAudioOptions): void {
  const dir = workspace();
  const short = options.assetId.slice(0, 8);
  const gate = speechGate(options.assetId, options.durationSec);

  const temp = path.join(dir, `vo-${short}.wav`);
  ffmpeg([
    '-y',
    '-f', 'lavfi',
    '-i', `sine=frequency=${gate.carrier}:sample_rate=48000:duration=${options.durationSec.toFixed(3)}`,
    '-af', gate.filter,
    '-c:a', 'pcm_s16le',
    path.basename(temp),
  ], dir);

  mkdirSync(path.dirname(options.destPath), { recursive: true });
  copyFileSync(temp, options.destPath);
  discardScratch(temp);
}
