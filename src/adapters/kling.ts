/**
 * Kling text-to-video — footage (plan §15, Phase 8).
 *
 * Contract read from Kling's own reference on 27 August 2026:
 *   https://kling.ai/document-api/apiReference/commonInfo   (auth, domain)
 *   https://kling.ai/document-api/api/video/3-0-turbo/text-to-video
 *
 * ## Kling does not need a key pair, despite what everyone says
 *
 * Third-party guides describe signing a JWT from an Access Key and a Secret Key,
 * and that machinery is real — but Kling's own authentication page files it
 * under "API only applicable to legacy version design standards" and states
 * that **API Key authentication must be used to call Kling AI API**, as a plain
 * `Authorization: Bearer <key>`. This adapter follows the current page.
 *
 * That correction cost a detour: the key-pair support in
 * `src/ui/credentials.ts` was built for Kling and turned out to be needed by
 * Higgsfield instead, which authenticates as `Key <id>:<secret>`.
 *
 * ## What Kling gives that the others do not
 *
 * - **Every aspect this pipeline supports.** `16:9`, `9:16` and `1:1`, where
 *   Runway's text-to-video offers only the first two. A square brief has a
 *   provider here.
 * - **1080p output.** Named unambiguously in the enum, so unlike Luma there is
 *   no guessing whether the token carries a `p`. The deliverable is 1920x1080
 *   and this is the one footage provider that can feed it natively.
 * - **A duration range that covers the storyboard.** 3 to 15 whole seconds
 *   against `FootageRequest`'s 2 to 10, so only the 2-second floor is clamped.
 *
 * ## The response envelope
 *
 * Kling wraps everything in `{ code, message, request_id, data }` and reports
 * failure as `code !== 0` **with HTTP 200**. Checking `response.ok` alone would
 * read a refusal as a success and then fail on a missing id, so `code` is
 * checked on every call.
 */
import type { FootageRequest, ResolvedAsset } from '../schema/storyboard.js';
import type { Adapter, CostEstimate, PollResult, SubmitResult } from './types.js';
import { makeCacheKey } from './cache.js';
import { downloadToAsset, retryableStatus, HTTP_TIMEOUT_MS } from './http-media.js';
import { keyFor } from '../ui/credentials.js';

const PROVIDER_ID = 'kling';

/**
 * Kling moved off `api.klingai.com`; the current page says this host is the one
 * for servers outside China, which is where this tool runs.
 */
const API_BASE = 'https://api-singapore.klingai.com';

/** In the *path*, not the body — `/text-to-video/<model>`. */
const MODEL_ID = 'kling-3.0-turbo';

/** Named in the enum, so no ambiguity about the token. */
const RESOLUTION = '1080p';

const ADAPTER_ID = 'kling-footage';
const VERSION = `1+${MODEL_ID}+${RESOLUTION}`;

/**
 * PLACEHOLDER: Kling publishes no polling cadence, so this is the same
 * conservative floor Runway asks for rather than a documented figure.
 */
const MIN_POLL_MS = 5_000;

/** Documented ceiling is 3072; the docs recommend staying under 2500. */
const MAX_PROMPT_CHARS = 2500;

/** The `duration` enum, in whole seconds. */
const MIN_DURATION_SEC = 3;
const MAX_DURATION_SEC = 15;

/**
 * PLACEHOLDER: Kling prices per generation by model, resolution and duration on
 * a separate billing page that the API reference does not restate, and the task
 * response carries no cost field to correct this from. Needs the pricing page.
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
      'Kling: no API key. Add one in the Settings tab, or set KLING_API_KEY.\n' +
      'Keys are created in the Kling AI console and are shown once, so store it when you make it.',
    );
  }
  return apiKey;
}

const authHeaders = (apiKey: string): Record<string, string> => ({
  authorization: `Bearer ${apiKey}`,
  'content-type': 'application/json',
});

/** Whole seconds inside Kling's enum. Only the 2-second floor is clamped. */
function durationFor(requestedSec: number): number {
  return Math.min(MAX_DURATION_SEC, Math.max(MIN_DURATION_SEC, Math.round(requestedSec)));
}

function describeHttpFailure(status: number, body: string): string {
  const trimmed = body.trim().slice(0, 300);
  if (status === 401 || status === 403) {
    return `Kling rejected the API key (HTTP ${status}). Check the key in Settings. ${trimmed}`;
  }
  if (status === 429) return `Kling rate limit or concurrency ceiling reached (HTTP 429). ${trimmed}`;
  return `Kling returned HTTP ${status}. ${trimmed}`;
}

/** Kling's envelope. `code` is the real status; HTTP 200 says nothing. */
interface Envelope<T> {
  code?: number;
  message?: string;
  data?: T;
}

export const klingFootageAdapter: Adapter<FootageRequest> = {
  id: ADAPTER_ID,
  kind: 'footage',
  version: VERSION,
  requiresCredential: PROVIDER_ID,
  minPollIntervalMs: MIN_POLL_MS,

  cacheKey: req => makeCacheKey(ADAPTER_ID, VERSION, req),

  estimateCost: (req): CostEstimate => ({
    credits: Math.ceil(durationFor(req.options.requestedDurationSec) * CREDITS_PER_SECOND),
  }),

  async submit(req: FootageRequest): Promise<SubmitResult> {
    const cacheKey = makeCacheKey(ADAPTER_ID, VERSION, req);
    const submittedAt = new Date().toISOString();
    const failed = (error: string, retryable = true): SubmitResult => {
      const jobId = `kling.failed.${cacheKey.slice(0, 16)}`;
      JOBS.set(jobId, { cacheKey, error, ...(retryable ? {} : { retryable: false }) });
      return { jobId, submittedAt };
    };

    if (req.prompt.length > MAX_PROMPT_CHARS) {
      throw new Error(
        `Kling recommends a prompt under ${MAX_PROMPT_CHARS} characters and this one is ` +
        `${req.prompt.length}. Refused rather than truncated: a cut-off instruction still ` +
        'generates a shot, just not the one the storyboard asked for.',
      );
    }
    const apiKey = requireKey();

    const body = {
      prompt: req.prompt,
      settings: {
        duration: durationFor(req.options.requestedDurationSec),
        resolution: RESOLUTION,
        // All three of this pipeline's aspects are in Kling's enum, so this
        // passes straight through where Runway needs a lookup table.
        aspect_ratio: req.options.aspect,
      },
      // A watermarked second copy is billed work nobody asked for, and the
      // deliverable must not carry one.
      options: { watermark_info: { enabled: false } },
    };

    let response: Response;
    try {
      response = await globalThis.fetch(`${API_BASE}/text-to-video/${MODEL_ID}`, {
        method: 'POST',
        headers: authHeaders(apiKey),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (error) {
      return failed(`Kling request failed: ${(error as Error).message}`);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      return failed(describeHttpFailure(response.status, text), retryableStatus(response.status));
    }

    const envelope = (await response.json()) as Envelope<{ id?: string; status?: string }>;
    if (envelope.code !== 0) {
      return failed(`Kling refused the request (code ${envelope.code}): ${envelope.message ?? 'no message'}`);
    }
    const id = envelope.data?.id;
    if (!id) return failed('Kling accepted the request but returned no task id.');

    JOBS.set(id, { cacheKey });
    return { jobId: id, submittedAt };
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
      // `task_ids`, not `external_task_ids`: this is the id Kling generated.
      // The two cannot be combined in one query.
      response = await globalThis.fetch(
        `${API_BASE}/tasks?task_ids=${encodeURIComponent(jobId)}`,
        { headers: authHeaders(apiKey), signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) },
      );
    } catch {
      // A poll that could not be made is not a task that failed.
      return { status: 'pending' };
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

    const envelope = (await response.json()) as Envelope<Array<{
      id?: string;
      status?: string;
      message?: string;
      outputs?: Array<{ type?: string; url?: string; duration?: string }>;
    }>>;

    if (envelope.code !== 0) {
      return { status: 'failed', error: `Kling query failed (code ${envelope.code}): ${envelope.message ?? 'no message'}` };
    }

    // A batch endpoint asked for one id. An empty array means Kling has no such
    // task, which is a real failure rather than something to keep waiting for.
    const task = envelope.data?.find(entry => entry.id === jobId) ?? envelope.data?.[0];
    if (!task) return { status: 'failed', error: `Kling has no task ${jobId}.` };

    switch (task.status) {
      case 'succeeded': {
        const video = task.outputs?.find(output => output.type === 'video' && output.url);
        if (!video?.url) {
          return { status: 'failed', error: `Kling reported ${jobId} succeeded but returned no video output.` };
        }
        JOBS.set(jobId, { cacheKey: known?.cacheKey ?? '', videoUrl: video.url });
        return { status: 'done', assetUrl: video.url };
      }
      case 'failed':
        return { status: 'failed', error: `Kling task ${jobId} failed: ${task.message ?? 'no reason given'}` };
      // submitted, processing, and anything they add later.
      default:
        return { status: 'pending' };
    }
  },

  async fetch(jobId: string, destPath: string): Promise<ResolvedAsset> {
    const state = JOBS.get(jobId);
    const url = state?.videoUrl;
    if (!url) {
      throw new Error(`Kling: no output URL recorded for ${jobId}; poll it to succeeded before fetching.`);
    }

    return downloadToAsset({
      url,
      destPath,
      assetId: state?.cacheKey ?? jobId,
      kind: 'footage',
      provider: 'Kling',
      jobId,
      expiryNote: 'Kling clears generated results after 30 days, and its URLs are hotlink-protected.',
    });
  },
};

/** Test hook, mirroring `resetMockState`: clears per-process task memory. */
export function resetKlingState(): void {
  JOBS.clear();
}
