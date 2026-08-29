/**
 * Driving one job through the pipeline.
 *
 * ## Two rules from `PHASE-7-SPEC.md` §5, both load-bearing
 *
 * **Shell out to the existing scripts; never import the pipeline.** The scripts
 * are the tested surface — they parse flags, validate, write reports and refuse
 * in the right places. Every one of those refusals exists because something went
 * wrong once: the version-binding check, the provenance banner, the
 * `--quality high` refusal, the lint gates. Calling internals to skip them would
 * reintroduce those bugs behind a nicer front end. `scripts/render-review.ts`
 * already spawns children this way, so the pattern is proven here.
 *
 * **Capture stderr and keep it.** `render-review.ts` swallows the compose error
 * and prints "compose FAILED", and that cost real diagnosis time on 17 August —
 * the actual message named the rule, the scene and two remedies. Everything a
 * child says is written to `runs/<runId>/job.log` and the tail is kept on the
 * job, so nothing has to be reproduced to be read.
 *
 * ## Serial, and that is a measurement rather than a preference
 *
 * One job runs at a time. On this machine a 120s render failed frame extraction
 * twice in this project's history — 7 of 46 videos capturing zero frames, then
 * 9 of 24 — both under memory pressure at under 2 GB free, and both cleared by
 * an identical retry. Chrome plus ffmpeg for one render already fits badly in
 * 5.9 GB; two would not fit at all, and the failure would look like a pipeline
 * bug rather than an over-subscribed box.
 *
 * `MAX_CONCURRENT` is here so a machine with real memory can raise it, and so
 * that the reason is written next to the number rather than lost.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fromRoot } from '../util/paths.js';
import { getJob, upsert } from './queue.js';
import { draftVersionsOf } from './edit.js';
import { refusedByLint, type Job } from './job.js';

export const MAX_CONCURRENT = 1;

/** How much of a child's output the job carries for display. The rest is on disk. */
const LOG_TAIL_LINES = 60;

const TSX = fromRoot('node_modules', 'tsx', 'dist', 'cli.mjs');

const active = new Map<string, ChildProcess>();

export const isBusy = (): boolean => active.size >= MAX_CONCURRENT;
export const activeCount = (): number => active.size;

/**
 * Stop a child *and everything it started*.
 *
 * `child.kill()` signals one process. That is enough on a tree of one, and this
 * is never a tree of one: the job spawns `tsx`, which spawns the script, which
 * spawns `npx`, which spawns HyperFrames, which spawns headless Chrome and
 * ffmpeg — six deep, measured. On Windows a signal to the top of that does not
 * propagate, there is no process group to signal, and the observed result of
 * "Cancel" was a queue row that said `cancelled` above a render that carried on
 * to completion, holding the memory it needed.
 *
 * That is not a cosmetic lie. This machine's documented failure mode is frame
 * extraction aborting under memory pressure, and a cancelled-but-running render
 * is the most direct way to manufacture it — the user stops a job precisely
 * *because* they want to start another one.
 *
 * `taskkill /T` walks the tree by parent id, which is the only thing on Windows
 * that reaches ffmpeg. On POSIX the equivalent is signalling the process group,
 * which is why the child is spawned `detached` there — a plain `child.kill()`
 * reaches `tsx` and nothing below it.
 */
/**
 * How long a cancelled process group gets to exit on `SIGTERM` before `SIGKILL`.
 *
 * Long enough for ffmpeg to finish writing and close its output, short enough
 * that a person who pressed Cancel to free memory gets it back.
 */
const KILL_ESCALATION_MS = 5_000;

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    // Detached and ignored: this is a best-effort cleanup, and a failure to reap
    // a dead pid must never take down the server that asked.
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', detached: true })
      .on('error', () => child.kill());
    return;
  }
  /*
   * The group, not the process. `spawn` above gives the child its own group on
   * POSIX precisely so this can reach the whole chain — `child.kill()` alone
   * signals `tsx` and leaves ffmpeg holding the memory the user cancelled to
   * reclaim.
   *
   * Falls back to the direct kill if the group has already gone, which is the
   * ordinary race when a job finishes while Cancel is in flight.
   */
  const pid = child.pid;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    child.kill();
    return;
  }

  /*
   * And an escalation behind it, because `SIGTERM` is catchable.
   *
   * The Windows branch gets this free: `taskkill /F` is not a request. On POSIX
   * the polite signal is the right *first* move — it lets ffmpeg close its
   * output file instead of leaving a truncated one — but the whole purpose of
   * Cancel is reclaiming the memory a render is holding, and a process that
   * ignores `SIGTERM` defeats it while the queue row says `cancelled`. That is
   * the exact lie §10 fixed on the other platform.
   *
   * Measured on Linux 28 Aug: six processes (one ffmpeg, five headless Chrome)
   * all died to the `SIGTERM` alone, so in practice this timer fires into an
   * empty group and throws `ESRCH`. That is the success case, not a failure —
   * this exists for the hang nobody has hit yet.
   *
   * `unref()` so a pending escalation never holds the server open.
   */
  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* already gone, which is what should happen */
    }
  }, KILL_ESCALATION_MS).unref();
}

export function cancel(jobId: string): boolean {
  const child = active.get(jobId);
  if (!child) return false;
  killTree(child);
  return true;
}

/**
 * Kill everything this process started, on the way out.
 *
 * Node does not take its children with it, and on Windows nothing else will
 * either: stopping the server left `tsx`, headless Chrome and ffmpeg running
 * against the same `runs/<runId>/` the next start would reconcile as
 * `interrupted` and offer to retry. Two renders writing one directory is a class
 * of corruption nobody would think to look for, and on a 5.9 GB box the orphan
 * alone is most of the memory the retry needs.
 *
 * The queue is not touched here. `reconcileOnStartup` is the one place a
 * half-finished job gets its verdict, and it is deliberately the *next* start
 * that gives it — a process on its way out is not in a position to be believed.
 */
export function killAll(): number {
  let killed = 0;
  for (const child of active.values()) {
    killTree(child);
    killed += 1;
  }
  active.clear();
  return killed;
}

interface StepResult {
  ok: boolean;
  /** True when the pipeline refused rather than broke. */
  blocked: boolean;
  log: string;
}

/**
 * Run one pipeline script to completion, streaming its output to disk.
 *
 * `onLine` gets every line so the caller can lift a stage out of it. Nothing is
 * parsed here beyond that, because a display string that stops matching should
 * degrade to a stale label, never to a failed job.
 */
function runStep(
  job: Job,
  script: string,
  argv: string[],
  onLine: (line: string) => void,
): Promise<StepResult> {
  return new Promise(resolve => {
    const logPath = fromRoot('runs', job.runId, 'job.log');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const header = `\n=== ${script} ${argv.join(' ')} @ ${new Date().toISOString()} ===\n`;
    fs.appendFileSync(logPath, header, 'utf-8');

    const child = spawn(process.execPath, [TSX, fromRoot('scripts', script), ...argv], {
      cwd: fromRoot('.'),
      env: process.env,
      /*
       * Its own process group, everywhere but Windows.
       *
       * `killTree` needs something that reaches ffmpeg six levels down. On
       * Windows that is `taskkill /T`, which walks by parent id. On POSIX the
       * equivalent is signalling the *group*, and a child only gets its own
       * group if it was spawned detached — so without this, cancel on macOS or
       * Linux killed `tsx` and left headless Chrome and ffmpeg running against
       * the same run directory. Exactly the failure the Windows path exists to
       * prevent, silently un-fixed on the two platforms nobody has run this on.
       *
       * Detached only changes the group; the child is still awaited and still
       * dies with a signal, because nothing calls `unref()` on it.
       */
      detached: process.platform !== 'win32',
    });
    active.set(job.id, child);

    const lines: string[] = [];
    let carry = '';

    const consume = (chunk: Buffer): void => {
      const text = carry + chunk.toString('utf-8');
      const parts = text.split(/\r?\n/);
      carry = parts.pop() ?? '';
      for (const line of parts) {
        lines.push(line);
        fs.appendFileSync(logPath, `${line}\n`, 'utf-8');
        onLine(line);
      }
    };

    child.stdout.on('data', consume);
    child.stderr.on('data', consume);

    child.on('close', code => {
      if (carry) { lines.push(carry); fs.appendFileSync(logPath, `${carry}\n`, 'utf-8'); }
      active.delete(job.id);
      const log = lines.join('\n');
      // A lint refusal is not a crash, and the two exit the same way. See
      // `refusedByLint` for why that distinction has a shared home.
      resolve({ ok: code === 0, blocked: refusedByLint(log), log });
    });

    child.on('error', err => {
      active.delete(job.id);
      const message = `failed to spawn ${script}: ${err.message}`;
      fs.appendFileSync(logPath, `${message}\n`, 'utf-8');
      resolve({ ok: false, blocked: false, log: message });
    });
  });
}

/** Last N lines, for the job record. The full log stays in runs/<runId>/job.log. */
const tail = (log: string): string => log.split('\n').slice(-LOG_TAIL_LINES).join('\n');

/**
 * Lift whatever the pipeline said about itself out of a line.
 *
 * Deliberately tolerant: every field is optional and a miss leaves the previous
 * value. These strings are for a person to read, and a changed format should
 * cost a stale label, not a job.
 */
function readProgress(line: string, patch: Partial<Job>): void {
  const adapters = /^adapters\s+(.+)$/.exec(line.trim());
  if (adapters?.[1]) patch.provenance = adapters[1].trim();

  const duration = /^duration\s+([\d.]+)s/.exec(line.trim());
  if (duration?.[1]) patch.durationSec = Number(duration[1]);

  const output = /^output\s+(.+\.mp4)\s*$/.exec(line.trim());
  if (output?.[1]) patch.output = output[1].trim().split(path.sep).join('/');

  const credits = /^credits\s+([\d.]+)\s+spent/.exec(line.trim());
  if (credits?.[1]) patch.credits = Number(credits[1]);

  // Stage labels the pipeline already prints at its own boundaries.
  const stage = /^(composed|gates|rendering picture|picture|audio|mux\+grade|assets|scrim)\b/.exec(line.trim());
  if (stage?.[1]) patch.stage = line.trim().slice(0, 120);
}

/**
 * Compose, then render. Two children, one job.
 *
 * A blocked compose stops here with the storyboard and `index.html` on disk,
 * which is exactly what the blocked screen needs to show. It is not an error
 * state to be cleared — it is a question waiting for an answer.
 */
export async function runJob(jobId: string): Promise<void> {
  const start = getJob(jobId);
  if (!start) return;

  let job: Job = {
    ...start,
    status: 'composing',
    stage: 'planning',
    startedAt: new Date().toISOString(),
    error: null,
  };
  upsert(job);

  /*
   * Merge onto what is on disk, and never write over a person's decision.
   *
   * Cancelling kills the child, and the child's close handler then reports a
   * non-zero exit — so the naive sequence is: user clicks cancel, the queue says
   * `cancelled`, and a moment later the runner overwrites it with `failed`. The
   * user sees "render failed" for something they stopped on purpose.
   *
   * Reading the status from disk at the step boundaries (below) was the first
   * attempt at that, and it was half a fix: `apply` still merged its patch onto
   * a **local snapshot taken before the kill** and wrote the whole record back,
   * so any line the child had already buffered put `status: 'composing'` back
   * over `cancelled` — and then the boundary check, reading disk, found
   * `composing` and dutifully reported `failed`. The read was right; the write
   * was what leaked. Merging onto the disk record closes it at the source, and
   * a cancelled job stops being written to at all.
   */
  const apply = (patch: Partial<Job>): void => {
    const current = getJob(jobId);
    // Removed, or stopped by a person. Either way this run no longer owns the row.
    if (!current || current.status === 'cancelled') return;
    job = { ...current, ...patch };
    upsert(job);
  };

  const cancelled = (): boolean => getJob(jobId)?.status === 'cancelled';

  const r = job.request;

  /*
   * Compose from the prompt, or from the edited draft — never from the prompt
   * *over* an edited draft.
   *
   * At v1 there is nothing but the request, so the planner runs. Past v1 the run
   * holds a draft a person changed, and re-planning would throw that away and
   * then leave `render.ts` binding to the newest storyboard over a picture built
   * from the oldest. The `--draft` form is not an invention here: it is verbatim
   * what the version-binding refusal tells a person to type, and what
   * `scripts/edit.ts` already spawns after every patch.
   *
   * Recomposing rather than skipping straight to the render is deliberate. It is
   * byte-identical work when nothing changed, and it puts the edited cut back
   * through post-retime lint — an edit can perfectly well produce a composition
   * that should not be rendered, and that verdict should not depend on which
   * button was pressed.
   */
  /*
   * And which version that is, is a question about the disk rather than about
   * the job record.
   *
   * Composing whatever number the queue happens to be carrying makes the job and
   * the run agree only as long as the bookkeeping is perfect — and it will not
   * be, because `npm run edit` against the same run is a legitimate thing to do
   * and knows nothing about this queue. Reading the directory makes them agree
   * by construction. The field on the job is what gets shown, not what gets
   * trusted.
   *
   * The *draft* list, not the resolved one, for two reasons: it is what an edit
   * writes, so it is never behind one; and it is the file this function is about
   * to hand to `--draft`, so asking it directly means never naming a path that
   * is not there. The resolved storyboard `render.ts` binds to is then written
   * by this very compose, at this version.
   */
  const version = draftVersionsOf(job.runId)[0] ?? 1;
  if (version !== job.version) apply({ version });

  const composeArgv = version > 1
    ? [
      '--draft', `runs/${job.runId}/storyboard.draft.v${version}.json`,
      '--run', job.runId,
      '--version', String(version),
      '--adapters', r.adapters,
      ...(r.force ? ['--force'] : []),
    ]
    : [
      '--prompt', r.prompt,
      '--style', r.styleProfile,
      '--duration', String(r.durationSec),
      '--language', r.language,
      '--aspect', r.aspect,
      '--music', r.musicBedId ?? 'null',
      '--run', job.runId,
      '--version', '1',
      '--adapters', r.adapters,
      ...(r.force ? ['--force'] : []),
    ];

  const composed = await runStep(job, 'generate.ts', composeArgv, line => {
    const patch: Partial<Job> = {};
    readProgress(line, patch);
    if (Object.keys(patch).length > 0) apply(patch);
  });

  if (cancelled()) return;

  if (!composed.ok) {
    apply({
      status: composed.blocked ? 'blocked' : 'failed',
      stage: composed.blocked ? 'refused by post-retime lint' : 'compose failed',
      endedAt: new Date().toISOString(),
      error: tail(composed.log),
    });
    return;
  }

  apply({ status: 'rendering', stage: 'gates' });

  const rendered = await runStep(
    job,
    'render.ts',
    ['--run', job.runId, '--quality', r.quality],
    line => {
      const patch: Partial<Job> = {};
      readProgress(line, patch);
      if (Object.keys(patch).length > 0) apply(patch);
    },
  );

  if (cancelled()) return;

  apply({
    status: rendered.ok ? 'done' : 'failed',
    stage: rendered.ok ? 'done' : 'render failed',
    endedAt: new Date().toISOString(),
    error: rendered.ok ? null : tail(rendered.log),
    // A finished render is by definition a view of the current draft, so this is
    // the one place staleness is cleared. Edits set it; only rendering clears it.
    ...(rendered.ok ? { outputStale: false } : {}),
  });
}
