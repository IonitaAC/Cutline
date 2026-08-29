/**
 * What a job is — Phase 7, step 1.
 *
 * One job is one run, and it maps onto what already exists under
 * `runs/<runId>/`. That is what makes the queue cheap: it does not own the
 * artifacts, it owns *ordering and status*, and everything it reports can be
 * traced back to a directory a person can open.
 *
 * ## The states, and why `blocked` is not `failed`
 *
 * ```
 * queued → composing → rendering → done
 *              ↓           ↓
 *           blocked      failed
 *              ↓           ↓
 *          (decide)     (retry)
 * ```
 *
 * `blocked` means the post-retime linter refused: the storyboard exists,
 * `index.html` was written, and there is something to look at and a decision to
 * make. `PHASE-7-SPEC.md` §6 is about this state specifically, because it is the
 * one most likely to be shown as a crash when it is nothing of the sort — most
 * blocked jobs are a rhythm nit nobody watching would notice, and `--force` is a
 * legitimate answer.
 *
 * `failed` means the pipeline could not finish: a frame-extraction abort, a
 * missing fixture, ffprobe off PATH. Always retryable.
 *
 * `interrupted` is its own state and exists because of a bug this project has
 * already had once. HANDOFF §5, 26 July: a job left `pending` when the process
 * died was **resubmitted rather than resumed**, so the provider would have been
 * paid twice. The rule that came out of it applies here — on restart, a job that
 * was running is marked `interrupted` and waits for a person. It is never
 * silently resumed and never quietly counted as done.
 */
import { z } from 'zod';

/**
 * Did this child stop because the linter refused, rather than because it broke?
 *
 * `generate.ts` writes index.html and *then* exits non-zero when post-retime lint
 * found an error, so the exit code alone cannot tell a refusal from a crash. The
 * difference is the whole of `blocked` versus `failed`, and two callers need it —
 * the runner, which is composing, and the edit loop, whose recompose is the same
 * child and inherits the same verdict. It lives here because it is vocabulary
 * about the pipeline's output that neither of them owns.
 */
export const refusedByLint = (log: string): boolean =>
  /Post-retime lint found \d+ error/.test(log);

export const JobStatus = z.enum([
  'queued',
  'composing',
  'blocked',
  'rendering',
  'done',
  'failed',
  'interrupted',
  'cancelled',
]);
export type JobStatus = z.infer<typeof JobStatus>;

/** Statuses where nothing more will happen without someone asking. */
export const TERMINAL: readonly JobStatus[] = [
  'blocked', 'done', 'failed', 'interrupted', 'cancelled',
] as const;

/** Statuses where a child process should be alive. */
export const RUNNING: readonly JobStatus[] = ['composing', 'rendering'] as const;

export const isTerminal = (s: JobStatus): boolean => TERMINAL.includes(s);
export const isRunning = (s: JobStatus): boolean => RUNNING.includes(s);

/**
 * Exactly the parameters `scripts/generate.ts` takes, and no others.
 *
 * A one-to-one mapping onto flags that already exist, so the form invents
 * nothing and the UI cannot drift from what the pipeline accepts.
 */
export const JobRequest = z.object({
  prompt: z.string().min(1),
  styleProfile: z.string().min(1),
  durationSec: z.number().int().min(30).max(120),
  language: z.string().min(1).default('en'),
  aspect: z.string().min(1).default('16:9'),
  /** `null` is a legal value and means "no bed", not "unset". */
  musicBedId: z.string().nullable().default(null),
  adapters: z.string().min(1).default('mock'),
  /**
   * Render past a post-retime lint error.
   *
   * Set by the "render it anyway" button on a blocked job, never by the new-job
   * form: forcing before anything has been refused is not a choice anyone can
   * make meaningfully.
   */
  force: z.boolean().default(false),
  quality: z.enum(['draft', 'standard', 'high']).default('draft'),
});
export type JobRequest = z.infer<typeof JobRequest>;

export const Job = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  request: JobRequest,
  status: JobStatus,
  /**
   * Whatever the child process last said it was doing, verbatim.
   *
   * Free text on purpose. `PHASE-7-SPEC.md` §2: show the stage, not a
   * percentage. The pipeline emits real stage boundaries and a made-up
   * percentage over a six-minute render teaches the user that the estimate is a
   * lie.
   */
  stage: z.string().default('waiting'),
  createdAt: z.string(),
  startedAt: z.string().nullable().default(null),
  endedAt: z.string().nullable().default(null),
  /** Set on `blocked` and `failed`. The pipeline's own message, not a summary. */
  error: z.string().nullable().default(null),
  /** Which adapter set made the media. Never inferred — always carried. */
  provenance: z.string().nullable().default(null),
  /** Relative path to the finished MP4, once there is one. */
  output: z.string().nullable().default(null),
  /**
   * The MP4 named by `output` is older than the draft on disk.
   *
   * An edit patches the draft and recomposes; it does not re-render, so the file
   * is a view of a cut that no longer exists. The first version of this said so
   * by setting `output` back to `null`, which was the wrong instrument: it also
   * took away the edit box, the undo button and the only render there was to
   * compare against, so a job could be edited exactly once and never edited
   * back. Staleness is a fact *about* an output, so it is a field beside it.
   */
  outputStale: z.boolean().default(false),
  /** Seconds of video, from the composed storyboard. */
  durationSec: z.number().nullable().default(null),
  /**
   * Which storyboard version this job is on. Edits bump it; nothing else does.
   *
   * Carried because a job is not only its request once it has been edited. The
   * first version of the runner always composed from the prompt at v1, which is
   * right exactly once: after an edit the run holds a v2 draft, `render.ts`
   * binds to the *highest* version it finds, and recomposing v1 underneath it
   * produces v1's picture with v2's sound. That is caught — the version binding
   * refuses it, and its message says why a duration guard cannot — but being
   * caught by a gate is not the same as being right, and it left the edit loop
   * with no working render button at all.
   */
  version: z.number().int().min(1).default(1),
  /** How many times a person has asked for this job again. */
  attempts: z.number().int().min(1).default(1),
  /**
   * Credits the generation step actually spent.
   *
   * Zero on mock and on fixtures, and that is the reason to carry it now rather
   * than when it stops being zero: a field that first appears on the day real
   * Kling keys arrive is a field nobody has ever seen be correct.
   */
  credits: z.number().nullable().default(null),
});
export type Job = z.infer<typeof Job>;

export const Queue = z.object({
  schemaVersion: z.literal(1),
  jobs: z.array(Job).default([]),
});
export type Queue = z.infer<typeof Queue>;
