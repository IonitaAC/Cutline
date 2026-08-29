/**
 * What a run's generation jobs are, and what they are still for.
 *
 *   npx tsx scripts/jobs-status.ts --run trailer-ro
 *   npx tsx scripts/jobs-status.ts --run selftest --adapters fixture-kenburns
 *
 * ## Why this exists before the UI does
 *
 * `HANDOFF.md` §7.2 records that `jobs.json`'s scene id goes stale after an
 * edit — "harmless now, misleading in the Phase 7 job queue". It is harmless
 * today because every lookup in the pipeline goes through the cache key and
 * nothing reads the scene id back. It stops being harmless the moment a screen
 * shows it to a person.
 *
 * The fix is not to keep the record up to date. A submission record is history:
 * it says what was true when the provider was paid, and rewriting it would
 * destroy the one artefact that can answer "what did we actually ask for?".
 * `JobRecord.claimedBy` is therefore past tense by design.
 *
 * What a queue needs instead is the join — history from `jobs.json`, present
 * tense from the live draft, matched on the cache key, which is the only
 * identifier that survives an edit. `describeJobs()` in `src/adapters/runner.ts`
 * does that join; this script is the thin CLI over it, and it exists now so the
 * behaviour is verifiable before a UI depends on it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describeJobs } from '../src/adapters/runner.js';
import { resolveAdapterSet, adapterSetNames, DEFAULT_ADAPTERS } from '../src/adapters/registry.js';
import { StoryboardDraft } from '../src/schema/storyboard.js';
import type { JobRecord } from '../src/adapters/types.js';
import { fromRoot } from '../src/util/paths.js';
import { parseOrThrow } from '../src/util/zod.js';

interface Args {
  run: string;
  adapters: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { run: 'trailer-ro', adapters: DEFAULT_ADAPTERS };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--run': {
        const value = argv[++i];
        if (!value) throw new Error('--run needs a run id');
        args.run = value;
        break;
      }
      case '--adapters': {
        const value = argv[++i];
        if (!value) throw new Error(`--adapters needs one of: ${adapterSetNames()}`);
        args.adapters = value;
        break;
      }
      default:
        throw new Error(`Unknown argument "${argv[i]}"`);
    }
  }
  return args;
}

/** Newest draft snapshot in a run. Numeric sort, never lexicographic (HANDOFF §5). */
function newestDraft(runDir: string): string {
  const versioned = fs
    .readdirSync(runDir)
    .map(name => ({ name, v: Number(/^storyboard\.draft\.v(\d+)\.json$/.exec(name)?.[1] ?? NaN) }))
    .filter(e => Number.isFinite(e.v))
    .sort((a, b) => a.v - b.v);
  const newest = versioned.at(-1);
  if (newest) return path.join(runDir, newest.name);

  const unversioned = path.join(runDir, 'storyboard.draft.json');
  if (fs.existsSync(unversioned)) return unversioned;
  throw new Error(`No storyboard.draft*.json in ${runDir}`);
}

/**
 * Tolerates records written before `claimedBy` replaced the joined `sceneId`.
 * `runs/` is gitignored and regenerable, so this is a courtesy rather than a
 * compatibility guarantee — but crashing on a directory someone still had open
 * would be a poor way to deliver a fix for a legibility problem.
 */
function normalise(raw: unknown): JobRecord {
  const job = raw as JobRecord & { sceneId?: string };
  if (!Array.isArray(job.claimedBy)) {
    job.claimedBy = typeof job.sceneId === 'string' ? job.sceneId.split('+') : [];
  }
  return job;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const runDir = fromRoot('runs', args.run);
  if (!fs.existsSync(runDir)) throw new Error(`No run at runs/${args.run}`);

  const jobsFile = path.join(runDir, 'jobs.json');
  if (!fs.existsSync(jobsFile)) {
    console.log(`runs/${args.run} has no jobs.json — nothing was generated for it.`);
    return;
  }

  const jobs = (JSON.parse(fs.readFileSync(jobsFile, 'utf-8')).jobs as unknown[]).map(normalise);
  const draftPath = newestDraft(runDir);
  const draft = parseOrThrow(
    StoryboardDraft,
    JSON.parse(fs.readFileSync(draftPath, 'utf-8')),
    path.basename(draftPath),
  );

  const rows = describeJobs(jobs, draft, resolveAdapterSet(args.adapters));
  const orphaned = rows.filter(r => r.orphaned);
  const moved = rows.filter(r => r.movedSinceSubmit);

  console.log(`run        ${args.run}`);
  console.log(`draft      ${path.basename(draftPath)}`);
  console.log(`adapters   ${args.adapters}`);
  console.log(`jobs       ${rows.length} · ${orphaned.length} orphaned · ${moved.length} moved since submit`);
  console.log('');
  console.log('kind      status    submitted for   used by now     note');

  for (const row of rows) {
    const note = row.orphaned ? 'ORPHANED' : row.movedSinceSubmit ? 'moved' : '';
    console.log(
      `${row.kind.padEnd(9)} ${row.status.padEnd(9)} ` +
      `${row.claimedBy.join('+').padEnd(15)} ${(row.usedBy.join('+') || '—').padEnd(15)} ${note}`,
    );
  }

  if (orphaned.length > 0) {
    console.log('');
    console.log('Orphaned jobs are not an error: the asset is still cached, and an undo would');
    console.log('bring its scene back. They are shown apart because a queue that listed them');
    console.log('as pending work would be describing something nobody is waiting for.');
  }
}

main();
