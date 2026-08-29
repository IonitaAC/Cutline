/**
 * Capture stills from the composed `index.html`, to look at.
 *
 *   npm run capture -- 5.2
 *   npm run capture -- 1.0 5.2 12.75 --out renders/portrait
 *
 * ## Why this exists
 *
 * There was no way to see one frame. `golden` captures frames but compares them
 * against an approved baseline and refuses to run at all when the environment
 * has moved; `build-video` is a full render, minutes long, for a question that
 * is usually "does this template still look right".
 *
 * That gap has a cost this repo has already paid twice. `talking-head` in
 * portrait went unlooked-at from 26 to 27 August because checking it meant a
 * render, and when it was finally looked at the lower-third and the caption were
 * drawn on top of each other. Phase 7's own lesson is the same sentence: *drive
 * the thing, then look at it.*
 *
 * The frames land at whatever size the composition declares — `captureFrames`
 * follows `data-aspect`, so a 9:16 composition yields 1080x1920 stills without
 * being told.
 *
 * ## What it is not
 *
 * Not a gate and not a measurement. Nothing here passes or fails; it writes
 * PNGs and tells you where they are. `golden` is the instrument that decides
 * whether pixels moved, and it is deliberately not reimplemented here.
 */
import { captureFrames } from '../src/qa/frames.js';
import { fromRoot } from '../src/util/paths.js';

interface Args {
  timestamps: number[];
  outDir: string;
}

function parseArgs(argv: string[]): Args {
  const timestamps: number[] = [];
  let outDir = 'renders/frames';

  for (let i = 0; i < argv.length; i++) {
    const value = argv[i]!;
    if (value === '--out') {
      const next = argv[++i];
      if (!next) throw new Error('--out needs a directory');
      outDir = next;
      continue;
    }
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new Error(`"${value}" is not a timestamp in seconds. Usage: npm run capture -- 5.2 [12.0 …] [--out dir]`);
    }
    timestamps.push(seconds);
  }

  // Ascending and de-duplicated: `captureFrames` seeks forward through one
  // page load, so an out-of-order list would make it re-seek backwards for no
  // reason, and a repeat would overwrite its own output.
  return { timestamps: [...new Set(timestamps)].sort((a, b) => a - b), outDir };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));

  if (args.timestamps.length === 0) {
    console.error(
      'Nothing to capture. Give at least one timestamp in seconds:\n' +
      '  npm run capture -- 5.2\n' +
      '  npm run capture -- 1.0 5.2 12.75 --out renders/portrait\n\n' +
      'It reads whatever `index.html` currently holds, so compose first.',
    );
    return 1;
  }

  const outDir = fromRoot(args.outDir);
  const frames = await captureFrames({ timestampsSec: args.timestamps, outDir });

  // `captureFrames` returns a record with the frames on it rather than an array
  // — reaching for `.frames` here rather than iterating the result directly,
  // which is the mistake that made the first draft of this script throw.
  const list = Array.isArray(frames) ? frames : (frames as { frames?: unknown[] }).frames ?? [];

  console.log(`captured ${list.length} frame(s) into ${args.outDir}`);
  for (const frame of list as Array<{ timeSec?: number; file?: string }>) {
    console.log(`  ${String(frame.timeSec ?? '?').padStart(8)}s  ${frame.file ?? ''}`);
  }
  return 0;
}

main()
  .then(code => process.exit(code))
  .catch((error: Error) => {
    console.error(`\ncapture-frame could not run: ${error.message}`);
    process.exit(1);
  });
