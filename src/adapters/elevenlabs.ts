/**
 * ElevenLabs text-to-speech — the first real provider (plan §15, Phase 8).
 *
 * Contract read from the published reference on 27 August 2026:
 *   https://elevenlabs.io/docs/api-reference/text-to-speech/convert
 *   https://elevenlabs.io/docs/models
 *
 * Everything a doc could answer, a doc answered. The four things it could not
 * are marked `// PLACEHOLDER:` below, and every one of them is recoverable from
 * a single authenticated call — three of them from response headers.
 *
 * ## Why this file is shaped differently from mock.ts and fixture.ts
 *
 * `types.ts` explains that the adapter contract is job-based "because Kling and
 * Seedance are submit, poll for minutes, download". ElevenLabs is not: one POST
 * returns the audio bytes. So `poll` here never returns `pending` — by the time
 * anything asks, the work is finished.
 *
 * That is harmless on its own and dangerous in exactly one way. §11 rule 1
 * persists a job id *before* the spend so that a crash resumes instead of
 * re-paying. With a synchronous provider the spend happens *inside* `submit`,
 * so a crash between the HTTP response arriving and `jobs.json` reaching disk
 * loses the record and keeps the charge — and the next run pays for the same
 * sentence twice. HANDOFF §5 is the incident that turned this into a rule.
 *
 * **So for a synchronous provider the cache, not the job record, is the resume
 * mechanism.** `submit` writes the audio to `cacheFilePath(cacheKey, '.wav')` —
 * the exact destination `runner.ts:348` will later hand to `fetch` — via a
 * `.part` file renamed into place, so the bytes are either wholly there or not
 * there at all. Before spending anything, `submit` looks for that file. A
 * re-run after any crash therefore finds its own audio and never calls the API
 * again, whatever `jobs.json` happens to say.
 *
 * `adapter-check`'s `resume.no-double-submit` proves this for the job-record
 * path. The cache path needs its own check with its own control, because the
 * two failure modes are different and only one of them is covered today.
 */
import { copyFileSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ResolvedAsset, VoiceRequest } from '../schema/storyboard.js';
import type { Adapter, CostEstimate, PollResult, SubmitResult } from './types.js';
import { cacheFilePath, makeCacheKey } from './cache.js';
import { probe } from '../media/probe.js';
import { keyFor } from '../ui/credentials.js';
import { retryableStatus } from './http-media.js';
import { selectionFor } from '../ui/preferences.js';
import { fromRoot, toWebPath } from '../util/paths.js';

/** The id under which `src/ui/credentials.ts` stores this provider's key. */
const PROVIDER_ID = 'elevenlabs';

const API_BASE = 'https://api.elevenlabs.io/v1';

/**
 * Documented as "most stable on long-form generations", 29 languages, 10 000
 * characters per request. Our `VoiceRequest.text` is capped at 600, so that
 * limit cannot bind.
 *
 * **It does not accept `language_code`** — it detects the language from the
 * text. That is the one real cost of choosing it, and it is not hypothetical
 * here: seven of the ten eval briefs are Romanian, and a short Romanian line
 * carrying English product names is precisely the input auto-detection gets
 * wrong. `eleven_flash_v2_5` takes an explicit `language_code` and covers 32
 * languages at lower quality, and is the escape hatch if detection misfires.
 *
 * Kept as a constant rather than a per-request option because it is part of
 * `VERSION` below: changing the model changes every asset this adapter has ever
 * produced, and the cache has to know that.
 */
const MODEL_ID = 'eleven_multilingual_v2';

/**
 * WAV, because `EXTENSION_BY_KIND` in `runner.ts` names voice assets `.wav` by
 * *kind* before `fetch` is called. An mp3 written under a `.wav` name would lie
 * about itself for the rest of the project's life — ffprobe reads content and
 * would not care, but everything downstream that reads a file name would.
 *
 * 24 kHz rather than 44.1: the docs restrict `wav_44100` and `pcm_44100` to Pro
 * tier and above. This tool is installed by strangers on whatever plan they
 * have, so the default has to be the one that does not 4xx on a free account.
 * Speech at 24 kHz is fine — the mix resamples and normalises to −14 LUFS
 * regardless. Raise it if you know the account is Pro.
 */
const OUTPUT_FORMAT = 'wav_24000';

/**
 * Part of the cache key. Carries the model and the output format, not just a
 * revision number, so switching either one invalidates every asset produced
 * under the old pair instead of silently serving it.
 */
const VERSION = `1+${MODEL_ID}+${OUTPUT_FORMAT}`;

const ADAPTER_ID = 'elevenlabs-voice';

/**
 * PLACEHOLDER: confirm against a real account, then delete this comment.
 *
 * ElevenLabs bills text-to-speech per character, and the exact
 * characters-per-credit rate (and whether it differs per model) is not in the
 * public API reference. One credit per character is the widely reported rate
 * for `eleven_multilingual_v2`, and it is a guess until a response header says
 * so.
 *
 * The real number is returned on **every** call as generation metadata in the
 * response headers, so the first authenticated request settles it exactly.
 * `readSpendFromHeaders` below already reads it; only the *estimate* is
 * unconfirmed.
 */
const CREDITS_PER_CHARACTER = 1;

/*
 * PLACEHOLDER: the credit ceiling compares provider-specific units.
 *
 * `DEFAULT_RUNNER_OPTIONS.creditCeiling` is 4000, a number chosen when every
 * adapter priced in the mock's own invented unit. A character of speech and a
 * second of generated video are not the same thing, and once footage and voice
 * come from different vendors the ceiling is summing units that do not add up.
 *
 * `CostEstimate` already carries an optional `usd`, which is the only unit
 * comparable across providers. Moving the ceiling to money is a runner change,
 * so it is deliberately not bundled here — but it should happen before a second
 * paid provider lands, not after.
 */

/** Per-request HTTP deadline. The runner has its own, longer, per-job timeout. */
const HTTP_TIMEOUT_MS = 60_000;

/**
 * PLACEHOLDER: a voice id is account-specific and there is no universal default.
 *
 * `VoiceRequest.options.voiceId` defaults to the string `'default'`, which is
 * the pipeline's way of saying "you pick". There is no correct constant to put
 * here: the stock voice list is per-account and comes from `GET /v1/voices`.
 *
 * So rather than invent an id that would silently produce the wrong voice, this
 * refuses — loudly, before spending anything — and says how to fix it. Naming
 * the wrong voice is worse than naming none: it costs money and produces an
 * asset that sounds wrong for reasons nobody would think to look for here.
 */
function resolveVoiceId(req: VoiceRequest): string {
  if (req.options.voiceId && req.options.voiceId !== 'default') return req.options.voiceId;

  // Environment first, then whatever was chosen in Settings. `selectionFor`
  // owns that order, so it resolves the same way a key does.
  const chosen = selectionFor(PROVIDER_ID, 'voiceId');
  if (chosen) return chosen;

  throw new Error(
    'ElevenLabs: no voice id. The storyboard asked for the "default" voice and this provider has no ' +
    'universal default - voices are per-account. ' +
    'Pick one in Settings (the Voice list beside the key), or set ELEVENLABS_VOICE_ID.',
  );
}

/**
 * Deterministic per request, because this repo's whole QA story rests on the
 * pipeline being a pure function of the draft. The provider does not promise
 * bit-identical audio for a repeated seed, so this buys as much reproducibility
 * as the API offers and no more — it is not a substitute for the cache.
 */
function seedFrom(cacheKey: string): number {
  return parseInt(cacheKey.slice(0, 8), 16) % 4_294_967_296;
}

interface JobState {
  cacheKey: string;
  audioPath: string;
  /** Set when the call failed; `poll` reports it and the runner decides to retry. */
  error?: string;
  /** Set only when the stored failure is one a retry cannot help. */
  retryable?: boolean;
  /** Characters billed, read back from the response headers when present. */
  billedCharacters?: number;
}

const JOBS = new Map<string, JobState>();
const ATTEMPTS = new Map<string, number>();

/**
 * The provider reports what a call actually cost in its response headers. That
 * is real spend rather than an estimate, and it is the number that makes
 * `CREDITS_PER_CHARACTER` above checkable instead of permanent.
 */
function readSpendFromHeaders(headers: Headers): number | undefined {
  // PLACEHOLDER: header name to confirm on the first authenticated call. The
  // reference documents "character cost" as available in response headers but
  // does not name the header on the page this was read from.
  const raw = headers.get('x-character-cost') ?? headers.get('character-cost');
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Maps a non-2xx response onto a `failed` poll rather than throwing.
 *
 * Throwing would abort the whole run; a `failed` lets `runner.ts` apply the §11
 * rules that already exist — bounded retry, growing backoff, and the credit
 * ceiling that now bounds retries as well as the first submit.
 *
 * The interface has no way to say "permanent, do not retry", so a bad key is
 * retried `maxAttempts` times. That costs three 401s rather than three
 * generations, so it is cheap — but it is the right argument for a
 * `retryable: boolean` on `PollResult` when someone next opens the contract.
 */
function describeHttpFailure(status: number, body: string): string {
  const trimmed = body.trim().slice(0, 300);
  if (status === 401 || status === 403) {
    return `ElevenLabs rejected the API key (HTTP ${status}). Check the key in Settings. ${trimmed}`;
  }
  if (status === 429) {
    return `ElevenLabs rate limit or quota exhausted (HTTP 429). ${trimmed}`;
  }
  if (status === 422) {
    return 'ElevenLabs rejected the request as invalid (HTTP 422) — usually an unknown voice id or an ' +
           `output_format the account's tier does not allow. ${trimmed}`;
  }
  return `ElevenLabs returned HTTP ${status}. ${trimmed}`;
}

export const elevenLabsVoiceAdapter: Adapter<VoiceRequest> = {
  id: ADAPTER_ID,
  kind: 'voice',
  version: VERSION,
  requiresCredential: PROVIDER_ID,

  cacheKey: req => makeCacheKey(ADAPTER_ID, VERSION, req),

  estimateCost: (req): CostEstimate => ({
    credits: Math.ceil(req.text.length * CREDITS_PER_CHARACTER),
    // `usd` deliberately omitted rather than guessed: the per-character price
    // depends on the account's plan, which this process cannot see. A wrong
    // number here would flow straight into the UI's pre-spend estimate.
  }),

  async submit(req: VoiceRequest): Promise<SubmitResult> {
    const cacheKey = makeCacheKey(ADAPTER_ID, VERSION, req);
    const audioPath = cacheFilePath(cacheKey, '.wav');
    const attempt = (ATTEMPTS.get(cacheKey) ?? 0) + 1;
    ATTEMPTS.set(cacheKey, attempt);
    const jobId = `elevenlabs.${cacheKey.slice(0, 16)}.${attempt}`;
    const submittedAt = new Date().toISOString();

    /*
     * The resume rule for a synchronous provider, and the reason this check is
     * the first thing that happens. If the audio for this exact request is
     * already on disk, the money for it has already been spent — by an earlier
     * run that may have died before writing `jobs.json`. Paying again for bytes
     * we are already holding is the failure HANDOFF §5 describes.
     */
    if (existsSync(audioPath)) {
      JOBS.set(jobId, { cacheKey, audioPath });
      return { jobId, submittedAt };
    }

    // Both of these throw rather than fail: they are configuration errors, they
    // cost nothing to detect, and retrying them three times cannot help.
    const voiceId = resolveVoiceId(req);
    const apiKey = keyFor(PROVIDER_ID);
    if (!apiKey) {
      throw new Error(
        'ElevenLabs: no API key. Add one in the Settings tab, or set ELEVENLABS_API_KEY.\n' +
        'The key is read at the moment of authentication and never leaves this machine.',
      );
    }

    const body = {
      text: req.text,
      model_id: MODEL_ID,
      output_format: OUTPUT_FORMAT,
      seed: seedFrom(cacheKey),
      voice_settings: {
        // `speed` is carried on the request because the planner may slow a line
        // to fit a beat. Our schema bounds it to 0.8–1.2.
        // PLACEHOLDER: the provider's own allowed range for voice_settings.speed
        // is not stated in the reference; confirm and reconcile with the schema.
        speed: req.options.speed,
      },
      // `language_code` is deliberately absent: eleven_multilingual_v2 does not
      // accept it. See MODEL_ID above for what that costs and how to escape it.
    };

    let response: Response;
    try {
      response = await globalThis.fetch(`${API_BASE}/text-to-speech/${encodeURIComponent(voiceId)}`, {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          'content-type': 'application/json',
          accept: 'audio/wav',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (error) {
      // Network failure or timeout: no bytes, no charge, retryable.
      JOBS.set(jobId, {
        cacheKey,
        audioPath,
        error: `ElevenLabs request failed: ${(error as Error).message}`,
      });
      return { jobId, submittedAt };
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      JOBS.set(jobId, {
        cacheKey,
        audioPath,
        error: describeHttpFailure(response.status, text),
        ...(retryableStatus(response.status) ? {} : { retryable: false }),
      });
      return { jobId, submittedAt };
    }

    /*
     * Atomic materialisation. The charge has already happened by this point, so
     * the only thing left to get wrong is leaving a half-written file that a
     * later run mistakes for a complete one. Write to `.part`, rename into
     * place: on every platform this project targets a rename within a directory
     * is atomic, so `audioPath` either holds the whole response or does not
     * exist at all.
     */
    const bytes = Buffer.from(await response.arrayBuffer());
    mkdirSync(path.dirname(audioPath), { recursive: true });
    const partPath = `${audioPath}.part`;
    writeFileSync(partPath, bytes);
    try {
      renameSync(partPath, audioPath);
    } catch (error) {
      try { unlinkSync(partPath); } catch { /* the rename failure is the real error */ }
      throw error;
    }

    const state: JobState = { cacheKey, audioPath };
    const billed = readSpendFromHeaders(response.headers);
    if (billed !== undefined) state.billedCharacters = billed;
    JOBS.set(jobId, state);

    return { jobId, submittedAt };
  },

  async poll(jobId: string): Promise<PollResult> {
    const state = JOBS.get(jobId);

    /*
     * Unknown job id — the resume-after-crash path. `mock.ts` answers `done`
     * here because a real async provider is still holding the job. This
     * provider holds nothing: the audio either landed in the cache or it did
     * not, and the file is the only truth. Answering `done` on a missing file
     * would send `fetch` looking for bytes that were never written.
     */
    if (!state) {
      const suffix = jobId.split('.')[1] ?? '';
      const guessed = suffix ? cacheFilePath(suffix, '.wav') : '';
      return guessed && existsSync(guessed)
        ? { status: 'done', assetUrl: `file://${guessed}` }
        : { status: 'failed', error: `ElevenLabs: no record of job ${jobId} and no audio on disk for it.` };
    }

    if (state.error) {
      return { status: 'failed', error: state.error, ...(state.retryable === false ? { retryable: false } : {}) };
    }
    if (!existsSync(state.audioPath)) {
      return {
        status: 'failed',
        error: `ElevenLabs: job ${jobId} reported success but ${state.audioPath} is missing.`,
      };
    }
    // Synchronous provider: never `pending`, so there is no progress to report.
    return { status: 'done', assetUrl: `file://${state.audioPath}` };
  },

  async fetch(jobId: string, destPath: string): Promise<ResolvedAsset> {
    const state = JOBS.get(jobId);
    const suffix = jobId.split('.')[1] ?? '';
    const source = state?.audioPath ?? (suffix ? cacheFilePath(suffix, '.wav') : '');

    if (!source || !existsSync(source)) {
      throw new Error(
        `ElevenLabs: nothing to fetch for job ${jobId} — ${source || '(no path)'} does not exist.`,
      );
    }

    // Normally a no-op: `submit` writes to exactly the path `runner.ts` derives
    // for this cache key, so the file is already where it belongs. The copy
    // covers a caller that chose a different destination.
    if (path.resolve(source) !== path.resolve(destPath)) {
      mkdirSync(path.dirname(destPath), { recursive: true });
      copyFileSync(source, destPath);
    }

    const measured = probe(destPath);
    const asset: ResolvedAsset = {
      assetId: state?.cacheKey ?? suffix,
      kind: 'voice',
      path: toWebPath(path.relative(fromRoot(), destPath)),
      durationSec: measured.durationSec,
      hasAudio: measured.hasAudio,
    };
    return asset;
  },
};

/** Test hook, mirroring `resetMockState`: clears per-process job memory. */
export function resetElevenLabsState(): void {
  JOBS.clear();
  ATTEMPTS.clear();
}
