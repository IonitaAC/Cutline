/**
 * Measures caption contrast against the pixels behind it.
 *
 *   npx tsx scripts/contrast-check.ts --run trailer-ro
 *   npx tsx scripts/contrast-check.ts --run fx-lansare --strict   # 4.5:1
 *
 * `hyperframes validate` answers this question against the DOM, where the
 * background of a caption is a `<video>` whose pixels it cannot see. This
 * answers it against the asset. See the header of `src/qa/contrast.ts` for the
 * measurement that made the difference concrete.
 *
 * Exits 1 on any failing scene, so it can gate a run.
 */
import fs from 'node:fs';
import path from 'node:path';
import { StoryboardResolved } from '../src/schema/storyboard.js';
import { loadStyleProfile } from '../src/style/loader.js';
import {
  measureContrast,
  formatContrastSample,
  WCAG_AA_LARGE,
  WCAG_AA_NORMAL,
} from '../src/qa/contrast.js';
import { fromRoot } from '../src/util/paths.js';
import { parseOrThrow } from '../src/util/zod.js';

interface Args {
  run: string;
  version: number | null;
  strict: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { run: 'trailer-ro', version: null, strict: false };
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
      case '--strict':
        args.strict = true;
        break;
      default:
        throw new Error(`Unknown argument "${argv[i]}"`);
    }
  }
  return args;
}

/** Highest storyboard version in a run. Numeric, never lexicographic. */
function newestVersion(runDir: string): number {
  const versions = fs
    .readdirSync(runDir)
    .map(name => /^storyboard\.v(\d+)\.json$/.exec(name)?.[1])
    .filter((v): v is string => Boolean(v))
    .map(Number)
    .sort((a, b) => a - b);
  const newest = versions.at(-1);
  if (newest === undefined) throw new Error(`No storyboard.v*.json in ${runDir}`);
  return newest;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const runDir = fromRoot('runs', args.run);
  if (!fs.existsSync(runDir)) {
    throw new Error(`No run at ${path.relative(fromRoot(), runDir)}. Compose one first.`);
  }

  const version = args.version ?? newestVersion(runDir);
  const file = path.join(runDir, `storyboard.v${version}.json`);
  const sb = parseOrThrow(StoryboardResolved, JSON.parse(fs.readFileSync(file, 'utf-8')), file);
  const style = loadStyleProfile(sb.meta.styleProfile);

  const threshold = args.strict ? WCAG_AA_NORMAL : WCAG_AA_LARGE;
  const samples = measureContrast(sb.scenes, style, { threshold });

  console.log(`run        ${args.run} v${version}`);
  console.log(`style      ${style.label} · text ${style.type.color}`);
  console.log(`threshold  ${threshold}:1  (WCAG AA, ${args.strict ? 'normal' : 'large'} text)`);
  console.log('');

  const scored = samples.filter(s => s.assetPath !== null);
  for (const sample of samples) console.log(`  ${formatContrastSample(sample)}`);

  const failed = scored.filter(s => !s.passes);
  console.log('');
  console.log(`${scored.length - failed.length}/${scored.length} scene(s) with a background asset pass.`);

  if (failed.length > 0) {
    console.log('');
    console.log('These captions are over backgrounds too close to the text colour to read.');
    console.log('Fixes, in the order worth trying: strengthen the scrim in the style profile,');
    console.log('move the caption to a calmer band, or pick different footage for the scene.');
    process.exit(1);
  }
}

main();
