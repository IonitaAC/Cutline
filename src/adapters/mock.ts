/**
 * Mock adapters — implementation plan §11, "Mock adapters must lie realistically".
 *
 * These exist to find bugs before keys arrive, so they behave like the real
 * thing rather than like a convenient stub:
 *
 *   - identical async job semantics: submit, poll for a while, fetch
 *   - durations that differ from what was requested, plus or minus 20%, because
 *     that is what forces the retime pass to actually be exercised
 *   - a 5% failure rate, so retry and error handling get built now instead of
 *     during integration
 *   - real MP4/WAV output with the scene id burned in and genuine motion
 *
 * The one place they deviate from "realistic" on purpose: **they lie
 * deterministically.** The seed comes from the cache key, so a given request
 * always gets the same duration and the same success or failure. A mock that
 * lied randomly would make the same storyboard land on a different cut every
 * run, and golden-frame regression (plan §13) would be impossible to build on
 * top of. Different requests still get a realistic spread.
 */
import path from 'node:path';
import type {
  AvatarRequest,
  FootageRequest,
  GenerationRequest,
  ResolvedAsset,
  VoiceRequest,
} from '../schema/storyboard.js';
import { FRAME_SIZE } from '../schema/storyboard.js';
import type { Adapter, CostEstimate, PollResult, SubmitResult } from './types.js';
import { makeCacheKey } from './cache.js';
import { probe } from '../media/probe.js';
import { renderMockVideo, renderMockVoice } from './mock-media.js';
import { makeRng } from '../util/rng.js';
import { fromRoot, toWebPath } from '../util/paths.js';

/**
 * Part of the cache key. Bumped to 2 when avatar clips gained an audio track —
 * every previously cached avatar is silent and must not be served again.
 */
const VERSION = '2';

/** Plan §11: fail 5% of the time. */
const FAILURE_RATE = 0.05;

/** Plan §11: return durations that differ from the request by up to 20%. */
const DURATION_JITTER = 0.2;

/** PHASE 2 stand-in for a measured read rate; only used to size mock VO. */
const WORDS_PER_SEC = 2.4;

/**
 * Latency profile.
 *
 * `realistic` is what plan §11 specifies — 30 to 120 seconds, which is what
 * Kling actually costs you. `fast` is the "configurable to near-zero" escape
 * hatch, and is the default because eight assets at a realistic latency makes
 * every iteration a five-minute wait.
 *
 * Run at least once with MOCK_LATENCY=realistic before trusting the runner:
 * timeouts, backoff and resume only misbehave when the wait is long.
 */
function latencyMs(rng: ReturnType<typeof makeRng>): number {
  return process.env['MOCK_LATENCY'] === 'realistic'
    ? rng.range(30_000, 120_000)
    : rng.range(120, 900);
}

interface JobState {
  request: GenerationRequest;
  cacheKey: string;
  attempt: number;
  readyAt: number;
  durationSec: number;
}

/** Module-level, because a provider remembers your job and this one should too. */
const JOBS = new Map<string, JobState>();
const ATTEMPTS = new Map<string, number>();

/* ─────────────── shared behaviour ─────────────── */

function jitteredDuration(cacheKey: string, requestedSec: number): number {
  const rng = makeRng(`${cacheKey}:duration`);
  const factor = 1 + rng.range(-DURATION_JITTER, DURATION_JITTER);
  return Math.max(0.4, Math.round(requestedSec * factor * 1000) / 1000);
}

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function makeSubmit(
  adapterId: string,
  requestedDurationOf: (req: never) => number,
) {
  return async (req: never): Promise<SubmitResult> => {
    const cacheKey = makeCacheKey(adapterId, VERSION, req);
    const attempt = (ATTEMPTS.get(cacheKey) ?? 0) + 1;
    ATTEMPTS.set(cacheKey, attempt);

    const jobId = `mock.${adapterId}.${cacheKey.slice(0, 16)}.${attempt}`;
    const rng = makeRng(`${cacheKey}:${attempt}:latency`);

    JOBS.set(jobId, {
      request: req,
      cacheKey,
      attempt,
      readyAt: Date.now() + latencyMs(rng),
      durationSec: jitteredDuration(cacheKey, requestedDurationOf(req)),
    });

    return { jobId, submittedAt: new Date().toISOString() };
  };
}

async function pollJob(jobId: string): Promise<PollResult> {
  const state = JOBS.get(jobId);

  // Unknown job id: this is the resume-after-crash path. A real provider still
  // holds the job, so report it ready rather than pretending it never existed.
  if (!state) return { status: 'done', assetUrl: `mock://${jobId}` };

  const now = Date.now();
  if (now < state.readyAt) {
    const total = state.readyAt - now;
    return { status: 'pending', progress: Math.max(0, Math.min(1, 1 - total / 120_000)) };
  }

  const rng = makeRng(`${state.cacheKey}:${state.attempt}:outcome`);
  if (rng.chance(FAILURE_RATE)) {
    return { status: 'failed', error: 'mock provider: generation failed (simulated)' };
  }
  return { status: 'done', assetUrl: `mock://${jobId}` };
}

/* ─────────────── footage ─────────────── */

export const mockFootageAdapter: Adapter<FootageRequest> = {
  id: 'mock-footage',
  kind: 'footage',
  version: VERSION,

  cacheKey: req => makeCacheKey('mock-footage', VERSION, req),
  estimateCost: (req): CostEstimate => ({
    credits: Math.ceil(req.options.requestedDurationSec * 10),
    usd: Math.round(req.options.requestedDurationSec * 0.14 * 100) / 100,
  }),

  submit: makeSubmit('mock-footage', (req: FootageRequest) => req.options.requestedDurationSec) as
    (req: FootageRequest) => Promise<SubmitResult>,
  poll: pollJob,

  async fetch(jobId, destPath): Promise<ResolvedAsset> {
    const state = JOBS.get(jobId);
    const durationSec = state?.durationSec ?? 5;
    const assetId = state?.cacheKey ?? jobId;

    renderMockVideo({
      destPath,
      label: 'FOOTAGE',
      sceneId: sceneHint(state?.request),
      assetId,
      durationSec,
      ...frameOf(state?.request),
    });
    return measured(assetId, 'footage', destPath);
  },
};

/* ─────────────── avatar ─────────────── */

export const mockAvatarAdapter: Adapter<AvatarRequest> = {
  id: 'mock-avatar',
  kind: 'avatar',
  version: VERSION,

  cacheKey: req => makeCacheKey('mock-avatar', VERSION, req),
  estimateCost: (req): CostEstimate => ({
    credits: Math.ceil((wordCount(req.script) / WORDS_PER_SEC) * 5),
  }),

  submit: makeSubmit('mock-avatar', (req: AvatarRequest) => wordCount(req.script) / WORDS_PER_SEC) as
    (req: AvatarRequest) => Promise<SubmitResult>,
  poll: pollJob,

  async fetch(jobId, destPath): Promise<ResolvedAsset> {
    const state = JOBS.get(jobId);
    const durationSec = state?.durationSec ?? 4;
    const assetId = state?.cacheKey ?? jobId;

    renderMockVideo({
      destPath,
      label: 'AVATAR',
      sceneId: sceneHint(state?.request),
      assetId,
      durationSec,
      // Real avatar providers return video with the speech already in it.
      withAudio: true,
    });
    return measured(assetId, 'avatar', destPath);
  },
};

/* ─────────────── voice ─────────────── */

export const mockVoiceAdapter: Adapter<VoiceRequest> = {
  id: 'mock-voice',
  kind: 'voice',
  version: VERSION,

  cacheKey: req => makeCacheKey('mock-voice', VERSION, req),
  estimateCost: (req): CostEstimate => ({
    credits: Math.ceil(wordCount(req.text) / WORDS_PER_SEC),
  }),

  submit: makeSubmit('mock-voice', (req: VoiceRequest) => wordCount(req.text) / WORDS_PER_SEC) as
    (req: VoiceRequest) => Promise<SubmitResult>,
  poll: pollJob,

  async fetch(jobId, destPath): Promise<ResolvedAsset> {
    const state = JOBS.get(jobId);
    const durationSec = state?.durationSec ?? 3;
    const assetId = state?.cacheKey ?? jobId;

    renderMockVoice({ destPath, assetId, durationSec });
    return measured(assetId, 'voice', destPath);
  },
};

/* ─────────────── helpers ─────────────── */

/** Best-effort label for the burn-in. Purely cosmetic. */
/**
 * The frame the request asked for, so a portrait piece gets portrait mock media.
 *
 * `FootageRequest.options.aspect` has been in the schema since day one and the
 * mock ignored it, so every `--aspect 9:16` run generated 1920x1080 cards and the
 * composition cover-cropped them into a 1080x1920 frame. On the shipping default
 * adapter, that made portrait look far worse than it is: the burned-in label ran
 * off both edges and every legibility reading was taken against a landscape card
 * squeezed sideways. Found by composing a 9:16 piece and looking at the stills.
 *
 * Real providers do not have this problem — Kling takes all three aspects, Runway
 * a pixel pair — so the mock was the one thing in the pipeline lying about shape.
 *
 * **16:9 is unchanged at 1920x1080**, which is the whole eval set and therefore
 * every approved golden. Only 9:16 and 1:1 move, and neither has an approved
 * frame. `aspect` is already part of the cache key, so the two shapes were never
 * sharing an entry.
 *
 * Avatar requests carry no aspect — `AvatarRequest` has voice, language and tone
 * — so a portrait talking head still gets a landscape card. Threading it there
 * means a schema change, which moves every draft and re-approves every golden,
 * so it is left for whoever needs it.
 */
function frameOf(request: GenerationRequest | undefined): { width: number; height: number } {
  const aspect = request && request.kind === 'footage' ? request.options.aspect : '16:9';
  return FRAME_SIZE[aspect];
}

function sceneHint(request: GenerationRequest | undefined): string {
  if (!request) return '—';
  if (request.kind === 'footage') return request.prompt.slice(0, 10).toUpperCase();
  if (request.kind === 'avatar') return request.script.slice(0, 10).toUpperCase();
  return request.text.slice(0, 10).toUpperCase();
}

/**
 * ffprobe on arrival (plan §11 rule 4). The cache probes again when it writes
 * the sidecar; that second call is deliberate, because what the composer will
 * reference is the file in its final location, not the one fetch wrote.
 */
function measured(assetId: string, kind: ResolvedAsset['kind'], file: string): ResolvedAsset {
  const p = probe(file);
  const asset: ResolvedAsset = {
    assetId,
    kind,
    path: toWebPath(path.relative(fromRoot(), file)),
    durationSec: p.durationSec,
    hasAudio: p.hasAudio,
  };
  if (p.width) asset.width = p.width;
  if (p.height) asset.height = p.height;
  return asset;
}

/** File extension each adapter produces. The cache is content-addressed by id. */
export const MOCK_EXTENSIONS: Record<string, string> = {
  footage: '.mp4',
  avatar: '.mp4',
  voice: '.wav',
};

export const MOCK_ADAPTERS = {
  footage: mockFootageAdapter as Adapter,
  avatar: mockAvatarAdapter as Adapter,
  voice: mockVoiceAdapter as Adapter,
};

/** Test hook: clears simulated provider state between runs in one process. */
export function resetMockState(): void {
  JOBS.clear();
  ATTEMPTS.clear();
}
