/**
 * HeyGen avatar video — the talking head (plan §15, Phase 8).
 *
 * Contract read from HeyGen's own reference on 27 August 2026:
 *   https://developers.heygen.com/reference/create-video.md
 *   https://developers.heygen.com/reference/get-video.md
 *
 * **Written against v3, not v2.** Most guides and every older example use
 * `POST /v2/video/generate` with its nested `video_inputs[].character` /
 * `.voice` shape. HeyGen's own docs describe v2 as the Legacy AI Studio API and
 * say it will be deprecated; v3 is a flat body and is what their current
 * reference documents. Writing the adapter against the version that is on its
 * way out would be work with a known expiry date.
 *
 * ## The one kind that arrives finished
 *
 * `AvatarRequest.script` is words a person will say, and HeyGen returns video
 * with the speech already in it — so unlike footage, an avatar asset carries its
 * own audio and `hasAudio` on the probed result is expected to be true. That is
 * the same shape `mock-avatar` produces (`withAudio: true` in `mock.ts`), so
 * nothing downstream has to change.
 *
 * **The script must be in the storyboard's language.** HANDOFF §8: a footage
 * *prompt* is an instruction to a model and stays English, but a script is
 * dialogue and has to be the language the video is in. Seven of the ten eval
 * briefs are Romanian, so the voice chosen in Settings has to be one that
 * speaks it - which is why the picker shows each voice's language.
 *
 * ## Two ids this adapter cannot invent
 *
 * `avatar_id` and `voice_id` are account-specific: they name an avatar someone
 * created or licensed and a voice they have access to. There is no universal
 * default, and picking a wrong one costs money and returns a stranger reading
 * your script. Both are chosen in Settings from a list read off the account
 * (`src/adapters/catalogue.ts`), and refused at submit if still unset.
 */
import type { AvatarRequest, ResolvedAsset } from '../schema/storyboard.js';
import type { Adapter, CostEstimate, PollResult, SubmitResult } from './types.js';
import { makeCacheKey } from './cache.js';
import { downloadToAsset, retryableStatus, HTTP_TIMEOUT_MS } from './http-media.js';
import { keyFor } from '../ui/credentials.js';
import { selectionFor } from '../ui/preferences.js';

const PROVIDER_ID = 'heygen';
const API_BASE = 'https://api.heygen.com/v3';

const ADAPTER_ID = 'heygen-avatar';
const RESOLUTION = '1080p';
const VERSION = `1+v3+${RESOLUTION}`;

/**
 * PLACEHOLDER: HeyGen publishes no polling cadence. An avatar render is minutes
 * of work, so five seconds is conservative rather than measured.
 */
const MIN_POLL_MS = 5_000;

/**
 * PLACEHOLDER: HeyGen bills in credits per minute of finished video on a plan
 * that the API reference does not restate, and the create response carries no
 * cost field to correct this from. Needs the pricing page.
 *
 * Priced off the script rather than a requested duration, because an avatar
 * shot is `vo_driven`: its length is however long the words take, which is why
 * `mock-avatar` estimates the same way.
 */
const CREDITS_PER_SECOND = 5;

/** The read rate the mock planner uses to size speech, for the estimate only. */
const WORDS_PER_SEC = 2.4;

const wordCount = (text: string): number => text.trim().split(/\s+/).filter(Boolean).length;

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
      'HeyGen: no API key. Add one in the Settings tab, or set HEYGEN_API_KEY.\n' +
      'The key is read at the moment of authentication and never leaves this machine.',
    );
  }
  return apiKey;
}

/**
 * The avatar to put on screen.
 *
 * No default is possible: this names an avatar in someone's own account. A
 * guessed id either 404s or, worse, renders a real person who is not the one
 * the brief meant.
 */
function requireAvatarId(): string {
  const id = selectionFor(PROVIDER_ID, 'avatarId');
  if (id) return id;
  throw new Error(
    'HeyGen: no avatar id. Avatars are per-account and there is no sensible default. ' +
    'Pick one in Settings (the Avatar list beside the key), or set HEYGEN_AVATAR_ID.',
  );
}

/**
 * The voice that reads the script.
 *
 * `AvatarRequest.options.voiceId` defaults to the string `'default'`, which is
 * the pipeline's way of saying "you pick" — and this provider cannot.
 */
function resolveVoiceId(req: AvatarRequest): string {
  if (req.options.voiceId && req.options.voiceId !== 'default') return req.options.voiceId;
  const chosen = selectionFor(PROVIDER_ID, 'voiceId');
  if (chosen) return chosen;
  throw new Error(
    'HeyGen: no voice id. The storyboard asked for the "default" voice and voices are per-account. ' +
    'Pick one in Settings (the Voice list beside the key), or set HEYGEN_VOICE_ID - and make sure ' +
    "it speaks the storyboard's language; most of the eval briefs are Romanian.",
  );
}

const authHeaders = (apiKey: string): Record<string, string> => ({
  'x-api-key': apiKey,
  'content-type': 'application/json',
});

function describeHttpFailure(status: number, body: string): string {
  const trimmed = body.trim().slice(0, 300);
  if (status === 401 || status === 403) {
    return `HeyGen rejected the API key (HTTP ${status}). Check the key in Settings. ${trimmed}`;
  }
  if (status === 429) return `HeyGen rate limit or concurrency ceiling reached (HTTP 429). ${trimmed}`;
  if (status === 400 || status === 404) {
    return `HeyGen rejected the request (HTTP ${status}) — usually an avatar_id or voice_id that ` +
           `does not exist in this account. ${trimmed}`;
  }
  return `HeyGen returned HTTP ${status}. ${trimmed}`;
}

export const heygenAvatarAdapter: Adapter<AvatarRequest> = {
  id: ADAPTER_ID,
  kind: 'avatar',
  version: VERSION,
  requiresCredential: PROVIDER_ID,
  minPollIntervalMs: MIN_POLL_MS,

  cacheKey: req => makeCacheKey(ADAPTER_ID, VERSION, req),

  estimateCost: (req): CostEstimate => ({
    credits: Math.ceil((wordCount(req.script) / WORDS_PER_SEC) * CREDITS_PER_SECOND),
  }),

  async submit(req: AvatarRequest): Promise<SubmitResult> {
    const cacheKey = makeCacheKey(ADAPTER_ID, VERSION, req);
    const submittedAt = new Date().toISOString();
    const failed = (error: string, retryable = true): SubmitResult => {
      const jobId = `heygen.failed.${cacheKey.slice(0, 16)}`;
      JOBS.set(jobId, { cacheKey, error, ...(retryable ? {} : { retryable: false }) });
      return { jobId, submittedAt };
    };

    // Config errors throw: they cost nothing to detect and a retry cannot help.
    const avatarId = requireAvatarId();
    const voiceId = resolveVoiceId(req);
    const apiKey = requireKey();

    const body = {
      type: 'avatar',
      avatar_id: avatarId,
      script: req.script,
      voice_id: voiceId,
      resolution: RESOLUTION,
      // `AvatarRequest` carries no aspect of its own — the storyboard's aspect
      // governs the frame and the composition scales the shot into it, so this
      // asks for the pipeline's default and lets the composer place it.
      aspect_ratio: '16:9',
    };

    let response: Response;
    try {
      response = await globalThis.fetch(`${API_BASE}/videos`, {
        method: 'POST',
        headers: authHeaders(apiKey),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (error) {
      return failed(`HeyGen request failed: ${(error as Error).message}`);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      return failed(describeHttpFailure(response.status, text), retryableStatus(response.status));
    }

    const created = (await response.json()) as { data?: { video_id?: string } };
    const videoId = created.data?.video_id;
    if (!videoId) return failed('HeyGen accepted the request but returned no video_id.');

    JOBS.set(videoId, { cacheKey });
    return { jobId: videoId, submittedAt };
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
      response = await globalThis.fetch(`${API_BASE}/videos/${encodeURIComponent(jobId)}`, {
        headers: authHeaders(apiKey),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch {
      // A poll that could not be made is not a render that failed.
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

    const payload = (await response.json()) as {
      data?: {
        status?: string;
        video_url?: string;
        failure_message?: string;
        failure_code?: string;
      };
      status?: string;
      video_url?: string;
      failure_message?: string;
    };
    // The create response nests under `data`; the reference shows the same for
    // the detail. Reading both shapes costs one `??` and survives either.
    const detail = payload.data ?? payload;

    switch (detail.status) {
      case 'completed': {
        const url = detail.video_url;
        if (!url) {
          return { status: 'failed', error: `HeyGen reported ${jobId} completed but returned no video_url.` };
        }
        JOBS.set(jobId, { cacheKey: known?.cacheKey ?? '', videoUrl: url });
        return { status: 'done', assetUrl: url };
      }
      case 'failed':
        return {
          status: 'failed',
          error: `HeyGen video ${jobId} failed: ${detail.failure_message ?? (detail as { failure_code?: string }).failure_code ?? 'no reason given'}`,
        };
      // pending, processing, and anything added later.
      default:
        return { status: 'pending' };
    }
  },

  async fetch(jobId: string, destPath: string): Promise<ResolvedAsset> {
    const state = JOBS.get(jobId);
    const url = state?.videoUrl;
    if (!url) {
      throw new Error(`HeyGen: no video URL recorded for ${jobId}; poll it to completed before fetching.`);
    }

    return downloadToAsset({
      url,
      destPath,
      assetId: state?.cacheKey ?? jobId,
      kind: 'avatar',
      provider: 'HeyGen',
      jobId,
      expiryNote: 'HeyGen serves finished videos from a presigned URL, which does not live indefinitely.',
    });
  },
};

/** Test hook, mirroring `resetMockState`: clears per-process video memory. */
export function resetHeyGenState(): void {
  JOBS.clear();
}
