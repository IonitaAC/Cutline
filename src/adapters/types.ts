/**
 * Adapter contract — implementation plan §11.
 *
 * Job-based, because Kling and Seedance are submit, poll for minutes, download.
 * Writing this as `async fn(req) -> {url, duration}` is the mistake that makes
 * the real integration a rewrite instead of a swap: there is nowhere to persist
 * a job id, nowhere to resume after a crash, and no way to show a queue.
 */
import type { AssetKind, GenerationRequest, ResolvedAsset } from '../schema/storyboard.js';

export interface CostEstimate {
  credits: number;
  usd?: number;
}

export type JobStatus = 'pending' | 'done' | 'failed';

export interface PollResult {
  status: JobStatus;
  /** Where the finished asset can be fetched from. Provider-side URL or path. */
  assetUrl?: string;
  error?: string;
  /** 0..1 when the provider reports it. UI only, never used for timing. */
  progress?: number;

  /**
   * What the provider says this job actually cost, when it says so at all.
   *
   * Every `estimateCost` here except Seedance's is a `PLACEHOLDER`, because most
   * providers publish no per-call price. But several *report* one on the job
   * itself — Runway returns `estimatedCost.credits` on the submit response and
   * on every poll — and that number is the truth our estimate is guessing at.
   *
   * Reported, never spent against: the ceiling has to refuse *before* a submit,
   * and this arrives after. What it buys is a run that can say "estimated 60,
   * the provider charged 48", which is how a placeholder stops being permanent.
   * One authenticated call replaces a guess.
   */
  costCredits?: number;
  costUsd?: number;

  /**
   * Whether another attempt could plausibly succeed. Absent means yes.
   *
   * The runner's bounded retry is the right default for a provider that fell
   * over: submit again, back off, stop at `maxAttempts`. It is the wrong answer
   * for a rejected key, an exhausted balance or a malformed request, because
   * none of those change inside one run — so the retry spends a call and a wait
   * to be told the same thing three times, and the person waits three times as
   * long to see the message that was already correct on the first attempt.
   *
   * That matters more here than it reads: in a bring-your-own-key tool the
   * single most common failure is a key that is wrong, and it is the first
   * thing a new user hits.
   *
   * **Absent, not `true`, is the default** — an adapter that says nothing keeps
   * the old behaviour exactly, and `retryable: false` is a claim an adapter has
   * to make deliberately. `src/adapters/http-media.ts` holds the shared rule
   * that maps an HTTP status onto it.
   */
  retryable?: boolean;
}

export interface SubmitResult {
  jobId: string;
  submittedAt: string;
}

export interface Adapter<Req extends GenerationRequest = GenerationRequest> {
  id: string;                  // 'kling-v2', 'mock-footage', 'elevenlabs'
  kind: AssetKind;
  /**
   * Part of the cache key. Bump to invalidate every asset this adapter has
   * produced — a provider changing its model silently is otherwise invisible.
   */
  version: string;

  /**
   * The `PROVIDERS` id whose key this adapter authenticates with, when it needs
   * one. Absent on the mocks and on the fixture sets, which spend nothing.
   *
   * Declared rather than inferred because "does this adapter cost money" had no
   * answer at the type level, and the harness was guessing it from the id: any
   * adapter that was not a `mock-` one was assumed to be a fixture library on
   * disk. That held only while fixtures were the only non-mock adapters, and
   * `elevenlabs-voice` was the first that broke it.
   *
   * `adapter-check` reads this to skip live checks when the key is absent,
   * rather than failing a conformance run for a machine that simply has no
   * credentials — which is every CI machine, and the default here.
   */
  requiresCredential?: string;

  /**
   * The shortest interval this provider wants to be polled at, in ms.
   *
   * Runway's reference says consumers "should not expect updates more frequent
   * than once every five seconds for a given task", and `DEFAULT_RUNNER_OPTIONS`
   * opens at 1000. Polling four times faster than a provider publishes is how a
   * run earns a 429 for no information.
   *
   * Absent on the mocks and fixtures, which answer from memory and from disk.
   */
  minPollIntervalMs?: number;

  /** sha256(id + version + canonical request). Stable across runs and machines. */
  cacheKey(req: Req): string;
  estimateCost(req: Req): CostEstimate;

  submit(req: Req): Promise<SubmitResult>;
  poll(jobId: string): Promise<PollResult>;
  /** Downloads and ffprobes. The measured duration is authoritative. */
  fetch(jobId: string, destPath: string): Promise<ResolvedAsset>;
}

/** Registry of adapters by the kind of asset they produce. */
export type AdapterSet = Record<AssetKind, Adapter>;

/* ─────────────── job persistence ─────────────── */

/**
 * Plan §11 rule 1: persist job ids to disk the moment you submit. A crash
 * mid-poll must resume, not pay twice.
 */
export interface JobRecord {
  jobId: string;
  /**
   * Which scenes claimed this asset **at the moment it was submitted**, and
   * nothing more recent than that.
   *
   * A job is submitted once; an edit afterwards can rename scenes, move a
   * request between them, or drop the scene that asked for it, and none of that
   * reaches a record already on disk. That is correct — a submission record is
   * history — but it used to be a single joined string called `sceneId`, which
   * reads like an answer to "which scene is this for?" and would have been
   * quietly wrong in the Phase 7 job queue. HANDOFF §7.2 flagged it as
   * "harmless now, misleading in a queue".
   *
   * So it is a list, it is past tense, and a UI that needs the *current*
   * mapping calls `currentClaims()` in `runner.ts` instead — which derives it
   * from the live draft by cache key, the same way the cache does.
   */
  claimedBy: string[];
  kind: AssetKind;
  adapterId: string;
  adapterVersion: string;
  cacheKey: string;
  submittedAt: string;
  status: JobStatus;
  /** Set once fetched. Relative path under the project root. */
  assetPath?: string;
  error?: string;
  attempts: number;
  estimatedCredits: number;
}

export interface JobsFile {
  runId: string;
  updatedAt: string;
  jobs: JobRecord[];
}

/* ─────────────── runner options ─────────────── */

export interface RunnerOptions {
  /** Poll interval floor; doubles on each attempt up to maxPollIntervalMs. */
  pollIntervalMs: number;
  maxPollIntervalMs: number;
  /** Hard timeout per job. A stuck Kling job must not hang the run forever. */
  jobTimeoutMs: number;
  /** Retries after a `failed` poll result. */
  maxAttempts: number;
  /** Refuse to submit when the estimated spend exceeds this. */
  creditCeiling: number;
  /**
   * The same guard, in money, and the one that means something across providers.
   *
   * `creditCeiling` compares a number whose unit changes per adapter: a mock
   * credit, an ElevenLabs character and a Runway credit are three different
   * things, and adding them up is arithmetic on incompatible units. It is kept
   * because it is what every existing run record and golden was approved
   * against, and because it still catches a runaway planner.
   *
   * `usd` on `CostEstimate` is the only figure that means the same thing
   * everywhere, so this is the ceiling that actually protects a person's card.
   *
   * **It binds only on what can be priced.** An adapter that reports no `usd`
   * contributes nothing to the total, so this is a floor on the real spend
   * rather than the whole of it — every message that quotes it says so, because
   * a money ceiling that silently under-counts is worse than no money ceiling.
   */
  usdCeiling: number;
}

export const DEFAULT_RUNNER_OPTIONS: RunnerOptions = {
  pollIntervalMs: 1_000,
  maxPollIntervalMs: 15_000,
  jobTimeoutMs: 10 * 60_000,
  maxAttempts: 3,
  /*
   * 4000, was 1000.
   *
   * Raised deliberately, because the beat model changed what a normal run costs
   * rather than because a run misbehaved. The old ceiling was set when a 30s
   * piece was 12–20 scenes; the workbook's shot-count band is 15–30 shots at
   * 30s and roughly double that at 60s, so a legitimate 45s trailer now asks for
   * ~24 generations and a Tier D piece will ask for far more.
   *
   * This is still a guard, not a formality: it exists so a runaway planner
   * cannot spend real Kling credits unattended, and 4000 is roughly a full
   * 120s Tier D piece — past that, something is wrong and stopping is correct.
   * The local fixture providers report 0 credits, so this only ever binds on
   * the mock and on real paid adapters, which is where it belongs.
   */
  creditCeiling: 4_000,
  /*
   * 25 USD.
   *
   * Sized against the most expensive thing this tool can currently ask for:
   * Seedance at 1080p is about USD 0.41 per second, so a 60s piece drawing ~12
   * generated shots of 5s is roughly 25 dollars. That makes this a ceiling a
   * legitimate run brushes rather than one it never reaches - which is the
   * point, because a guard nobody ever hits is a guard nobody has tested.
   *
   * Raise it deliberately for a long Tier D piece, the same way `creditCeiling`
   * was raised when the beat model changed what a normal run costs.
   */
  usdCeiling: 25,
};
