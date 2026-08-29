/**
 * Google Veo text-to-video, through the Gemini API — footage (plan §15, Phase 8).
 *
 * Contract assembled on 27 August 2026 from, in order of authority:
 *   https://ai.google.dev/gemini-api/docs/video      (model id, the polling loop)
 *   https://googleapis.github.io/js-genai/release_docs/interfaces/types.GenerateVideosConfig.html
 *   the `predictLongRunning` / operations shape published by Google's own SDKs
 *
 * ## Why this one took two passes
 *
 * Google publishes **no REST sample** for Veo — the docs page ships Python and
 * JavaScript only — and the two families of source disagreed about where the
 * finished video lives. The SDKs read `response.generatedVideos[].video.uri`;
 * every REST write-up said `response.generateVideoResponse.generatedSamples[]`.
 *
 * **Both are right, at different layers.** `generatedVideos` is a client-side
 * rename the SDKs apply; the wire format is `generatedSamples`. This adapter
 * speaks the wire, so it reads `generateVideoResponse.generatedSamples`. That
 * distinction is the whole reason a summary of a contract is not a contract —
 * either name looks authoritative until you know which layer you are on.
 *
 * ## The download needs the key
 *
 * Unlike every other provider here, Veo does not return a pre-signed CDN link.
 * It returns a `files/…:download` resource **on the Gemini API itself**, so the
 * fetch has to carry `x-goog-api-key` or it is a 403. This is a known trap —
 * Firebase Genkit filed a bug titled exactly that. It is why `downloadToAsset`
 * grew a `headers` option.
 *
 * ## Confirmed, and one inference
 *
 * Endpoint, operation polling, the `generatedSamples` path and the
 * authenticated download are all corroborated by more than one independent
 * implementation. The `parameters` field *names* below come from the SDK's own
 * `GenerateVideosConfig`, which mirrors the wire object — see the PLACEHOLDER
 * on `parameters`, the single detail here that a REST reference would settle
 * outright.
 */
import type { FootageRequest, ResolvedAsset } from '../schema/storyboard.js';
import type { Adapter, CostEstimate, PollResult, SubmitResult } from './types.js';
import { makeCacheKey } from './cache.js';
import { downloadToAsset, retryableStatus, HTTP_TIMEOUT_MS } from './http-media.js';
import { keyFor } from '../ui/credentials.js';

const PROVIDER_ID = 'veo';
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

/** Named on Google's own video page. */
const MODEL_ID = 'veo-3.1-generate-preview';

const RESOLUTION = '1080p';
const ADAPTER_ID = 'veo-footage';
const VERSION = `1+${MODEL_ID}+${RESOLUTION}`;

/** Google's own sample sleeps 10s between polls. Veo is minutes of work. */
const MIN_POLL_MS = 10_000;

/**
 * `GenerateVideosConfig.aspectRatio` documents "16:9 (landscape) and 9:16
 * (portrait)" and nothing else — so, like Runway, there is no square option and
 * a 1:1 brief is refused rather than silently widened.
 */
const SUPPORTED_ASPECTS = new Set(['16:9', '9:16']);

/**
 * PLACEHOLDER: Veo is priced per second of output on Google's pricing page,
 * which the API docs do not restate, and the operation carries no cost field.
 * This is the same invented credit unit the other adapters fall back to.
 */
const CREDITS_PER_SECOND = 5;

interface JobState {
  cacheKey: string;
  error?: string;
  /** Set only when the stored failure is one a retry cannot help. */
  retryable?: boolean;
  videoUri?: string;
}

/** Keyed by the operation *name*, which is what Google gives back and polls on. */
const JOBS = new Map<string, JobState>();

function requireKey(): string {
  const apiKey = keyFor(PROVIDER_ID);
  if (!apiKey) {
    throw new Error(
      'Veo: no API key. Add a Gemini API key in the Settings tab, or set GEMINI_API_KEY.\n' +
      'Veo is served through the Gemini API, so it is a Gemini key rather than a separate one.',
    );
  }
  return apiKey;
}

const authHeaders = (apiKey: string): Record<string, string> => ({
  'x-goog-api-key': apiKey,
  'content-type': 'application/json',
});

function aspectFor(aspect: string): string {
  if (!SUPPORTED_ASPECTS.has(aspect)) {
    throw new Error(
      `Veo has no ${aspect} output. It offers ${[...SUPPORTED_ASPECTS].join(' and ')} and nothing ` +
      'square. Render this brief at 16:9 or 9:16, or pick a different footage provider — Kling is ' +
      'the one here that does 1:1.',
    );
  }
  return aspect;
}

/** Whole seconds. Veo takes a number; the storyboard asks for 2..10. */
const durationFor = (requestedSec: number): number =>
  Math.min(10, Math.max(2, Math.round(requestedSec)));

function describeHttpFailure(status: number, body: string): string {
  const trimmed = body.trim().slice(0, 300);
  if (status === 401 || status === 403) {
    return `Google rejected the API key (HTTP ${status}). Check the Gemini key in Settings. ${trimmed}`;
  }
  if (status === 429) return `Gemini API quota or rate limit reached (HTTP 429). ${trimmed}`;
  if (status === 400) {
    return `Google rejected the request as invalid (HTTP 400) — usually a parameter outside what ` +
           `${MODEL_ID} accepts. ${trimmed}`;
  }
  return `Google returned HTTP ${status}. ${trimmed}`;
}

export const veoFootageAdapter: Adapter<FootageRequest> = {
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
      const jobId = `veo.failed.${cacheKey.slice(0, 16)}`;
      JOBS.set(jobId, { cacheKey, error, ...(retryable ? {} : { retryable: false }) });
      return { jobId, submittedAt };
    };

    const aspectRatio = aspectFor(req.options.aspect);
    const apiKey = requireKey();

    const body = {
      // Google's predict shape: the prompt is an *instance*, the knobs are
      // shared `parameters`. One instance, one clip.
      instances: [{ prompt: req.prompt }],
      // PLACEHOLDER: these names come from the SDK's `GenerateVideosConfig`,
      // which mirrors the wire object rather than being it. Confirm against a
      // REST reference — a wrong key here is silently ignored rather than
      // rejected, which would mean the wrong aspect or duration coming back.
      parameters: {
        aspectRatio,
        durationSeconds: durationFor(req.options.requestedDurationSec),
        resolution: RESOLUTION,
        numberOfVideos: 1,
        // The pipeline builds its own mix and normalises it to -14 LUFS. A
        // model-generated soundtrack underneath that is not a feature.
        generateAudio: false,
      },
    };

    let response: Response;
    try {
      response = await globalThis.fetch(`${API_BASE}/models/${MODEL_ID}:predictLongRunning`, {
        method: 'POST',
        headers: authHeaders(apiKey),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (error) {
      return failed(`Veo request failed: ${(error as Error).message}`);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      return failed(describeHttpFailure(response.status, text), retryableStatus(response.status));
    }

    const operation = (await response.json()) as { name?: string };
    if (!operation.name) return failed('Veo accepted the request but returned no operation name.');

    JOBS.set(operation.name, { cacheKey });
    return { jobId: operation.name, submittedAt };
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
      // The operation *name* is already a resource path ("models/…/operations/…"),
      // so it is appended to the base rather than being an id in a template.
      response = await globalThis.fetch(`${API_BASE}/${jobId}`, {
        headers: authHeaders(apiKey),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch {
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

    const operation = (await response.json()) as {
      done?: boolean;
      error?: { message?: string; code?: number };
      response?: {
        generateVideoResponse?: {
          generatedSamples?: Array<{ video?: { uri?: string } }>;
          raiMediaFilteredReasons?: string[];
        };
      };
    };

    // A long-running operation reports completion with `done`, not a status
    // string. Absent or false means still working.
    if (!operation.done) return { status: 'pending' };

    if (operation.error) {
      return {
        status: 'failed',
        error: `Veo operation ${jobId} failed: ${operation.error.message ?? `code ${operation.error.code}`}`,
      };
    }

    const generated = operation.response?.generateVideoResponse;
    const uri = generated?.generatedSamples?.[0]?.video?.uri;
    if (!uri) {
      // A clip removed by safety filtering completes successfully with nothing
      // in it, and the reason is the only thing that explains an empty success.
      const filtered = generated?.raiMediaFilteredReasons?.join('; ');
      return {
        status: 'failed',
        error: filtered
          ? `Veo generated nothing for ${jobId}: ${filtered}`
          : `Veo reported ${jobId} done but returned no video uri.`,
      };
    }

    JOBS.set(jobId, { cacheKey: known?.cacheKey ?? '', videoUri: uri });
    return { status: 'done', assetUrl: uri };
  },

  async fetch(jobId: string, destPath: string): Promise<ResolvedAsset> {
    const state = JOBS.get(jobId);
    const uri = state?.videoUri;
    if (!uri) {
      throw new Error(`Veo: no video uri recorded for ${jobId}; poll it to done before fetching.`);
    }

    const apiKey = requireKey();

    return downloadToAsset({
      url: uri,
      destPath,
      assetId: state?.cacheKey ?? jobId,
      kind: 'footage',
      provider: 'Veo',
      jobId,
      // The one download here that is authenticated. See the module header.
      headers: { 'x-goog-api-key': apiKey },
      expiryNote: 'Veo results live on the Gemini Files API and the download must carry the API key; ' +
                  'an unauthenticated fetch of this URL is a 403 rather than a missing file.',
    });
  },
};

/** Test hook, mirroring `resetMockState`: clears per-process operation memory. */
export function resetVeoState(): void {
  JOBS.clear();
}
