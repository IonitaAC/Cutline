/**
 * The queue on disk.
 *
 * `PHASE-7-SPEC.md` §3: persist as JSON, not in memory, so a server restart
 * mid-render does not orphan the run. The `runs/` directory is already the
 * durable record of what happened, so this file only has to hold ordering and
 * status — it never becomes a second copy of the artifacts, which is the failure
 * mode `README` describes for `composed.json` and the manifest merge.
 *
 * It lives under `runs/`, which is gitignored, and that is right: a queue is
 * machine-local scheduling state. The things worth keeping across machines —
 * the approved baseline, the goldens, the review ledger — are all tracked
 * elsewhere and none of them are here.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Queue, isRunning, isTerminal, type Job } from './job.js';
import { fromRoot } from '../util/paths.js';
import { parseOrThrow } from '../util/zod.js';

export const QUEUE_PATH = ['runs', 'queue.json'] as const;

const queueFile = (): string => fromRoot(...QUEUE_PATH);

export function loadQueue(): Queue {
  const file = queueFile();
  if (!fs.existsSync(file)) return { schemaVersion: 1, jobs: [] };
  return parseOrThrow(Queue, JSON.parse(fs.readFileSync(file, 'utf-8')), QUEUE_PATH.join('/'));
}

/**
 * Write via a temporary file and rename.
 *
 * A plain `writeFileSync` can be interrupted halfway and leave truncated JSON,
 * which on the next start is indistinguishable from a corrupt queue and loses
 * every job in it. `rename` within a directory is atomic on both platforms this
 * runs on, so a reader sees either the old file or the new one and never a
 * half-written one. This matters more than usual here because the thing the
 * queue is *for* is surviving an interruption.
 */
export function saveQueue(queue: Queue): void {
  const file = queueFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(queue, null, 2)}\n`, 'utf-8');
  fs.renameSync(temp, file);
}

export function upsert(job: Job): Queue {
  const queue = loadQueue();
  const index = queue.jobs.findIndex(j => j.id === job.id);
  const jobs = index >= 0
    ? queue.jobs.map(j => (j.id === job.id ? job : j))
    : [...queue.jobs, job];
  const next: Queue = { ...queue, jobs };
  saveQueue(next);
  return next;
}

export function getJob(id: string): Job | null {
  return loadQueue().jobs.find(j => j.id === id) ?? null;
}

/**
 * Mark anything that was running as `interrupted`.
 *
 * Called once at startup, and it is the whole reason the queue is on disk.
 *
 * **Never resumes and never completes.** HANDOFF §5 records what happens when a
 * pipeline guesses at this: on 26 July a job left `pending` at process death was
 * resubmitted rather than resumed, and a real provider would have been billed
 * twice. The same reasoning applies with more force here, because a render that
 * died halfway may have written a partial MP4 that looks like a finished one.
 *
 * So the job stops, says what happened, and waits for a person to ask again.
 * `attempts` is untouched — nobody asked for anything yet.
 */
export function reconcileOnStartup(): { queue: Queue; interrupted: Job[] } {
  const queue = loadQueue();
  const interrupted: Job[] = [];

  const jobs = queue.jobs.map((job): Job => {
    if (!isRunning(job.status)) return job;
    const next: Job = {
      ...job,
      status: 'interrupted',
      stage: 'interrupted by a server restart',
      endedAt: new Date().toISOString(),
      error:
        `The server stopped while this job was ${job.status}. It has not been resumed: ` +
        `a partially rendered file can look like a finished one, so the safe answer is ` +
        `to ask again rather than to guess. Retry to run it from the start.`,
    };
    interrupted.push(next);
    return next;
  });

  const next: Queue = { ...queue, jobs };
  if (interrupted.length > 0) saveQueue(next);
  return { queue: next, interrupted };
}

/**
 * Forget one job, or every finished one.
 *
 * Only ever removes the *row*. `runs/<runId>/` and `renders/` are untouched, so
 * nothing that took minutes to produce is lost by tidying a list — which is the
 * property that makes it safe to offer as a one-click action.
 */
export function removeJob(id: string): void {
  const queue = loadQueue();
  saveQueue({ ...queue, jobs: queue.jobs.filter(j => j.id !== id) });
}

export function removeFinished(): number {
  const queue = loadQueue();
  const keep = queue.jobs.filter(j => !isTerminal(j.status));
  saveQueue({ ...queue, jobs: keep });
  return queue.jobs.length - keep.length;
}

/** The next job to run, or null. Oldest first — a queue, not a stack. */
export function nextQueued(queue: Queue): Job | null {
  return queue.jobs.find(j => j.status === 'queued') ?? null;
}
