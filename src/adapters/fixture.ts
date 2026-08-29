/**
 * Fixture adapters — real media, served deterministically from disk.
 *
 * ## What this is for
 *
 * The mock adapters (`src/adapters/mock.ts`) are a good stand-in for provider
 * *semantics* — async jobs, durations that differ from the request, a 5% failure
 * rate — and a bad stand-in for provider *output*. What they draw is a flat
 * colour card with `FOOTAGE` burned in at roughly 90px. Every legibility,
 * contrast and grading gate in this project has only ever been measured against
 * that, which means none of them has yet been asked the question it exists to
 * answer.
 *
 * These adapters serve real footage and real speech instead, from a manifest
 * described in `src/schema/fixtures.ts`.
 *
 * ## Why the models are not called from here
 *
 * The obvious shape — POST to a local Stable Diffusion or TTS server — is wrong
 * for this project on three counts, and it is worth writing them down because
 * the obvious shape will keep looking obvious:
 *
 *   goldens   §13 regression rests on the pipeline being a pure function of the
 *             request. `src/adapters/mock.ts` says it outright: a mock that lied
 *             randomly would make golden frames impossible to build on. A
 *             diffusion model is not bit-reproducible across driver and library
 *             versions even at a fixed seed. A file on disk is.
 *   handoff   The locally-hosted models are not part of what gets delivered. An
 *             adapter that calls `localhost:7860` is an adapter that cannot run
 *             at the other end. This one still runs — against whatever media is
 *             in the directory.
 *   honesty   A model in the render loop makes "the tool produced this" and "the
 *             model produced this" impossible to separate. Plan §16 already
 *             names that as a risk to manage, not one to create.
 *
 * So generation happens once, offline, in `tools/local-gen/`, and its output is
 * frozen into `assets/fixtures/<provider>/`. This file only ever reads.
 *
 * ## What it does not simulate
 *
 * No artificial latency, no injected failures, no duration jitter. Those belong
 * to the mocks and are already exercised there; adding them here would mean
 * fixture runs and mock runs both test provider semantics and neither tests
 * media. Durations still vary from what was requested, but for a real reason —
 * a clip is as long as it is, and frame-rounding on the trim moves it a little
 * further. That is genuine measurement noise rather than a simulation of it.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  AvatarRequest,
  FootageRequest,
  GenerationRequest,
  ResolvedAsset,
  VoiceRequest,
} from '../schema/storyboard.js';
import {
  FixtureLibrary,
  contentKey,
  describeLibrary,
  entriesOfKind,
  requiresExactMatch,
  type FixtureEntry,
} from '../schema/fixtures.js';
import type { Adapter, AdapterSet, CostEstimate, PollResult, SubmitResult } from './types.js';
import { makeCacheKey } from './cache.js';
import { probe } from '../media/probe.js';
import { makeRng } from '../util/rng.js';
import { fromRoot, toWebPath } from '../util/paths.js';
import { parseOrThrow } from '../util/zod.js';

const FIXTURE_ROOT = 'assets/fixtures';
const FPS = 30;

/* ─────────────── library loading ─────────────── */

const LIBRARIES = new Map<string, FixtureLibrary>();

export function libraryDir(providerId: string): string {
  return fromRoot(FIXTURE_ROOT, providerId);
}

/**
 * Loaded on first use, not at construction.
 *
 * `ADAPTER_SETS` in the scripts is built at module load, so every provider in it
 * would otherwise have to exist before any command could run at all — including
 * `--adapters mock`, which needs none of them.
 */
export function loadLibrary(providerId: string): FixtureLibrary {
  const cached = LIBRARIES.get(providerId);
  if (cached) return cached;

  const manifest = path.join(libraryDir(providerId), 'library.json');
  if (!existsSync(manifest)) {
    throw new Error(
      `No fixture library at ${toWebPath(path.relative(fromRoot(), manifest))}.\n` +
      `  Bake one with tools/local-gen/, or run with --adapters mock.`,
    );
  }

  const library = parseOrThrow(FixtureLibrary, JSON.parse(readFileSync(manifest, 'utf-8')), manifest);
  if (library.providerId !== providerId) {
    throw new Error(
      `${manifest} declares providerId "${library.providerId}" but sits in "${providerId}/". ` +
      `The directory name is what --adapters selects, so these must agree.`,
    );
  }

  for (const entry of library.entries) {
    const file = path.join(libraryDir(providerId), entry.file);
    if (!existsSync(file)) {
      throw new Error(`${manifest} lists ${entry.file}, which is not on disk.`);
    }
  }

  LIBRARIES.set(providerId, library);
  return library;
}

/** Test hook, and the escape hatch after a re-bake within one process. */
export function resetFixtureState(): void {
  LIBRARIES.clear();
  JOBS.clear();
}

/* ─────────────── selection ─────────────── */

/**
 * Footage is fungible, speech is not.
 *
 * A `dynamic` request can take any clip tagged `dynamic`, so the pick is seeded
 * from the cache key: stable across runs, different across scenes. A voice
 * request can only take the fixture that says those words, so it is matched on
 * `contentKey` and a miss throws rather than substituting — serving the wrong
 * sentence would corrupt every VO-driven duration and every caption split
 * downstream, silently and plausibly.
 */
function selectEntry(
  library: FixtureLibrary,
  request: GenerationRequest,
  cacheKey: string,
): FixtureEntry {
  const pool = entriesOfKind(library, request.kind);
  if (pool.length === 0) {
    throw new Error(
      `Fixture library ${library.providerId}@${library.version} has no ${request.kind} entries.\n` +
      `  ${describeLibrary(library)}`,
    );
  }

  if (requiresExactMatch(request.kind)) {
    const key = contentKey(request);
    const match = pool.find(entry => entry.contentKey === key);
    if (!match) {
      const text = request.kind === 'avatar' ? request.script : (request as VoiceRequest).text;
      throw new Error(
        `Fixture library ${library.providerId}@${library.version} has no ${request.kind} for ` +
        `contentKey ${key}.\n` +
        `  text: "${text.slice(0, 70)}${text.length > 70 ? '…' : ''}"\n` +
        `  Speech is matched exactly, never substituted. Re-bake with:\n` +
        `    npx tsx scripts/fixture-plan.ts --adapters ${library.providerId}`,
      );
    }
    return match;
  }

  // Footage: an exact bake for this prompt wins when one exists.
  //
  // Pool selection alone would be perverse against a library that *was* baked
  // prompt-by-prompt: a scene asking for "server racks" could be handed the
  // clip generated for "a crowd", while its own sat unused. Preferring the
  // exact match makes a matched library behave like a real provider, and the
  // pool remains the answer for a library that is merely a set of stock clips.
  const exact = pool.find(entry => entry.contentKey === contentKey(request));
  if (exact) return exact;

  // Otherwise narrow by the tags the request actually constrains, then pick.
  // An untagged entry matches anything, so a thin library still works.
  const footage = request as FootageRequest;
  const narrowed = pool.filter(entry => {
    const tags = entry.tags;
    if (tags.motion && tags.motion !== footage.options.motion) return false;
    if (tags.aspect && tags.aspect !== footage.options.aspect) return false;
    return true;
  });
  const candidates = narrowed.length > 0 ? narrowed : pool;

  const rng = makeRng(`${cacheKey}:pick`);
  return candidates[Math.floor(rng.next() * candidates.length)]!;
}

/* ─────────────── job state ─────────────── */

interface JobState {
  providerId: string;
  request: GenerationRequest;
  cacheKey: string;
  entry: FixtureEntry;
}

const JOBS = new Map<string, JobState>();

/* ─────────────── media normalisation ─────────────── */

function ffmpeg(args: string[]): void {
  const result = spawnSync('ffmpeg', args, { encoding: 'utf-8', maxBuffer: 1 << 24 });
  if (result.error) {
    throw new Error(`ffmpeg is not on PATH; fixture assets are normalised with it.\n  ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`ffmpeg failed normalising a fixture:\n${result.stderr?.slice(-1500)}`);
  }
}

/**
 * Every fixture is re-encoded into the container the runner chose, rather than
 * copied.
 *
 * `EXTENSION_BY_KIND` in `src/adapters/runner.ts` picks `destPath` from the asset
 * *kind* before `fetch()` is called, so a `.mov` or `.webm` source copied
 * verbatim would land under a `.mp4` name and lie about itself for the rest of
 * the project's life — ffprobe would not care, `<video src>` in headless Chrome
 * might. Normalising also fixes frame rate and frame size, so a 24fps 4K stock
 * clip and a 768x512 model output present identically to the composer.
 */
function normaliseVideo(
  source: string,
  destPath: string,
  startSec: number,
  durationSec: number,
  withAudio: boolean,
): void {
  const filter =
    `scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,fps=${FPS},setsar=1`;

  const args = [
    '-y', '-v', 'error',
    '-ss', startSec.toFixed(3),
    '-i', source,
    '-t', durationSec.toFixed(3),
    '-vf', filter,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
    '-pix_fmt', 'yuv420p', '-g', String(FPS * 2),
  ];
  args.push(...(withAudio ? ['-c:a', 'aac', '-b:a', '128k', '-ar', '48000'] : ['-an']));
  args.push(destPath);

  ffmpeg(args);
}

function normaliseAudio(source: string, destPath: string): void {
  ffmpeg([
    '-y', '-v', 'error',
    '-i', source,
    '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le',
    destPath,
  ]);
}

/**
 * ffprobe on arrival, per plan §11 rule 4. The cache probes again once the file
 * is in its final location and that second measurement is the authoritative one;
 * this exists so the adapter honours its own return type.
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

/* ─────────────── adapter factory ─────────────── */

function makeAdapter<Req extends GenerationRequest>(
  providerId: string,
  kind: Req['kind'],
): Adapter<Req> {
  const id = `${providerId}-${kind}`;

  // `version` comes from the library so that re-baking invalidates the cache.
  // A getter, because the library is loaded lazily and this is read during
  // `cacheKey()` — the first thing the runner calls.
  const versionOf = (): string => loadLibrary(providerId).version;

  return {
    id,
    kind,
    get version(): string {
      return versionOf();
    },

    cacheKey: (req: Req): string => makeCacheKey(id, versionOf(), req),

    // Local files cost nothing. Reported as zero deliberately: the runner refuses
    // to submit above `creditCeiling` (1000), and the mock's footage pricing of
    // 10 credits per second would trip that on a long eval case for media that
    // was already paid for once, offline.
    estimateCost: (): CostEstimate => ({ credits: 0, usd: 0 }),

    async submit(req: Req): Promise<SubmitResult> {
      const library = loadLibrary(providerId);
      const key = makeCacheKey(id, library.version, req);
      const entry = selectEntry(library, req, key);

      const jobId = `fixture.${id}.${key.slice(0, 16)}`;
      JOBS.set(jobId, { providerId, request: req, cacheKey: key, entry });
      return { jobId, submittedAt: new Date().toISOString() };
    },

    async poll(jobId: string): Promise<PollResult> {
      // Deliberately NOT the mock's "unknown id means done" shortcut. That is a
      // crash-resume convenience which is only safe because a real provider is
      // still holding the job; here there is no provider, and reporting a job
      // done that was never run would hand the runner a destination file that
      // nothing ever wrote.
      if (!JOBS.has(jobId)) {
        return {
          status: 'failed',
          error:
            `unknown fixture job ${jobId} — nothing was submitted in this process. ` +
            `Re-run; fixture assets are free and the cache makes it near-instant.`,
        };
      }
      return { status: 'done', assetUrl: `fixture://${jobId}` };
    },

    async fetch(jobId: string, destPath: string): Promise<ResolvedAsset> {
      const state = JOBS.get(jobId);
      if (!state) throw new Error(`fixture fetch for unknown job ${jobId}`);

      const { entry, cacheKey, request } = state;
      const source = path.join(libraryDir(providerId), entry.file);
      mkdirSync(path.dirname(destPath), { recursive: true });

      if (kind === 'voice') {
        normaliseAudio(source, destPath);
        return measured(cacheKey, 'voice', destPath);
      }

      if (kind === 'avatar') {
        // Never trimmed: the utterance drives the scene, and clipping it would
        // cut speech. Plan §8 is explicit that VO wins over the target duration.
        normaliseVideo(source, destPath, 0, entry.durationSec, true);
        return measured(cacheKey, 'avatar', destPath);
      }

      // Footage: take a deterministic window. A 20s stock clip serving four
      // different scenes should not hand all four the same four seconds, and the
      // offset is seeded from the cache key so it is stable across runs.
      const footage = request as FootageRequest;
      const want = footage.options.requestedDurationSec;
      const headroom = Math.max(0, entry.durationSec - want);
      const rng = makeRng(`${cacheKey}:window`);
      const offset = headroom > 0 ? Math.round(rng.range(0, headroom) * 1000) / 1000 : 0;
      const length = Math.min(want, entry.durationSec - offset);

      normaliseVideo(source, destPath, offset, length, false);
      return measured(cacheKey, 'footage', destPath);
    },
  };
}

/**
 * One `AdapterSet` per fixture library.
 *
 * Constructing this is free and touches no disk — the library loads on first
 * use — so a script can register every provider it knows about without requiring
 * that all of them have been baked.
 */
export function makeFixtureAdapters(providerId: string): AdapterSet {
  return {
    footage: makeAdapter<FootageRequest>(providerId, 'footage') as Adapter,
    avatar: makeAdapter<AvatarRequest>(providerId, 'avatar') as Adapter,
    voice: makeAdapter<VoiceRequest>(providerId, 'voice') as Adapter,
  };
}

/** For the run report: which library, which version, how much of it, and licence exposure. */
export function describeFixtureProvider(providerId: string): string {
  try {
    return describeLibrary(loadLibrary(providerId));
  } catch {
    return `${providerId} (library not present)`;
  }
}
