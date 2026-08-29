/**
 * The edit loop, behind the server.
 *
 * `scripts/edit.ts` is the whole implementation — four gates, a cost report, an
 * append-only version history and a recompose — and this does not reimplement
 * any of it. It shells out, exactly as `runner.ts` does, for the same reason:
 * the refusals in that script exist because something went wrong once.
 *
 * ## Why the cost is read out and shown
 *
 * The edit loop reports what an edit will invalidate *before* it generates
 * anything: a text change is 0 cache keys, a `--set-vo` or
 * `--set-footage-prompt` is exactly 1. Today, against fixtures, that is the
 * difference between instant and a few seconds. Against Kling it is the
 * difference between free and billed, and the number is already computed — so
 * the UI shows it rather than discovering it later.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fromRoot } from '../util/paths.js';
import { refusedByLint } from './job.js';

const TSX = fromRoot('node_modules', 'tsx', 'dist', 'cli.mjs');

export interface EditOutcome {
  /** The edit reached the disk. Not the same as "the result can be rendered". */
  ok: boolean;
  /**
   * It landed, and the recomposed cut is refused by post-retime lint.
   *
   * This is a third outcome, and leaving it out was a real defect rather than an
   * omission. `edit.ts` recomposes by spawning `generate.ts`, which exits
   * non-zero on a lint error — so on a **blocked** run, which is precisely the
   * run §6 tells you to edit, every successful edit came back with a non-zero
   * code and was reported as "Refused — nothing was changed" while the new draft
   * sat on disk. The message was not merely unhelpful, it was false, and the
   * queue's own record of the version drifted behind the run's.
   */
  blocked: boolean;
  /**
   * The child exited zero: the edit landed *and* recomposed without complaint.
   *
   * `ok && !clean && !blocked` is the narrow remainder — the edit is on disk and
   * the recompose failed for a reason that is not a lint refusal — and it exists
   * so that case shows its log instead of being reported as a clean success.
   */
  clean: boolean;
  /** Everything the child said, so a refusal can be read rather than guessed at. */
  log: string;
  /** The version the draft is on now, if the edit landed. Read from disk. */
  version: number | null;
  /** Cache keys the edit invalidated. 0 for a text change. */
  invalidated: number | null;
}

function run(argv: string[]): Promise<{ ok: boolean; log: string }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [TSX, fromRoot('scripts', 'edit.ts'), ...argv], {
      cwd: fromRoot('.'),
      env: process.env,
    });
    let log = '';
    child.stdout.on('data', c => { log += c.toString('utf-8'); });
    child.stderr.on('data', c => { log += c.toString('utf-8'); });
    child.on('close', code => resolve({ ok: code === 0, log }));
    child.on('error', err => resolve({ ok: false, log: `failed to spawn edit.ts: ${err.message}` }));
  });
}

/** Tolerant, like the runner's: a changed line costs a missing number, not a failure. */
function readInvalidated(log: string): number | null {
  const keys = /(\d+)\s+(?:cache\s+)?key\(?s?\)?\s+invalidated/i.exec(log)
    ?? /invalidated\s+(\d+)/i.exec(log);
  return keys?.[1] ? Number(keys[1]) : null;
}

/**
 * Run one edit and work out which of the three things happened.
 *
 * The version comes from the directory rather than from the log. The log names
 * several — the draft it read, the snapshot it wrote, the one the recompose
 * composed — and picking the first match was a coin toss between them. The
 * directory is also what `render.ts` binds to, so reading it is the only answer
 * that cannot disagree with the render.
 */
async function runEdit(runId: string, argv: string[]): Promise<EditOutcome> {
  const before = draftVersionsOf(runId)[0] ?? 0;
  const { ok, log } = await run(argv);
  const after = draftVersionsOf(runId)[0] ?? 0;
  const landed = after > before;

  return {
    // Landing is the question. A non-zero exit whose new draft is on disk is the
    // recompose objecting to the *result*, not a gate refusing the edit.
    ok: ok || landed,
    // Only claimed when the log says so. A landed edit whose recompose failed
    // some other way is still reported — `ok` with a log — but it is not
    // described as a lint refusal, because it would not be one.
    blocked: landed && !ok && refusedByLint(log),
    clean: ok,
    log,
    version: landed ? after : null,
    invalidated: readInvalidated(log),
  };
}

export async function applyEdit(
  runId: string,
  instruction: string,
  adapters: string,
): Promise<EditOutcome> {
  return runEdit(runId, [
    '--run', runId,
    '--instruction', instruction,
    '--adapters', adapters,
    // The CLI asks for confirmation before spending; the UI already showed the
    // cost on the way in, so a second prompt would just hang a child process.
    '--yes',
  ]);
}

export async function undoEdit(runId: string, adapters: string): Promise<EditOutcome> {
  return runEdit(runId, ['--run', runId, '--undo', '--adapters', adapters, '--yes']);
}

export async function history(runId: string): Promise<{ ok: boolean; log: string }> {
  return run(['--run', runId, '--history']);
}

function versionsMatching(runId: string, pattern: RegExp): number[] {
  const dir = fromRoot('runs', runId);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .map(f => pattern.exec(f)?.[1])
    .filter((v): v is string => Boolean(v))
    .map(Number)
    .sort((a, b) => b - a);
}

/** Resolved storyboards on disk, newest first — what `render.ts` binds to. */
export const versionsOf = (runId: string): number[] =>
  versionsMatching(runId, /^storyboard\.v(\d+)\.json$/);

/**
 * Draft storyboards on disk, newest first — what an *edit* writes.
 *
 * The two lists are usually the same and are not the same thing, and the
 * difference decides two questions. An edit writes a draft and then recomposes
 * to produce the resolved one, so between those two steps only the draft exists —
 * and `edit.ts --no-recompose` never takes the second step at all. Asking the
 * resolved list "did the edit land?" therefore answers no while the new draft is
 * sitting on disk, which is precisely the falsehood this module was changed to
 * stop telling; and it is also why the composer is pointed at the newest *draft*
 * rather than the newest resolved, which additionally guarantees the file it is
 * about to be handed exists.
 */
export const draftVersionsOf = (runId: string): number[] =>
  versionsMatching(runId, /^storyboard\.draft\.v(\d+)\.json$/);
