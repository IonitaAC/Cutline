/**
 * Seedance text-to-video — footage, via BytePlus ModelArk (plan §15, Phase 8).
 *
 * Contract read from BytePlus's own reference on 27 August 2026:
 *   https://docs.byteplus.com/en/docs/ModelArk/1520757  (create a task)
 *   https://docs.byteplus.com/en/docs/ModelArk/1521309  (retrieve a task)
 *
 * The BytePlus host, not Volcengine's `ark.cn-beijing.volces.com`: this is the
 * international endpoint, and it is the one a person installing this tool
 * outside China can actually sign up for.
 *
 * ## The only provider here that can price itself honestly
 *
 * BytePlus publishes a per-second price, so `estimateCost` returns a real `usd`
 * rather than the invented credit unit every other adapter falls back to. That
 * matters more than it sounds: `CostEstimate.usd` is the only figure that means
 * the same thing across providers, and this is the first adapter that can fill
 * it in from a documented number instead of a guess.
 *
 * **It is also, by a wide margin, the most expensive option here.** Seedance
 * 2.5 at 1080p is around USD 0.41 per second, so a single 5-second shot is
 * about two dollars and a promo with six generated shots is around twelve.
 * Seedance 2.0 fast and 2.0 mini are roughly a quarter and a tenth of that at
 * 720p. The model is a constant below precisely so that choice is visible and
 * deliberate rather than buried.
 *
 * ## Two settings that are wrong by default for this pipeline
 *
 * - **`generate_audio` defaults to `true`.** Seedance will score the clip, and
 *   this pipeline builds its own mix — a music bed, a voice-over, SFX, all
 *   normalised to −14 LUFS. A second uninvited soundtrack under that is not a
 *   feature, so it is switched off.
 * - **`watermark` defaults to `false`**, which is already right, and is set
 *   explicitly anyway so a change of default cannot put a watermark into
 *   someone's deliverable.
 *
 * ## Output URLs expire in 24 hours
 *
 * Documented, unlike most of the others, along with a limit of 100 downloads
 * per URL. `fetch` pulls the bytes into the cache immediately; a job record
 * resumed the next day has nothing left to fetch and says so.
 */
import type { FootageRequest, ResolvedAsset } from '../schema/storyboard.js';
import type { Adapter, CostEstimate, PollResult, SubmitResult } from './types.js';
import { makeCacheKey } from './cache.js';
import { downloadToAsset, retryableStatus, HTTP_TIMEOUT_MS } from './http-media.js';
import { keyFor } from '../ui/credentials.js';

const PROVIDER_ID = 'seedance';
const API_BASE = 'https://ark.ap-southeast.bytepluses.com/api/v3';

/**
 * Named in BytePlus's own create example. Their retrieve example shows
 * `dreamina-seedance-2-0-260128`, which is the previous generation and cheaper;
 * `-2-0-fast` and `-2-0-mini` are cheaper still. See the header on cost.
 *
 * Part of `VERSION`, so switching models invalidates every asset cached under
 * the old one.
 */
const MODEL_ID = 'dreamina-seedance-2-5-260628';

const RESOLUTION = '1080p';
const ADAPTER_ID = 'seedance-footage';
const VERSION = `1+${MODEL_ID}+${RESOLUTION}`;

/** PLACEHOLDER: BytePlus publishes no polling cadence; this is conservative. */
const MIN_POLL_MS = 5_000;

/** Documented capability: 2 to 12 seconds, 24fps. Covers our 2..10 outright. */
const MIN_DURATION_SEC = 2;
const MAX_DURATION_SEC = 12;

/**
 * USD per second at 1080p, from BytePlus's own pricing note.
 *
 * PLACEHOLDER — but a narrow one. 0.41 is the *discounted* 1080p rate running
 * to 17 September 2026; list price is higher and is not stated on the API page.
 * So this under-estimates after that date rather than over-estimating, which is
 * the wrong direction for a number someone decides to spend against. Replace it
 * with the list price from the pricing page.
 */
const USD_PER_SECOND = 0.41;

/**
 * PLACEHOLDER: the same invented unit every other adapter uses, kept only so
 * `creditCeiling` has something to compare. `usd` above is the real number.
 * See the note in `elevenlabs.ts` about the ceiling summing incomparable units.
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
      'Seedance: no API key. Add one in the Settings tab, or set SEEDANCE_API_KEY.\n' +
      'This is a BytePlus ModelArk API key (their docs call it ARK_API_KEY).',
    );
  }
  return apiKey;
}

const authHeaders = (apiKey: string): Record<string, string> => ({
  authorization: `Bearer ${apiKey}`,
  'content-type': 'application/json',
});

/** Whole seconds inside Seedance's 2..12. Nothing this pipeline asks is clamped. */
function durationFor(requestedSec: number): number {
  return Math.min(MAX_DURATION_SEC, Math.max(MIN_DURATION_SEC, Math.round(requestedSec)));
}

function describeHttpFailure(status: number, body: string): string {
  const trimmed = body.trim().slice(0, 300);
  if (status === 401 || status === 403) {
    return `Seedance rejected the API key (HTTP ${status}). Check the key in Settings. ${trimmed}`;
  }
  if (status === 429) return `Seedance rate limit or quota reached (HTTP 429). ${trimmed}`;
  return `Seedance returned HTTP ${status}. ${trimmed}`;
}

export const seedanceFootageAdapter: Adapter<FootageRequest> = {
  id: ADAPTER_ID,
  kind: 'footage',
  version: VERSION,
  requiresCredential: PROVIDER_ID,
  minPollIntervalMs: MIN_POLL_MS,

  cacheKey: req => makeCacheKey(ADAPTER_ID, VERSION, req),

  estimateCost: (req): CostEstimate => {
    const seconds = durationFor(req.options.requestedDurationSec);
    return {
      credits: Math.ceil(seconds * CREDITS_PER_SECOND),
      // The one adapter that can answer this from a published figure.
      usd: Math.round(seconds * USD_PER_SECOND * 100) / 100,
    };
  },

  async submit(req: FootageRequest): Promise<SubmitResult> {
    const cacheKey = makeCacheKey(ADAPTER_ID, VERSION, req);
    const submittedAt = new Date().toISOString();
    const failed = (error: string, retryable = true): SubmitResult => {
      const jobId = `seedance.failed.${cacheKey.slice(0, 16)}`;
      JOBS.set(jobId, { cacheKey, error, ...(retryable ? {} : { retryable: false }) });
      return { jobId, submittedAt };
    };

    const apiKey = requireKey();

    const body = {
      model: MODEL_ID,
      // Pure text-to-video is a single text part. The same array carries
      // `image_url` and `video_url` reference parts, which this does not use.
      content: [{ type: 'text', text: req.prompt }],
      resolution: RESOLUTION,
      ratio: req.options.aspect,
      duration: durationFor(req.options.requestedDurationSec),
      // See the header: both of these are deliberate, not defaults.
      generate_audio: false,
      watermark: false,
      output_format: 'mp4',
    };

    let response: Response;
    try {
      response = await globalThis.fetch(`${API_BASE}/contents/generations/tasks`, {
        method: 'POST',
        headers: authHeaders(apiKey),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (error) {
      return failed(`Seedance request failed: ${(error as Error).message}`);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      return failed(describeHttpFailure(response.status, text), retryableStatus(response.status));
    }

    const created = (await response.json()) as { id?: string; error?: { message?: string } };
    if (created.error?.message) return failed(`Seedance refused the request: ${created.error.message}`);
    if (!created.id) return failed('Seedance accepted the request but returned no task id.');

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
      response = await globalThis.fetch(
        `${API_BASE}/contents/generations/tasks/${encodeURIComponent(jobId)}`,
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

    const task = (await response.json()) as {
      status?: string;
      content?: { video_url?: string };
      error?: { message?: string; code?: string } | null;
    };

    switch (task.status) {
      case 'succeeded': {
        const url = task.content?.video_url;
        if (!url) {
          return { status: 'failed', error: `Seedance reported ${jobId} succeeded but returned no video_url.` };
        }
        JOBS.set(jobId, { cacheKey: known?.cacheKey ?? '', videoUrl: url });
        return { status: 'done', assetUrl: url };
      }
      case 'failed':
      case 'cancelled':
      case 'canceled':
        return {
          status: 'failed',
          error: `Seedance task ${jobId} ${task.status}: ${task.error?.message ?? task.error?.code ?? 'no reason given'}`,
        };
      // queued, running, and anything added later.
      default:
        return { status: 'pending' };
    }
  },

  async fetch(jobId: string, destPath: string): Promise<ResolvedAsset> {
    const state = JOBS.get(jobId);
    const url = state?.videoUrl;
    if (!url) {
      throw new Error(`Seedance: no video URL recorded for ${jobId}; poll it to succeeded before fetching.`);
    }

    return downloadToAsset({
      url,
      destPath,
      assetId: state?.cacheKey ?? jobId,
      kind: 'footage',
      provider: 'Seedance',
      jobId,
      expiryNote: 'Seedance video URLs are valid for 24 hours and cap at 100 downloads, so a job ' +
                  'resumed the next day must be regenerated rather than re-fetched.',
    });
  },
};

/** Test hook, mirroring `resetMockState`: clears per-process task memory. */
export function resetSeedanceState(): void {
  JOBS.clear();
}
