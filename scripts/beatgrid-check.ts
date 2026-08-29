/**
 * Proves that cut boundaries are quantized against the bed's *downbeat*, not
 * against a naive `n * beat` grid starting at zero.
 *
 *   npx tsx scripts/beatgrid-check.ts --run grid-bed-offset-01
 *
 * ## Why this needs proving rather than assuming
 *
 * Until 5 August 2026 every music bed in this repo carried
 * `downbeatOffsetMs: 0`, because `scripts/make-music.mjs` writes the
 * arrangement starting at t=0 and annotates it accordingly. So plan §7's
 * formula —
 *
 *     beat(n) = downbeatOffsetMs/1000 + n * 60/bpm
 *
 * — was a tautology: the offset term was always zero, and an implementation
 * that dropped it entirely would have produced identical output on every bed,
 * every eval case and all 60 golden frames. The entire offset path was
 * unexercised, and `src/schema/music.ts` is blunt about what that risks: *"a
 * wrong downbeat offset is worse than no beat grid at all, because every cut
 * lands consistently just off the music, which reads as sloppy rather than as a
 * choice."*
 *
 * A high on-beat ratio does not settle it either — a bed with a slower BPM has
 * wider tolerance windows and scores well whether or not the offset is applied.
 * The only honest test is the one below: for each boundary the retime pass
 * flagged `onBeat`, measure the distance to the offset grid and to the naive
 * grid, and check which one it actually snapped to.
 */
import fs from 'node:fs';
import path from 'node:path';
import { StoryboardResolved } from '../src/schema/storyboard.js';
import { loadMusicBed } from '../src/music/loader.js';
import { fromRoot } from '../src/util/paths.js';
import { parseOrThrow } from '../src/util/zod.js';

interface Args {
  run: string;
  version: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { run: 'grid-bed-offset-01', version: 1 };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--run': {
        const value = argv[++i];
        if (!value) throw new Error('--run needs a run id');
        args.run = value;
        break;
      }
      case '--version': {
        const value = argv[++i];
        if (!value) throw new Error('--version needs a number');
        args.version = Number(value);
        break;
      }
      default:
        throw new Error(`Unknown argument "${argv[i]}"`);
    }
  }
  return args;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const file = fromRoot('runs', args.run, `storyboard.v${args.version}.json`);
  if (!fs.existsSync(file)) {
    throw new Error(
      `No resolved storyboard at ${path.relative(fromRoot(), file)}.\n` +
      `  Compose one:  npx tsx scripts/generate.ts --prompt "…" --music bed-offset-01 --run ${args.run} --no-generate`,
    );
  }

  const sb = parseOrThrow(StoryboardResolved, JSON.parse(fs.readFileSync(file, 'utf-8')), file);
  if (!sb.music) {
    console.log(`${args.run} has no music bed, so there is no grid to check.`);
    return;
  }

  const bed = loadMusicBed(sb.music.bedId);
  const beat = 60 / bed.bpm;
  const offset = bed.downbeatOffsetMs / 1000;

  console.log(`run        ${args.run} v${args.version}`);
  console.log(`bed        ${bed.id} · ${bed.bpm} BPM · beat ${beat.toFixed(4)}s · downbeat +${bed.downbeatOffsetMs}ms`);
  console.log('');

  if (bed.downbeatOffsetMs === 0) {
    console.log('This bed has a zero downbeat offset, so the two grids are identical and');
    console.log('nothing here can distinguish them. Use a bed with a real offset:');
    console.log('  bed-offset-01 (+340ms) or bed-offset-02 (+175ms)');
    return;
  }

  /** Distance to the nearest line of the grid anchored at `anchor`. */
  const distance = (time: number, anchor: number): number => {
    const m = (((time - anchor) % beat) + beat) % beat;
    return Math.min(m, beat - m);
  };

  console.log('scene  start      to downbeat grid   to naive grid   snapped to');
  let onBeat = 0;
  let toOffsetGrid = 0;
  let toNaiveGrid = 0;

  // Scene 1 starts at 0 by definition and tells us nothing.
  for (const scene of sb.scenes.slice(1)) {
    const toOffset = distance(scene.startSec, offset);
    const toNaive = distance(scene.startSec, 0);
    let verdict = '·';
    // A cut that was measured at all. The signed offset replaced the boolean;
    // this script only asks which grid a landed cut is nearer to, so any
    // measured cut is a usable sample.
    if (scene.onBeatOffsetFrames !== null) {
      onBeat++;
      if (toOffset < toNaive) {
        toOffsetGrid++;
        verdict = 'downbeat';
      } else if (toNaive < toOffset) {
        toNaiveGrid++;
        verdict = 'NAIVE';
      } else {
        verdict = 'tie';
      }
    }
    console.log(
      `${scene.id.padEnd(5)} ${scene.startSec.toFixed(3).padStart(7)}s ` +
      `${(toOffset * 1000).toFixed(1).padStart(14)} ms ` +
      `${(toNaive * 1000).toFixed(1).padStart(13)} ms   ${verdict}`,
    );
  }

  console.log('');
  console.log(`on-beat cuts        ${onBeat}`);
  console.log(`nearer the downbeat ${toOffsetGrid}`);
  console.log(`nearer a naive grid ${toNaiveGrid}`);
  console.log('');

  if (onBeat === 0) {
    console.log('No cut was flagged on-beat, so this run proves nothing either way.');
    process.exit(1);
  }
  if (toNaiveGrid > 0) {
    console.log(`FAIL — ${toNaiveGrid} on-beat cut(s) sit closer to n*beat than to the downbeat.`);
    console.log('       The offset is not driving quantization. See src/retime/retime.ts.');
    process.exit(1);
  }
  console.log('PASS — every on-beat cut is quantized against downbeatOffsetMs.');
  console.log('       plan §7\'s offset term is exercised, not merely satisfied by being zero.');
}

main();
