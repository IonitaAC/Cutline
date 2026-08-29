/**
 * Generation runner — implementation plan §3 step 3 and §11.
 *
 * Owns the submit / poll / fetch lifecycle for every generation request in a
 * storyboard, and the four rules that make it safe to point at a paid provider:
 *
 *   1. Job ids hit disk the moment they exist. A crash mid-poll resumes.
 *   2. The cache is checked first, always. Editing scene 4's caption must not
 *      regenerate scenes 1 to 3.
 *   3. Assets land as local files. Never a remote URL in the composition.
 *   4. Everything is ffprobed; the measured duration wins over the plan.
 *
 * Identical requests are submitted once and shared. Two scenes asking for the
 * same b-roll is a cache hit even on the very first run.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type {
  AssetKind,
  GenerationRequest,
  ResolvedAsset,
  SceneDraft,
  StoryboardDraft,
} from '../schema/storyboard.js';
import type { AdapterSet, JobRecord, JobsFile, RunnerOptions } from './types.js';
import { DEFAULT_RUNNER_OPTIONS } from './types.js';
import { cacheFilePath, lookup, store } from './cache.js';
import { fromRoot } from '../util/paths.js';

const EXTENSION_BY_KIND: Record<string, string> = {
  footage: '.mp4',
  avatar: '.mp4',
  voice: '.wav',
};

export interface GenerateStats {
  requested: number;
  cacheHits: number;
  generated: number;
  failed: number;
  estimatedCredits: number;
  spentCredits: number;
  /**
   * Credits this run has *authorised a provider to charge* — every submit,
   * including retries, whether or not the asset was delivered.
   *
   * `spentCredits` counts only the `done` path, which is what the piece cost
   * when everything worked. A provider bills for the attempt, so a run with two
   * failed submits and one success has spent one asset's worth and authorised
   * three. The ceiling is checked against this number, not that one.
   */
  authorisedCredits: number;

  /**
   * The same three numbers in money, summed over only the generations whose
   * adapter could price itself.
   *
   * These are **lower bounds on the real spend**, not the whole of it: an
   * adapter with no published per-call price reports no `usd` and adds nothing
   * here. `unpricedGenerations` counts how many of those a run contains, so a
   * report can say "at least $X, plus N unpriced" rather than quietly implying
   * $X was all of it.
   */
  estimatedUsd: number;
  spentUsd: number;
  authorisedUsd: number;
  /** Generations whose adapter reported no `usd`. See above. */
  unpricedGenerations: number;

  /**
   * What providers said the finished jobs actually cost, summed over the ones
   * that said anything at all.
   *
   * This is the only real number in the money story. `estimatedCredits` and
   * `estimatedUsd` are our arithmetic over `estimateCost`, which is a
   * documented figure for exactly one provider and a `PLACEHOLDER` for the
   * rest. `reportedBy` counts how many jobs contributed, so a report can say
   * "3 of 6 jobs reported a cost" instead of implying the total covers the run.
   */
  reportedCredits: number;
  reportedUsd: number;
  reportedBy: number;
}

/**
 * Every counter at zero.
 *
 * Exported because `scripts/generate.ts` also needs a `GenerateStats` before a
 * run has produced one, and it used to build its own object literal - which TS
 * then inferred as a *narrower* type, so every field added to `GenerateStats`
 * broke that file with an error pointing at the reporting line rather than at
 * the literal that was out of date. One definition, one place to update.
 */
export function emptyStats(): GenerateStats {
  return {
    requested: 0,
    cacheHits: 0,
    generated: 0,
    failed: 0,
    estimatedCredits: 0,
    spentCredits: 0,
    authorisedCredits: 0,
    estimatedUsd: 0,
    spentUsd: 0,
    authorisedUsd: 0,
    unpricedGenerations: 0,
    reportedCredits: 0,
    reportedUsd: 0,
    reportedBy: 0,
  };
}

export interface GenerateResult {
  /** sceneId -> measured assets, in the order the scene requested them. */
  assets: Map<string, ResolvedAsset[]>;
  jobs: JobRecord[];
  stats: GenerateStats;
  warnings: string[];
}

interface PendingWork {
  cacheKey: string;
  kind: GenerationRequest['kind'];
  request: GenerationRequest;
  /** Every (scene, slot) that wants this asset. */
  claims: Array<{ sceneId: string; index: number }>;
  estimatedCredits: number;
  /** Absent when the adapter cannot price itself. Never guessed as 0. */
  estimatedUsd: number | undefined;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const jobsPath = (runId: string): string => fromRoot('runs', runId, 'jobs.json');

function persistJobs(runId: string, jobs: JobRecord[]): void {
  const file = jobsPath(runId);
  mkdirSync(path.dirname(file), { recursive: true });
  const payload: JobsFile = { runId, updatedAt: new Date().toISOString(), jobs };
  writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
}

function loadJobs(runId: string): JobRecord[] {
  const file = jobsPath(runId);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as JobsFile;
    return Array.isArray(parsed.jobs) ? parsed.jobs : [];
  } catch {
    return [];
  }
}

/** Requests, flattened out of the draft with their originating scene. */
function enumerateRequests(draft: StoryboardDraft): Array<{ sceneId: string; index: number; request: GenerationRequest }> {
  const out: Array<{ sceneId: string; index: number; request: GenerationRequest }> = [];
  for (const scene of draft.scenes as SceneDraft[]) {
    const requests: GenerationRequest[] = scene.generate;
    requests.forEach((request, index) => out.push({ sceneId: scene.id, index, request }));
  }
  return out;
}

export async function generateAssets(
  draft: StoryboardDraft,
  runId: string,
  adapters: AdapterSet,
  overrides: Partial<RunnerOptions> = {},
): Promise<GenerateResult> {
  const options: RunnerOptions = { ...DEFAULT_RUNNER_OPTIONS, ...overrides };
  const warnings: string[] = [];
  const assets = new Map<string, ResolvedAsset[]>();

  const place = (sceneId: string, index: number, asset: ResolvedAsset): void => {
    const list = assets.get(sceneId) ?? [];
    list[index] = asset;
    assets.set(sceneId, list);
  };

  const entries = enumerateRequests(draft);
  const stats: GenerateStats = { ...emptyStats(), requested: entries.length };

  /* ── 1. cache first, and collapse duplicate requests ── */

  const pending = new Map<string, PendingWork>();

  for (const { sceneId, index, request } of entries) {
    const adapter = adapters[request.kind];
    if (!adapter) {
      warnings.push(`${sceneId}: no adapter registered for kind "${request.kind}"`);
      continue;
    }

    const cacheKey = adapter.cacheKey(request);
    const cached = lookup(cacheKey);
    if (cached) {
      stats.cacheHits += 1;
      place(sceneId, index, cached);
      continue;
    }

    const existing = pending.get(cacheKey);
    if (existing) {
      existing.claims.push({ sceneId, index });
      continue;
    }

    const estimate = adapter.estimateCost(request);
    stats.estimatedCredits += estimate.credits;

    /*
     * Only a **paid** adapter's dollars are money.
     *
     * `mock-footage` reports `usd` — 0.14 a second, a Phase 2 touch so the
     * estimate looked realistic before any provider existed — and
     * `fixture.ts` reports `usd: 0`. Neither is anyone's card. Counting the
     * mock's simulated price against a real-money ceiling made a free run
     * refuse itself: `eval-run --adapters mock` died on
     * `partnership-announcement` at "$33.04 exceeds the ceiling of $25.00",
     * having spent nothing and being incapable of spending anything.
     *
     * `requiresCredential` is exactly the flag that says "this bills someone",
     * so it is what decides whether a figure is money or set dressing.
     */
    const paid = Boolean(adapter.requiresCredential);
    const usd = paid ? estimate.usd : undefined;
    if (paid) {
      if (typeof usd === 'number') stats.estimatedUsd += usd;
      else stats.unpricedGenerations += 1;
    }
    pending.set(cacheKey, {
      cacheKey,
      kind: request.kind,
      request,
      claims: [{ sceneId, index }],
      estimatedCredits: estimate.credits,
      estimatedUsd: usd,
    });
  }

  if (pending.size === 0) {
    return { assets, jobs: loadJobs(runId), stats, warnings };
  }

  /* ── 2. cost ceiling, before anything is submitted ── */

  if (stats.estimatedCredits > options.creditCeiling) {
    throw new Error(
      `Estimated ${stats.estimatedCredits} credits for ${pending.size} generations exceeds the ceiling of ${options.creditCeiling}. ` +
      `Raise creditCeiling deliberately, or cut scenes.`,
    );
  }

  /*
   * And the same in money, which is the guard that means anything once two
   * providers with different credit units are in one run.
   *
   * The message says "at least" whenever some generations could not be priced,
   * because the number is a floor. Refusing on a floor is the right direction —
   * the true cost can only be higher.
   */
  if (stats.estimatedUsd > options.usdCeiling) {
    const unpriced = stats.unpricedGenerations > 0
      ? ` (plus ${stats.unpricedGenerations} generation(s) whose provider publishes no per-call price, so the real total is higher)`
      : '';
    throw new Error(
      `Estimated $${stats.estimatedUsd.toFixed(2)} for ${pending.size} generations exceeds the ceiling of ` +
      `$${options.usdCeiling.toFixed(2)}${unpriced}. Raise usdCeiling deliberately, cut scenes, or pick a cheaper provider.`,
    );
  }

  /*
   * This gate alone does not bound the run, and until 26 Aug 2026 nothing did.
   *
   * It fires once, before the first submit. A `failed` poll then re-submits, and
   * the old code never re-asked — so a run could authorise `maxAttempts x
   * creditCeiling` of provider work while reporting `spentCredits: 0`, because
   * spend was only counted on the `done` path. Measured at the defaults: a job
   * estimated at 100 against a ceiling of 100 submitted three times, 300 credits
   * of work, and the summary said nothing.
   *
   * Harmless while every adapter reported mock or zero credits. Not harmless the
   * day a real key exists, and less so when the key belongs to whoever installed
   * this. So every submit below is counted against the same ceiling, and a retry
   * that would cross it does not happen.
   */

  /* ── 3. resume anything a previous run already finished ── */

  const jobs: JobRecord[] = loadJobs(runId);
  for (const job of jobs) {
    if (job.status !== 'done' || !job.assetPath) continue;
    const work = pending.get(job.cacheKey);
    if (!work) continue;
    const cached = lookup(job.cacheKey);
    if (!cached) continue;
    for (const claim of work.claims) place(claim.sceneId, claim.index, cached);
    pending.delete(job.cacheKey);
    stats.cacheHits += 1;
  }

  /* ── 3b. re-adopt whatever was still in flight when the last run died ── */

  const active = new Map<string, { work: PendingWork; job: JobRecord; deadline: number }>();
  /** In-flight records this draft no longer claims. Warned about below. */
  const orphaned: JobRecord[] = [];

  // Step 3 only recovers jobs that had already finished. A job that was still
  // `pending` when the process died has its id on disk — that is the whole point
  // of rule 1 — but without this loop it falls through to step 4 and is submitted
  // again, so the provider is paid twice for one asset and the first job is
  // orphaned mid-flight. Measured on 14 cold jobs at MOCK_LATENCY=realistic: the
  // restart waited a fresh 124s and left 28 job records for 14 assets.
  //
  // Invisible at the default mock latency (120-900ms) because the window to crash
  // inside is almost nil, which is exactly why §11 asks for a realistic-latency run.
  //
  // The deadline is a fresh budget rather than `submittedAt + jobTimeoutMs`: a job
  // the provider has been holding for hours answers `done` or `failed` on the next
  // poll anyway, and one extra poll is free where a wrong re-submit costs money.
  for (const job of jobs) {
    if (job.status !== 'pending') continue;
    const work = pending.get(job.cacheKey);
    // Already served from cache in step 1, or claimed by an earlier duplicate
    // record — the delete below makes this loop idempotent over a jobs.json that
    // a previous version of this bug left with two records per asset.
    if (!work) {
      orphaned.push(job);
      continue;
    }

    active.set(job.jobId, { work, job, deadline: Date.now() + options.jobTimeoutMs });
    pending.delete(job.cacheKey);
    warnings.push(
      `${job.claimedBy.join('+')}: re-adopted in-flight ${job.kind} job ${job.jobId} from a previous run; ` +
      `polling it instead of paying for it twice`,
    );
  }

  /*
   * A `pending` record nothing in this draft claims is money in flight that
   * nobody is watching, and until now it was skipped in silence.
   *
   * It happens whenever a run dies mid-flight and the draft then changes: an
   * edit rewrites a caption, the request hashes to a different `cacheKey`, and
   * the old job no longer matches anything. The provider is still holding it and
   * will still bill for it; the new request is submitted alongside; and the
   * stale record sits at `pending` in `jobs.json` for ever because nothing polls
   * it to a terminal state.
   *
   * `START-HERE.md` named both halves of this as uncovered on 25 Aug — "a record
   * whose cacheKey no longer matches is silently re-submitted with no warning"
   * and "a duplicate pending record stays pending for ever". They are the same
   * record seen from two sides.
   *
   * This does not poll them. Recovering an orphan would mean waiting on work the
   * draft no longer wants, on every run, to salvage an asset keyed to a request
   * nobody asked for — a real option, but a design decision about run duration
   * rather than a bug fix. What it does is stop the loss being invisible, which
   * is the part that made it dangerous: §11's rule is that money must never be
   * spent without a record, and a record nobody reads is the same thing.
   */
  for (const job of orphaned) {
    warnings.push(
      `${job.claimedBy.join('+')}: ${job.kind} job ${job.jobId} was left in flight by an earlier run and ` +
      `nothing in this draft claims it any more — the draft changed after it was submitted. It is NOT being ` +
      `polled and NOT being resubmitted; the provider may still bill for it. Its record stays "pending" in ` +
      `runs/${runId}/jobs.json (cacheKey ${job.cacheKey.slice(0, 12)}…) so it can be inspected or cancelled.`,
    );
  }

  /* ── 4. submit whatever is left, persisting job ids as they are created ── */

  for (const work of pending.values()) {
    const adapter = adapters[work.kind]!;
    const submitted = await adapter.submit(work.request);
    stats.authorisedCredits += work.estimatedCredits;
    if (typeof work.estimatedUsd === 'number') stats.authorisedUsd += work.estimatedUsd;

    const job: JobRecord = {
      jobId: submitted.jobId,
      claimedBy: work.claims.map(c => c.sceneId),
      kind: work.kind,
      adapterId: adapter.id,
      adapterVersion: adapter.version,
      cacheKey: work.cacheKey,
      submittedAt: submitted.submittedAt,
      status: 'pending',
      attempts: 1,
      estimatedCredits: work.estimatedCredits,
    };
    jobs.push(job);
    // Rule 1: on disk before the next line runs.
    persistJobs(runId, jobs);

    active.set(submitted.jobId, { work, job, deadline: Date.now() + options.jobTimeoutMs });
  }

  /* ── 5. poll with backoff until everything settles ── */

  /*
   * The floor is the slowest thing in flight, not the configured default.
   *
   * A provider that publishes updates every five seconds and is asked every one
   * returns the same answer four times and may return 429 instead. Taken from
   * the adapters that actually have work outstanding, so a mock-only run is not
   * slowed by a paid adapter merely being registered in the set.
   */
  const pollFloorMs = Math.max(
    options.pollIntervalMs,
    ...[...active.values()].map(entry => adapters[entry.work.kind]?.minPollIntervalMs ?? 0),
  );

  let interval = pollFloorMs;

  while (active.size > 0) {
    await sleep(interval);
    interval = Math.min(interval * 2, options.maxPollIntervalMs);

    for (const [jobId, entry] of [...active.entries()]) {
      const adapter = adapters[entry.work.kind]!;

      if (Date.now() > entry.deadline) {
        entry.job.status = 'failed';
        entry.job.error = `timed out after ${Math.round(options.jobTimeoutMs / 1000)}s`;
        active.delete(jobId);
        stats.failed += 1;
        warnings.push(`${entry.job.claimedBy.join('+')}: ${entry.work.kind} job ${jobId} ${entry.job.error}`);
        persistJobs(runId, jobs);
        continue;
      }

      const result = await adapter.poll(jobId);

      if (result.status === 'pending') continue;

      if (result.status === 'failed') {
        active.delete(jobId);

        /*
         * A retry is a second charge for the same asset, so it is priced before
         * it is made. Refusing here rather than at the top of the run is
         * deliberate: capping `estimate x maxAttempts` up front would refuse
         * legitimate work — a 2196-credit piece against the 4000 ceiling would
         * never start — while this refuses only the attempt that actually
         * crosses the line.
         */
        const wouldAuthorise = stats.authorisedCredits + entry.work.estimatedCredits;
        const wouldAuthoriseUsd = stats.authorisedUsd + (entry.work.estimatedUsd ?? 0);
        // Both ceilings gate a retry. Either one alone would let the other's
        // unit run away — which is the whole reason there are two.
        const affordable = wouldAuthorise <= options.creditCeiling && wouldAuthoriseUsd <= options.usdCeiling;

        /*
         * An adapter may say a retry cannot help — a rejected key, a spent
         * balance, a request the provider will reject identically next time.
         * Absent means "retry", so an adapter that says nothing behaves exactly
         * as it did before this existed.
         *
         * Worth spending the branch on: in a bring-your-own-key tool the most
         * common failure is a wrong key, and without this the person waits
         * through three submits and two backoffs to read the message that was
         * already correct on the first one.
         */
        const cannotHelp = result.retryable === false;

        if (entry.job.attempts < options.maxAttempts && affordable && !cannotHelp) {
          const retry = await adapter.submit(entry.work.request);
          stats.authorisedCredits += entry.work.estimatedCredits;
          if (typeof entry.work.estimatedUsd === 'number') stats.authorisedUsd += entry.work.estimatedUsd;
          entry.job.jobId = retry.jobId;
          entry.job.attempts += 1;
          entry.job.submittedAt = retry.submittedAt;
          entry.job.status = 'pending';
          delete entry.job.error;
          persistJobs(runId, jobs);

          active.set(retry.jobId, {
            work: entry.work,
            job: entry.job,
            deadline: Date.now() + options.jobTimeoutMs,
          });
          // A retry restarts the wait, so drop back to the fast interval —
          // which is the provider's floor, not necessarily the configured one.
          interval = pollFloorMs;
          warnings.push(
            `${entry.job.claimedBy.join('+')}: ${entry.work.kind} failed (${result.error ?? 'no reason given'}), retry ${entry.job.attempts}/${options.maxAttempts}`,
          );
        } else {
          entry.job.status = 'failed';
          entry.job.error = result.error ?? 'unknown failure';
          stats.failed += 1;
          warnings.push(
            cannotHelp
              ? `${entry.job.claimedBy.join('+')}: ${entry.work.kind} failed and was not retried (${entry.job.error}) — ` +
                'the provider gave an answer that will not change within this run, so the remaining ' +
                `${options.maxAttempts - entry.job.attempts} attempt(s) were not spent.`
              : affordable
              ? `${entry.job.claimedBy.join('+')}: ${entry.work.kind} failed permanently after ${entry.job.attempts} attempts (${entry.job.error})`
              : `${entry.job.claimedBy.join('+')}: ${entry.work.kind} failed (${entry.job.error}) and was not retried — ` +
                `another attempt would authorise ${wouldAuthorise} credits against the ${options.creditCeiling} ceiling ` +
                `and $${wouldAuthoriseUsd.toFixed(2)} against the $${options.usdCeiling.toFixed(2)} one. ` +
                `${stats.authorisedCredits} credits and $${stats.authorisedUsd.toFixed(2)} already authorised this run.`,
          );
          persistJobs(runId, jobs);
        }
        continue;
      }

      /*
       * What it really cost, if the provider said.
       *
       * Taken from the poll that settled the job rather than from `submit`,
       * because a provider that revises its figure while the job runs - Runway
       * returns `estimatedCost` on every poll - is most likely to be right on
       * the last one.
       */
      if (typeof result.costCredits === 'number' || typeof result.costUsd === 'number') {
        stats.reportedCredits += result.costCredits ?? 0;
        stats.reportedUsd += result.costUsd ?? 0;
        stats.reportedBy += 1;
      }

      /* done: fetch straight into the cache, then commit the sidecar */
      active.delete(jobId);

      const ext = EXTENSION_BY_KIND[entry.work.kind] ?? '.bin';
      const destination = cacheFilePath(entry.work.cacheKey, ext);
      mkdirSync(path.dirname(destination), { recursive: true });

      await adapter.fetch(jobId, destination);

      const asset = store({
        assetId: entry.work.cacheKey,
        kind: entry.work.kind,
        sourceFile: destination,
        adapterId: adapter.id,
        adapterVersion: adapter.version,
      });

      for (const claim of entry.work.claims) place(claim.sceneId, claim.index, asset);

      entry.job.status = 'done';
      entry.job.assetPath = asset.path;
      stats.generated += 1;
      stats.spentCredits += entry.work.estimatedCredits;
      if (typeof entry.work.estimatedUsd === 'number') stats.spentUsd += entry.work.estimatedUsd;
      persistJobs(runId, jobs);
    }
  }

  // Drop holes left by failed jobs so downstream code never sees a sparse array.
  for (const [sceneId, list] of assets) {
    assets.set(sceneId, list.filter((a): a is ResolvedAsset => Boolean(a)));
  }

  return { assets, jobs, stats, warnings };
}

/* ─────────────── current claims, for a job queue ─────────────── */

export interface CurrentClaim {
  sceneId: string;
  index: number;
  kind: AssetKind;
}

/**
 * Which scenes reference each cached asset **right now**, keyed by cache key.
 *
 * `JobRecord.claimedBy` is a submission record and goes out of date the moment
 * an edit moves a request between scenes — deliberately, because history should
 * not be rewritten. But a job queue that showed history and labelled it as the
 * present would be lying to whoever is watching a render, which is what HANDOFF
 * §7.2 meant by "misleading in the Phase 7 job queue".
 *
 * So a queue joins the two: `jobs.json` for what happened (when it was
 * submitted, how many attempts, what it cost) and this for what it is for now.
 * The join key is the cache key, which is the only identifier that survives an
 * edit — the same reason lookups already use it rather than the scene id.
 *
 * Pure and cheap: no disk, no network, no adapter calls beyond `cacheKey()`.
 */
export function currentClaims(
  draft: StoryboardDraft,
  adapters: AdapterSet,
): Map<string, CurrentClaim[]> {
  const claims = new Map<string, CurrentClaim[]>();
  for (const { sceneId, index, request } of enumerateRequests(draft)) {
    const adapter = adapters[request.kind];
    if (!adapter) continue;
    const key = adapter.cacheKey(request);
    const list = claims.get(key) ?? [];
    list.push({ sceneId, index, kind: request.kind });
    claims.set(key, list);
  }
  return claims;
}

/**
 * `JobRecord`s annotated with who uses them now, and whether that still matches
 * who asked for them.
 *
 * `orphaned` is the interesting flag: a job whose asset no scene references any
 * more. It is not an error — the asset is still cached and an undo would bring
 * its scene back — but a queue should show it differently from work that is
 * still wanted.
 */
export function describeJobs(
  jobs: JobRecord[],
  draft: StoryboardDraft,
  adapters: AdapterSet,
): Array<JobRecord & { usedBy: string[]; orphaned: boolean; movedSinceSubmit: boolean }> {
  const claims = currentClaims(draft, adapters);
  return jobs.map(job => {
    const usedBy = (claims.get(job.cacheKey) ?? []).map(c => c.sceneId);
    const submitted = [...job.claimedBy].sort().join(',');
    return {
      ...job,
      usedBy,
      orphaned: usedBy.length === 0,
      movedSinceSubmit: usedBy.length > 0 && [...usedBy].sort().join(',') !== submitted,
    };
  });
}
