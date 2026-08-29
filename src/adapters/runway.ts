/**
 * Runway text-to-video — footage (plan §15, Phase 8).
 *
 * Contract read from Runway's own reference on 27 August 2026:
 *   https://docs.dev.runwayml.com/api  (Text to video, Get task detail)
 *   https://docs.dev.runwayml.com/assets/outputs/
 *
 * Two published sources disagreed while this was being written — one said the
 * aspect field takes `16:9`, another said `1280:720`; one said the finished URL
 * lives in `artifacts`, another said `output`. Both disagreements were settled
 * against Runway's own pages, which say `1280:720` and `output`. That is the
 * whole reason `CLAUDE.md` asks for the reference rather than a summary of it.
 *
 * ## The shape this one has, and why it differs from elevenlabs.ts
 *
 * This is the job-based provider `types.ts` was designed for: submit returns a
 * task id immediately, the work happens elsewhere, and `poll` reports on it.
 * So unlike the ElevenLabs adapter, the §11 rule-1 machinery works exactly as
 * intended — the id is on disk before any money is spent, and a crash resumes
 * against the task the provider is still holding.
 *
 * ## Three constraints that shape the mapping
 *
 * - **`duration` is an integer from 2 to 10.** `FootageRequest` asks for a
 *   float in the same range, so the request is rounded and the *measured*
 *   duration is what the pipeline uses — `duration.measured-wins` in
 *   `adapter-check` already proves the pipeline reads the file rather than the
 *   request.
 * - **`ratio` is a pixel pair, and text-to-video offers exactly two.**
 *   `1280:720` and `720:1280`. There is no square option, so a 1:1 storyboard
 *   is refused here rather than quietly rendered as landscape.
 * - **`promptText` is capped at 1000 characters** and `FootageRequest.prompt`
 *   allows 1200. Over-length prompts are refused, not truncated: a truncated
 *   instruction still generates something, and silently generating a different
 *   shot than the storyboard asked for is the expensive kind of wrong.
 *
 * ## Output URLs expire
 *
 * Runway's outputs page: the signed URLs "will expire within 24-48 hours".
 * `fetch` downloads to the cache immediately, which is what the runner does
 * anyway — but it means a job record resumed days later can poll `SUCCEEDED`
 * and still have nothing to download. That is reported as a failure with the
 * reason rather than as a mystery 403.
 */
import type { FootageRequest, ResolvedAsset } from '../schema/storyboard.js';
import type { Adapter, CostEstimate, PollResult, SubmitResult } from './types.js';
import { makeCacheKey } from './cache.js';
import { downloadToAsset, retryableStatus, HTTP_TIMEOUT_MS } from './http-media.js';
import { keyFor } from '../ui/credentials.js';

const PROVIDER_ID = 'runway';
const API_BASE = 'https://api.dev.runwayml.com/v1';

/**
 * Required, and required to be exactly this string. Runway dates its API
 * versions and rejects a request that does not name one.
 */
const API_VERSION = '2024-11-06';

/**
 * `gen4.5` is Runway's own current model and the one this adapter is written
 * against. The endpoint also accepts `veo3.1`, `seedance2`, `hailuo3` and
 * others — Runway routes to third-party models through the same call — which is
 * worth knowing but is deliberately not exposed here: one adapter should mean
 * one contract, and a model whose limits differ belongs behind its own entry in
 * `KIND_PROVIDERS` where its own constraints can be stated.
 *
 * Part of `VERSION`, so switching models invalidates the cache.
 */
const MODEL_ID = 'gen4.5';

const ADAPTER_ID = 'runway-footage';
const VERSION = `1+${MODEL_ID}`;

/** Runway: "should not expect updates more frequent than once every five seconds". */
const MIN_POLL_MS = 5_000;

/** The documented ceiling on `promptText`, in UTF-16 code units. */
const MAX_PROMPT_CHARS = 1000;

/** Text-to-video offers exactly these two. There is no square option. */
const RATIO_BY_ASPECT: Record<string, string> = {
  '16:9': '1280:720',
  '9:16': '720:1280',
};

/**
 * PLACEHOLDER: credits per second, per model, is not in the public reference.
 *
 * It does not have to be guessed for long. Runway returns
 * `estimatedCost.credits` on the **submit response and on every poll**, so the
 * true number is known the moment a key exists — `poll` already reads it into
 * `billedCredits` below.
 *
 * This constant exists only for `estimateCost`, which has to answer before
 * anything is submitted so the UI can show a figure and `creditCeiling` can
 * refuse. 5 credits per second is the order of magnitude widely reported for
 * Gen-4 class models and is a guess until a response says otherwise.
 *
 * `poll` now returns Runway's own figure as `costCredits`, and the run reports
 * estimate against reported side by side — so the first authenticated call
 * says what this should be rather than leaving it to be argued about.
 */
const CREDITS_PER_SECOND = 5;

interface JobState {
  cacheKey: string;
  /** Set when submit failed outright; `poll` reports it and the runner retries. */
  error?: string;
  /** Set only when the stored failure is one a retry cannot help. */
  retryable?: boolean;
  /** What Runway said this task would cost. Real, not our estimate. */
  billedCredits?: number;
  /** Filled on the poll that saw SUCCEEDED. */
  outputUrl?: string;
}

const JOBS = new Map<string, JobState>();

function authHeaders(apiKey: string): Record<string, string> {
  return {
    authorization: `Bearer ${apiKey}`,
    'x-runway-version': API_VERSION,
    'content-type': 'application/json',
  };
}

function requireKey(): string {
  const apiKey = keyFor(PROVIDER_ID);
  if (!apiKey) {
    throw new Error(
      'Runway: no API key. Add one in the Settings tab, or set RUNWAY_API_KEY.\n' +
      'The key is read at the moment of authentication and never leaves this machine.',
    );
  }
  return apiKey;
}

/**
 * The pixel pair Runway wants for this storyboard's aspect.
 *
 * Refuses 1:1 rather than substituting landscape. `FRAME_SIZE` keys 1:1 from day
 * one and text-to-video does not offer it, so a square brief pointed at Runway
 * is a real dead end and saying so beats delivering the wrong shape.
 */
function ratioFor(aspect: string): string {
  const ratio = RATIO_BY_ASPECT[aspect];
  if (!ratio) {
    throw new Error(
      `Runway text-to-video has no ${aspect} output. It offers ${Object.keys(RATIO_BY_ASPECT).join(' and ')} ` +
      `(${Object.values(RATIO_BY_ASPECT).join(', ')}) and nothing square. Render this brief at 16:9 or 9:16, ` +
      'or pick a different footage provider.',
    );
  }
  return ratio;
}

/**
 * Deterministic per request, for the same reason the ElevenLabs adapter seeds:
 * the provider does not promise identical frames for a repeated seed, so this
 * buys what reproducibility the API offers and the cache does the rest.
 */
function seedFrom(cacheKey: string): number {
  return parseInt(cacheKey.slice(0, 8), 16) % 4_294_967_296;
}

/** Whole seconds inside Runway's 2..10, from a float the planner chose. */
function durationFor(requestedSec: number): number {
  return Math.min(10, Math.max(2, Math.round(requestedSec)));
}

function describeHttpFailure(status: number, body: string): string {
  const trimmed = body.trim().slice(0, 300);
  if (status === 401 || status === 403) {
    return `Runway rejected the API key (HTTP ${status}). Check the key in Settings. ${trimmed}`;
  }
  if (status === 429) {
    return `Runway rate limit or credit quota reached (HTTP 429). ${trimmed}`;
  }
  if (status === 400) {
    return `Runway rejected the request as invalid (HTTP 400) — usually a prompt, ratio or duration ` +
           `outside what ${MODEL_ID} accepts. ${trimmed}`;
  }
  return `Runway returned HTTP ${status}. ${trimmed}`;
}

export const runwayFootageAdapter: Adapter<FootageRequest> = {
  id: ADAPTER_ID,
  kind: 'footage',
  version: VERSION,
  requiresCredential: PROVIDER_ID,
  minPollIntervalMs: MIN_POLL_MS,

  cacheKey: req => makeCacheKey(ADAPTER_ID, VERSION, req),

  estimateCost: (req): CostEstimate => ({
    credits: Math.ceil(durationFor(req.options.requestedDurationSec) * CREDITS_PER_SECOND),
    // `usd` omitted rather than guessed: credits are bought in bundles at a rate
    // that depends on the plan, which this process cannot see.
  }),

  async submit(req: FootageRequest): Promise<SubmitResult> {
    const cacheKey = makeCacheKey(ADAPTER_ID, VERSION, req);
    const submittedAt = new Date().toISOString();

    // Config and contract errors first: they cost nothing to detect, and
    // retrying them three times cannot help.
    if (req.prompt.length > MAX_PROMPT_CHARS) {
      throw new Error(
        `Runway accepts a prompt of at most ${MAX_PROMPT_CHARS} characters and this one is ` +
        `${req.prompt.length}. It is refused rather than truncated, because a cut-off instruction ` +
        'still generates a shot - just not the one the storyboard asked for.',
      );
    }
    const ratio = ratioFor(req.options.aspect);
    const apiKey = requireKey();

    const body = {
      model: MODEL_ID,
      promptText: req.prompt,
      ratio,
      duration: durationFor(req.options.requestedDurationSec),
      seed: seedFrom(cacheKey),
    };

    let response: Response;
    try {
      response = await globalThis.fetch(`${API_BASE}/text_to_video`, {
        method: 'POST',
        headers: authHeaders(apiKey),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (error) {
      /*
       * No task id, so there is nothing to poll and nothing to resume against.
       * A synthetic id carries the failure to `poll`, which lets the runner's
       * bounded retry and credit ceiling govern it instead of the run dying
       * here — the same shape the ElevenLabs adapter uses.
       */
      const jobId = `runway.failed.${cacheKey.slice(0, 16)}`;
      JOBS.set(jobId, { cacheKey, error: `Runway request failed: ${(error as Error).message}` });
      return { jobId, submittedAt };
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const jobId = `runway.failed.${cacheKey.slice(0, 16)}`;
      JOBS.set(jobId, {
        cacheKey,
        error: describeHttpFailure(response.status, text),
        ...(retryableStatus(response.status) ? {} : { retryable: false }),
      });
      return { jobId, submittedAt };
    }

    const created = (await response.json()) as { id?: string; estimatedCost?: { credits?: number } };
    if (!created.id) {
      const jobId = `runway.failed.${cacheKey.slice(0, 16)}`;
      JOBS.set(jobId, { cacheKey, error: 'Runway accepted the request but returned no task id.' });
      return { jobId, submittedAt };
    }

    const state: JobState = { cacheKey };
    if (typeof created.estimatedCost?.credits === 'number') state.billedCredits = created.estimatedCost.credits;
    JOBS.set(created.id, state);

    return { jobId: created.id, submittedAt };
  },

  async poll(jobId: string): Promise<PollResult> {
    const known = JOBS.get(jobId);
    if (known?.error) {
      return { status: 'failed', error: known.error, ...(known.retryable === false ? { retryable: false } : {}) };
    }

    let apiKey: string;
    try {
      apiKey = requireKey();
    } catch (error) {
      return { status: 'failed', error: (error as Error).message };
    }

    let response: Response;
    try {
      response = await globalThis.fetch(`${API_BASE}/tasks/${encodeURIComponent(jobId)}`, {
        headers: authHeaders(apiKey),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (error) {
      // A poll that could not be made is not a task that failed. Reporting
      // `pending` lets the runner's own job deadline decide when to give up.
      return { status: 'pending' };
    }

    if (response.status === 404) {
      return { status: 'failed', error: `Runway has no task ${jobId} — it was cancelled, deleted, or has expired.` };
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      // 429 on a *poll* is throttling, not a failed generation: the task is
      // still there and asking again later is the correct response.
      if (response.status === 429) return { status: 'pending' };
      return {
        status: 'failed',
        error: describeHttpFailure(response.status, text),
        ...(retryableStatus(response.status) ? {} : { retryable: false }),
      };
    }

    const task = (await response.json()) as {
      status?: string;
      output?: string[];
      failure?: string;
      failureCode?: string;
      estimatedCost?: { credits?: number };
    };

    const state = JOBS.get(jobId) ?? { cacheKey: '' };
    if (typeof task.estimatedCost?.credits === 'number') state.billedCredits = task.estimatedCost.credits;

    switch (task.status) {
      case 'SUCCEEDED': {
        const url = task.output?.[0];
        if (!url) {
          return { status: 'failed', error: `Runway reported task ${jobId} succeeded but returned no output URL.` };
        }
        state.outputUrl = url;
        JOBS.set(jobId, state);
        const done: PollResult = { status: 'done', assetUrl: url };
        // What Runway says it charged, taken from the poll that settled the
        // job. This is the number `CREDITS_PER_SECOND` above is guessing at, so
        // the first authenticated run replaces that placeholder with a fact.
        if (typeof state.billedCredits === 'number') done.costCredits = state.billedCredits;
        return done;
      }
      case 'FAILED':
        return {
          status: 'failed',
          error: `Runway task ${jobId} failed: ${task.failure ?? task.failureCode ?? 'no reason given'}`,
        };
      // THROTTLED is queued, not broken: Runway is holding the task until there
      // is capacity, and the only correct response is to keep waiting.
      case 'THROTTLED':
      case 'PENDING':
      case 'RUNNING':
      default:
        JOBS.set(jobId, state);
        return { status: 'pending' };
    }
  },

  async fetch(jobId: string, destPath: string): Promise<ResolvedAsset> {
    const state = JOBS.get(jobId);
    const url = state?.outputUrl;
    if (!url) {
      throw new Error(`Runway: no output URL recorded for ${jobId}; poll it to completion before fetching.`);
    }

    return downloadToAsset({
      url,
      destPath,
      assetId: state?.cacheKey ?? jobId,
      kind: 'footage',
      provider: 'Runway',
      jobId,
      expiryNote: 'Output URLs expire within 24-48 hours, so a job resumed days later has nothing left to fetch.',
    });
  },
};

/** Test hook, mirroring `resetMockState`: clears per-process task memory. */
export function resetRunwayState(): void {
  JOBS.clear();
}
