/**
 * What this job will cost, before it is queued — `PHASE-7-SPEC.md` §4.1.
 *
 * The spec asks for this in one sentence and gives the reason in the next:
 * *"`estimateCost` is on every adapter and is 0 credits for fixtures and mock. It
 * will not be 0 in Phase 8, and a UI that only learns to show cost after real
 * credentials arrive will show it for the first time on the day it starts
 * mattering."* It was the one item on that list nobody built, and it is the one
 * whose absence is invisible until it is expensive.
 *
 * ## Why this imports the planner instead of shelling out
 *
 * §5's rule is *do not import the pipeline into the web server*, and it is a good
 * rule: the scripts carry the refusals, and calling internals to skip them
 * reintroduces old bugs behind a nicer front end. This does not skip a refusal,
 * because there is none to skip — `planStoryboard` writes no files, spends
 * nothing, and submits nothing. It is the same category as `suggestDuration` and
 * `listStyleProfiles`, which `options.ts` has imported directly since step 2.
 * Spawning a tsx child to answer a question that takes **224 ms in process** would
 * cost about a second and buy nothing.
 *
 * The job itself still shells out. Nothing here composes, renders or generates.
 *
 * ## The arithmetic is the runner's own, deliberately
 *
 * `runAdapters` counts a request only if it is **not already cached** and its key
 * has **not already been seen** in the same run, then compares that total against
 * `creditCeiling` and throws. Anything else here would be a second, disagreeing
 * cost model — so the loop below dedupes by cache key and skips hits exactly as
 * it does. The number shown is the number that will be checked.
 *
 * That distinction is not academic. A 30s piece on `mock` prices at 420 credits
 * gross and **0 to spend** when the cache is warm, which is precisely what makes
 * iteration free and is the whole reason the cache is content-addressed.
 */
import { planStoryboard } from '../plan/orchestrator.js';
import { mockPlanner } from '../plan/mock-planner.js';
import { loadStyleProfile } from '../style/loader.js';
import { resolveAdapterSet } from '../adapters/registry.js';
import { lookup } from '../adapters/cache.js';
import { DEFAULT_RUNNER_OPTIONS } from '../adapters/types.js';
import type { GenerationRequest, SceneDraft } from '../schema/storyboard.js';
import type { Language, AspectRatio } from '../schema/storyboard.js';
import type { JobRequest } from './job.js';

export interface KindCost {
  kind: string;
  /** Distinct keys of this kind that would actually be submitted. */
  generate: number;
  credits: number;
}

export interface JobEstimate {
  ok: boolean;
  error?: string;
  /** Scenes the planner produced. */
  scenes: number;
  /** Generation requests across all scenes, before dedupe. */
  requests: number;
  /** Requests the content-addressed cache already holds. No spend, no wait. */
  cached: number;
  /** Distinct keys that would be submitted to a provider. */
  generate: number;
  /** Credits `runAdapters` would count — cached and duplicate keys excluded. */
  credits: number;
  /** Only some adapters price in money; null when none of them did. */
  usd: number | null;
  /** What the whole piece would cost with an empty cache. */
  creditsIfCold: number;
  ceiling: number;
  /** The money ceiling `runAdapters` will actually enforce. */
  usdCeiling: number;
  /**
   * Generations whose provider publishes no per-call price.
   *
   * Without this the `usd` figure above is a partial total presented as a whole
   * one — the person reads "$2.05" for a run that also contains four unpriced
   * generations and concludes the run costs two dollars.
   */
  unpricedGenerations: number;
  overUsdCeiling: boolean;
  overCeiling: boolean;
  byKind: KindCost[];
  /** How many planner attempts it took. More than one means it self-corrected. */
  attempts: number;
}

const empty = (): Omit<JobEstimate, 'ok'> => ({
  scenes: 0, requests: 0, cached: 0, generate: 0, credits: 0, usd: null,
  creditsIfCold: 0, ceiling: DEFAULT_RUNNER_OPTIONS.creditCeiling, overCeiling: false,
  usdCeiling: DEFAULT_RUNNER_OPTIONS.usdCeiling, unpricedGenerations: 0, overUsdCeiling: false,
  byKind: [], attempts: 0,
});

export async function estimateJob(request: JobRequest): Promise<JobEstimate> {
  let plan;
  try {
    const style = loadStyleProfile(request.styleProfile);
    plan = await planStoryboard(
      {
        prompt: request.prompt,
        targetDurationSec: request.durationSec,
        styleProfile: request.styleProfile,
        language: request.language as Language,
        aspect: request.aspect as AspectRatio,
        musicBedId: request.musicBedId,
      },
      // `runId` is only a label on the lint report this never writes.
      { planner: mockPlanner, style, runId: 'estimate' },
    );
  } catch (error) {
    /*
     * A planner refusal is a real answer to "what will this cost", not a
     * failure of the estimate: `ContentTooThin` means the brief does not carry
     * the duration, and the honest reply is to say so rather than to price
     * something that will not be made.
     */
    return { ok: false, error: (error as Error).message, ...empty() };
  }

  const adapters = resolveAdapterSet(request.adapters);
  const seen = new Set<string>();
  const byKind = new Map<string, KindCost>();

  let requests = 0;
  let cached = 0;
  let generate = 0;
  let credits = 0;
  let creditsIfCold = 0;
  let usd: number | null = null;
  let unpricedGenerations = 0;

  for (const scene of plan.draft.scenes as SceneDraft[]) {
    for (const request_ of scene.generate as GenerationRequest[]) {
      const adapter = adapters[request_.kind];
      if (!adapter) continue;
      requests += 1;

      const cost = adapter.estimateCost(request_);
      creditsIfCold += cost.credits;

      const key = adapter.cacheKey(request_);
      if (lookup(key) !== null) { cached += 1; continue; }
      if (seen.has(key)) continue;          // the runner collapses these too
      seen.add(key);

      generate += 1;
      credits += cost.credits;
      /*
       * Only a paid adapter's dollars are money. The mock reports a simulated
       * `usd` and the fixtures report zero; showing either as a dollar figure
       * tells someone a free run costs money, and counting it against
       * `usdCeiling` made a free run refuse itself. See the same gate in
       * `runner.ts`, which is the one that actually refuses.
       */
      if (adapter.requiresCredential) {
        if (cost.usd !== undefined) usd = (usd ?? 0) + cost.usd;
        else unpricedGenerations += 1;
      }

      const row = byKind.get(request_.kind) ?? { kind: request_.kind, generate: 0, credits: 0 };
      row.generate += 1;
      row.credits += cost.credits;
      byKind.set(request_.kind, row);
    }
  }

  const ceiling = DEFAULT_RUNNER_OPTIONS.creditCeiling;
  const usdCeiling = DEFAULT_RUNNER_OPTIONS.usdCeiling;
  return {
    ok: true,
    scenes: plan.draft.scenes.length,
    requests,
    cached,
    generate,
    credits,
    usd: usd === null ? null : Math.round(usd * 100) / 100,
    creditsIfCold,
    ceiling,
    usdCeiling,
    unpricedGenerations,
    // Same comparison `runAdapters` makes, so the number shown is the number
    // that will refuse.
    overUsdCeiling: usd !== null && usd > usdCeiling,
    // `runAdapters` throws rather than trimming, so this is a refusal in waiting.
    overCeiling: credits > ceiling,
    byKind: [...byKind.values()].sort((a, b) => b.credits - a.credits),
    attempts: plan.acceptedOnAttempt,
  };
}
