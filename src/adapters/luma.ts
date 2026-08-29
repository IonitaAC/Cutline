/**
 * Luma Dream Machine text-to-video — footage (plan §15, Phase 8).
 *
 * Contract read from Luma's own reference on 27 August 2026:
 *   https://docs.lumalabs.ai/docs/video-generation
 *   https://docs.lumalabs.ai/docs/python-video-generation  (the polling loop)
 *
 * Job-based like Runway: POST returns an id, GET reports on it. So the §11
 * rule-1 machinery works as designed and the id reaches disk before any spend.
 *
 * ## Differences from Runway that the mapping has to absorb
 *
 * - **`duration` is a string with a unit** — `"5s"`, not `5`. Sending the
 *   integer is a 4xx, and it is the kind of mistake that looks like a bug in
 *   this repo rather than a mismatch with theirs.
 * - **`aspect_ratio` is a plain ratio** — `"16:9"` — where Runway wants a pixel
 *   pair. The two providers spell the same idea differently, which is exactly
 *   the sort of thing the adapter layer exists to absorb.
 * - **`state` has no documented enum.** Luma's own polling example tests for
 *   `completed` and `failed` and treats everything else as still running, so
 *   that is what this does. Anything unrecognised is `pending`, which is the
 *   safe direction: the runner's own job deadline ends a task that never
 *   settles, whereas treating an unknown state as failure would burn a retry
 *   and pay twice.
 *
 * ## A deprecation risk worth knowing
 *
 * Luma's docs carry a banner pointing at a newer "Luma Agents API" and describe
 * this one as the place to "create and manage API access". The
 * `dream-machine/v1` endpoints below are what their current reference documents
 * and what their own SDK calls, so that is what this is written against — but
 * if this adapter starts 404ing, the migration target is named in that banner
 * rather than being a mystery.
 */
import type { FootageRequest, ResolvedAsset } from '../schema/storyboard.js';
import type { Adapter, CostEstimate, PollResult, SubmitResult } from './types.js';
import { makeCacheKey } from './cache.js';
import { downloadToAsset, retryableStatus, HTTP_TIMEOUT_MS } from './http-media.js';
import { keyFor } from '../ui/credentials.js';

const PROVIDER_ID = 'luma';
const API_BASE = 'https://api.lumalabs.ai/dream-machine/v1';

/** `ray-2` is the quality model; `ray-flash-2` is the fast one. */
const MODEL_ID = 'ray-2';

/**
 * `720p`, not `1080p`, and deliberately.
 *
 * Luma's page lists the options as "540p, 720p, 1080, 4k" — with `1080`
 * written without the `p` that the other three carry. That is either a typo or
 * the actual token, and the difference is a 4xx on every request. `720p` is
 * unambiguous in the same sentence, so it is what this sends until someone with
 * a key can settle the other spelling.
 *
 * PLACEHOLDER: confirm whether 1080 output is `"1080p"` or `"1080"`, then raise
 * this — the deliverable is 1920x1080 and upscaled 720p footage is visibly that.
 */
const RESOLUTION = '720p';

const ADAPTER_ID = 'luma-footage';
const VERSION = `1+${MODEL_ID}+${RESOLUTION}`;

/** Luma's own example sleeps 3s between polls. */
const MIN_POLL_MS = 3_000;

/**
 * PLACEHOLDER: the allowed `duration` values are not enumerated in the docs.
 *
 * The examples only ever show `"5s"`. Ray-2 is widely described as offering 5
 * and 9 second clips, and this rounds a request to the nearest of the two — so
 * a wrong guess costs a clip of the wrong length, which `duration.measured-wins`
 * absorbs, rather than a failed run.
 */
const ALLOWED_DURATIONS_SEC = [5, 9];

/**
 * PLACEHOLDER: Luma prices per generation by model and resolution and publishes
 * no per-call figure in the API reference. This is a stand-in so `estimateCost`
 * can answer before a submit; unlike Runway, Luma returns no cost on the task,
 * so this one cannot be corrected from a response and needs the pricing page.
 */
const CREDITS_PER_SECOND = 5;

interface JobState {
  cacheKey: string;
  error?: string;
  /** Set only when the stored failure is one a retry cannot help. */
  retryable?: boolean;
  videoUrl?: string;
}

const JOBS = new Map<string, JobState>();

function requireKey(): string {
  const apiKey = keyFor(PROVIDER_ID);
  if (!apiKey) {
    throw new Error(
      'Luma: no API key. Add one in the Settings tab, or set LUMA_API_KEY.\n' +
      'Keys are issued at https://platform.lumalabs.ai/ and never leave this machine.',
    );
  }
  return apiKey;
}

function authHeaders(apiKey: string): Record<string, string> {
  return {
    authorization: `Bearer ${apiKey}`,
    accept: 'application/json',
    'content-type': 'application/json',
  };
}

/** Nearest allowed clip length, as the `"5s"` string the API wants. */
function durationFor(requestedSec: number): string {
  const nearest = ALLOWED_DURATIONS_SEC.reduce((best, candidate) =>
    Math.abs(candidate - requestedSec) < Math.abs(best - requestedSec) ? candidate : best);
  return `${nearest}s`;
}

function describeHttpFailure(status: number, body: string): string {
  const trimmed = body.trim().slice(0, 300);
  if (status === 401 || status === 403) {
    return `Luma rejected the API key (HTTP ${status}). Check the key in Settings. ${trimmed}`;
  }
  if (status === 429) return `Luma rate limit reached (HTTP 429). ${trimmed}`;
  if (status === 400) {
    return `Luma rejected the request as invalid (HTTP 400) — check duration, aspect_ratio and ` +
           `resolution against what ${MODEL_ID} accepts. ${trimmed}`;
  }
  return `Luma returned HTTP ${status}. ${trimmed}`;
}

export const lumaFootageAdapter: Adapter<FootageRequest> = {
  id: ADAPTER_ID,
  kind: 'footage',
  version: VERSION,
  requiresCredential: PROVIDER_ID,
  minPollIntervalMs: MIN_POLL_MS,

  cacheKey: req => makeCacheKey(ADAPTER_ID, VERSION, req),

  estimateCost: (req): CostEstimate => ({
    credits: Math.ceil(
      parseInt(durationFor(req.options.requestedDurationSec), 10) * CREDITS_PER_SECOND,
    ),
  }),

  async submit(req: FootageRequest): Promise<SubmitResult> {
    const cacheKey = makeCacheKey(ADAPTER_ID, VERSION, req);
    const submittedAt = new Date().toISOString();
    const failed = (error: string, retryable = true): SubmitResult => {
      const jobId = `luma.failed.${cacheKey.slice(0, 16)}`;
      JOBS.set(jobId, { cacheKey, error, ...(retryable ? {} : { retryable: false }) });
      return { jobId, submittedAt };
    };

    const apiKey = requireKey();

    const body = {
      prompt: req.prompt,
      model: MODEL_ID,
      resolution: RESOLUTION,
      duration: durationFor(req.options.requestedDurationSec),
      aspect_ratio: req.options.aspect,
      // A promo shot that snaps back to its first frame reads as a glitch in a
      // cut, not as a loop. The storyboard decides shot length; this must not.
      loop: false,
    };

    let response: Response;
    try {
      response = await globalThis.fetch(`${API_BASE}/generations`, {
        method: 'POST',
        headers: authHeaders(apiKey),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (error) {
      return failed(`Luma request failed: ${(error as Error).message}`);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      return failed(describeHttpFailure(response.status, text), retryableStatus(response.status));
    }

    const created = (await response.json()) as { id?: string };
    if (!created.id) return failed('Luma accepted the request but returned no generation id.');

    JOBS.set(created.id, { cacheKey });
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
      response = await globalThis.fetch(`${API_BASE}/generations/${encodeURIComponent(jobId)}`, {
        headers: authHeaders(apiKey),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch {
      // A poll that could not be made is not a generation that failed.
      return { status: 'pending' };
    }

    if (response.status === 404) {
      return { status: 'failed', error: `Luma has no generation ${jobId}.` };
    }
    if (!response.ok) {
      if (response.status === 429) return { status: 'pending' };
      const text = await response.text().catch(() => '');
      return {
        status: 'failed',
        error: describeHttpFailure(response.status, text),
        ...(retryableStatus(response.status) ? {} : { retryable: false }),
      };
    }

    const generation = (await response.json()) as {
      state?: string;
      failure_reason?: string;
      assets?: { video?: string };
    };

    if (generation.state === 'failed') {
      return {
        status: 'failed',
        error: `Luma generation ${jobId} failed: ${generation.failure_reason ?? 'no reason given'}`,
      };
    }
    if (generation.state === 'completed') {
      const url = generation.assets?.video;
      if (!url) {
        return { status: 'failed', error: `Luma reported ${jobId} completed but returned no video URL.` };
      }
      JOBS.set(jobId, { cacheKey: known?.cacheKey ?? '', videoUrl: url });
      return { status: 'done', assetUrl: url };
    }

    // Everything else — queued, dreaming, whatever they add next — is still
    // running. See the header: unknown means wait, never means failed.
    return { status: 'pending' };
  },

  async fetch(jobId: string, destPath: string): Promise<ResolvedAsset> {
    const state = JOBS.get(jobId);
    const url = state?.videoUrl;
    if (!url) {
      throw new Error(`Luma: no output URL recorded for ${jobId}; poll it to completion before fetching.`);
    }

    return downloadToAsset({
      url,
      destPath,
      assetId: state?.cacheKey ?? jobId,
      kind: 'footage',
      provider: 'Luma',
      jobId,
      expiryNote: 'Luma serves results from a signed CDN URL that does not live indefinitely.',
    });
  },
};

/** Test hook, mirroring `resetMockState`: clears per-process generation memory. */
export function resetLumaState(): void {
  JOBS.clear();
}
