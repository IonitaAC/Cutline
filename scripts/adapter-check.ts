/**
 * Adapter conformance — "is this adapter safe to point at a paid provider?"
 *
 *   npm run adapter-check
 *   npm run adapter-check -- --adapters fixture-ltx
 *   npm run adapter-check -- --only retry
 *
 * ## Why this exists
 *
 * The four rules in `src/adapters/runner.ts` that protect money — resume
 * without re-paying, bounded retry, a job timeout, and a credit ceiling checked
 * before anything is submitted — had no automated test at all. The re-adopt
 * rule exists because someone measured a restart that left 28 job records for
 * 14 assets, and until now it was guarded by a comment. When Phase 8 lands and
 * `ADAPTER_SETS` gains a real entry, "does the Kling adapter comply?" has to be
 * a command that exits 0 or 1, not an afternoon of reading.
 *
 * Two halves, one exit code:
 *
 *   half A  set-independent. Two things: the *runner's* rules, driven by stub
 *           adapters defined in this file, which count their own
 *           submit/poll/fetch calls and misbehave to order; and the seven real
 *           providers' *HTTP error mapping*, driven by a stubbed
 *           `globalThis.fetch`. Nothing under `src/` changes, so no golden, no
 *           eval baseline and no review verdict can move because of this
 *           harness, and no request leaves the machine.
 *   half B  the *adapter contract*, asked of whichever set `--adapters` names.
 *           Half B fetches into `runs/conformance-<id>/` and never calls
 *           `store()`, so it never writes into `assets/cache/` — the directory
 *           the ten approved goldens are served from.
 *
 * ## Every check has a control
 *
 * This comes from a bug fixed on 19 August: a golden harness reported
 * `0 passed · 0 failed` and looked green for weeks because nothing proved it
 * was capable of checking anything. So the re-adopt check does not merely
 * assert "0 submits"; it runs the same draft *without* the pending record on
 * disk and asserts 1 submit, which is what proves the counter counts. A check
 * whose control does not fail in the opposite direction is itself a failure.
 *
 * For the same reason a run that selects zero checks exits 1, not 0.
 *
 * ## What a pass means
 *
 * Only that the adapter obeys the contract the runner assumes. It says nothing
 * about whether a provider's output is any good and nothing about its pricing
 * being right.
 *
 * ## Exit codes
 *
 *   0  every selected check passed
 *   1  any check failed, zero checks were selected, or setup/cleanup failed
 *
 * There is deliberately no code 2. Unlike `scripts/golden.ts` this suite is
 * environment-independent — it needs ffmpeg and nothing else — and a third code
 * would dilute the one that already means something in this repo.
 */
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

import type {
  AssetKind,
  FootageRequest,
  GenerationRequest,
  ResolvedAsset,
  StoryboardDraft,
} from '../src/schema/storyboard.js';
import type {
  Adapter,
  AdapterSet,
  CostEstimate,
  JobRecord,
  JobsFile,
  PollResult,
  RunnerOptions,
  SubmitResult,
} from '../src/adapters/types.js';
import { generateAssets } from '../src/adapters/runner.js';
import { cacheDir, makeCacheKey } from '../src/adapters/cache.js';
import {
  ADAPTER_SETS,
  DEFAULT_ADAPTERS,
  adapterSetNames,
  mockSourcedKinds,
  resolveAdapterSet,
} from '../src/adapters/registry.js';
import { resetMockState } from '../src/adapters/mock.js';
import { runwayFootageAdapter } from '../src/adapters/runway.js';
import { lumaFootageAdapter } from '../src/adapters/luma.js';
import { klingFootageAdapter } from '../src/adapters/kling.js';
import { seedanceFootageAdapter } from '../src/adapters/seedance.js';
import { veoFootageAdapter } from '../src/adapters/veo.js';
import { heygenAvatarAdapter } from '../src/adapters/heygen.js';
import { elevenLabsVoiceAdapter } from '../src/adapters/elevenlabs.js';
import { resetFixtureState, libraryDir } from '../src/adapters/fixture.js';
import { isConfigured } from '../src/ui/credentials.js';
import { FixtureLibrary, entriesOfKind, requiresExactMatch } from '../src/schema/fixtures.js';
import { probe } from '../src/media/probe.js';
import { fromRoot } from '../src/util/paths.js';
import { parseOrThrow } from '../src/util/zod.js';

/* ─────────────── arguments ─────────────── */

interface Args {
  /** Which registered set half B interrogates. Half A is set-independent. */
  adapters: string;
  /** Substring filter over check ids, for working on one row at a time. */
  only: string | null;
  /** Run every registered set, one child process each. See `runEverySet`. */
  all: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { adapters: DEFAULT_ADAPTERS, only: null, all: false };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--all':
        args.all = true;
        break;
      case '--adapters': {
        const value = argv[++i];
        if (!value) throw new Error(`--adapters needs one of: ${adapterSetNames()}`);
        args.adapters = value;
        break;
      }
      case '--only': {
        const value = argv[++i];
        if (!value) throw new Error('--only needs a substring to match check ids against');
        args.only = value;
        break;
      }
      default:
        throw new Error(`Unknown argument "${argv[i]}"`);
    }
  }
  return args;
}

/* ─────────────── the sandbox ─────────────── */

/**
 * Everything this harness creates carries this prefix — run ids and stub
 * adapter ids both. Cleanup is driven by the prefix and by nothing else,
 * because `assets/cache/` also holds the assets the goldens are approved
 * against and a path glob there would delete them.
 *
 * **Nothing outside this file may use it.** `src/ui/server.ts` lets a person
 * name a run whatever they like; a UI run called `conformance-…` and left for
 * fifteen minutes would be swept by the inherited-junk pass in `cleanup()`.
 */
const PREFIX = 'conformance-';

/**
 * A nonce woven into every run id, every stub adapter id, and every request
 * payload.
 *
 * Two jobs. In the payloads it stops the checks contaminating each other
 * through the shared cache: `resume`'s control wants a cold key,
 * `cache.hit-skips-submit` wants a warm one, and whichever runs second measures
 * the first. In the *namespace* it is what makes two simultaneous runs safe —
 * the Tester measured a second run deleting the first's
 * `runs/conformance-media/stub.mp4` mid-flight, which failed three checks named
 * after money rules on a codebase where nothing was wrong. A false red naming a
 * money rule is the most expensive kind: someone spends an afternoon on it, and
 * the second time it happens they stop believing the suite.
 */
const RUN_NONCE = randomBytes(6).toString('hex');
const nonce = (checkId: string, label = ''): string => `${RUN_NONCE}/${checkId}${label ? `/${label}` : ''}`;

/** This process's own namespace: `conformance-<nonce>-`. */
const MINE = `${PREFIX}${RUN_NONCE}-`;

/** Run ids this process created. Cleanup removes these plus stale inherited junk. */
const createdRuns = new Set<string>();

function runId(suffix: string): string {
  const id = `${MINE}${suffix}`;
  createdRuns.add(id);
  return id;
}

/**
 * How old a `conformance-` artefact from *another* process must be before this
 * one treats it as abandoned rather than as a live sibling.
 *
 * A full run is 15-25 seconds, so fifteen minutes cannot reach anything still
 * working. Without the age gate, crash recovery and concurrency are
 * indistinguishable to the cleanup code and it reaches into a running sibling.
 */
const STALE_AFTER_MS = 15 * 60_000;

function isStale(target: string): boolean {
  try {
    return Date.now() - statSync(target).mtimeMs > STALE_AFTER_MS;
  } catch {
    return false;
  }
}

/**
 * One media file, generated by exactly one ffmpeg invocation per run and copied
 * by every stub `fetch`. It has to be genuinely probeable with a positive
 * duration because `store()` runs `probe()` on whatever lands in the cache.
 *
 * ~0.4s and 320x240: small enough that the copy and the two ffprobes are free,
 * and far enough from the 5.0s the requests ask for that
 * `duration.measured-wins` is unambiguous.
 */
const STUB_MEDIA_SEC = 0.4;
let stubMediaPath = '';
let stubMediaProbedSec = 0;

function buildStubMedia(): void {
  const dir = fromRoot('runs', runId('media'));
  mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, 'stub.mp4');

  const result = spawnSync(
    'ffmpeg',
    [
      '-y', '-v', 'error',
      '-f', 'lavfi',
      '-i', `testsrc=size=320x240:rate=30:duration=${STUB_MEDIA_SEC}`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-t', String(STUB_MEDIA_SEC),
      dest,
    ],
    { encoding: 'utf-8', maxBuffer: 1 << 24 },
  );
  if (result.error) {
    throw new Error(
      `ffmpeg is not on PATH. This harness needs it once per run to build a probeable stub asset.\n  ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    throw new Error(`ffmpeg failed building the stub asset:\n${result.stderr?.slice(-1500)}`);
  }

  stubMediaPath = dest;
  stubMediaProbedSec = probe(dest).durationSec;
}

/* ─────────────── stub adapters (half A) ─────────────── */

type Behaviour =
  | { kind: 'ready' }
  | { kind: 'never-ready' }
  | { kind: 'always-fail' }
  /** Fails the first `count` submissions, then succeeds. */
  | { kind: 'fail-first'; count: number }
  /** Fails saying a retry cannot help, as a rejected key does. */
  | { kind: 'fail-unretryable' };

interface StubCounts {
  submit: number;
  poll: number;
  fetch: number;
}

interface StubAdapter extends Adapter<GenerationRequest> {
  counts: StubCounts;
  /** Wall clock at every `poll`, so `backoff.interval-grows` can read the gaps. */
  polledAt: number[];
  reset(): void;
}

interface StubJob {
  request: GenerationRequest;
  attempt: number;
  readyAt: number;
}

/**
 * An `Adapter` that misbehaves to order and counts what was asked of it.
 *
 * Deliberately local to this file rather than a failure-injection switch added
 * to `src/adapters/mock.ts`. The mock's determinism is load-bearing for the
 * goldens — "a mock that lied randomly would make golden-frame regression
 * impossible" — and every new env-dependent branch there is a way for a golden
 * run to differ from an eval run. A stub that cannot reach the goldens costs a
 * few dozen lines instead.
 */
function makeStub(
  name: string,
  options: { behaviour?: Behaviour; credits?: number; usd?: number; paidAs?: string; reportsCost?: number; readyAfterMs?: number } = {},
): StubAdapter {
  const behaviour: Behaviour = options.behaviour ?? { kind: 'ready' };
  const credits = options.credits ?? 1;
  // Left undefined unless a check asks for it, so the default stub is an
  // adapter that cannot price itself — which is most of the real ones.
  const usd = options.usd;
  const readyAfterMs = options.readyAfterMs ?? 0;

  const id = `${MINE}${name}`;
  const version = '1';
  const jobs = new Map<string, StubJob>();
  const counts: StubCounts = { submit: 0, poll: 0, fetch: 0 };
  const polledAt: number[] = [];

  return {
    id,
    kind: 'footage',
    version,
    // Only set by the money checks. A stub that claims to need a credential is
    // skipped by contract.live-cycle, which is right for a paid adapter and
    // wrong for the rest of half A.
    ...(options.paidAs ? { requiresCredential: options.paidAs } : {}),
    counts,
    polledAt,
    reset(): void {
      counts.submit = 0;
      counts.poll = 0;
      counts.fetch = 0;
      polledAt.length = 0;
      jobs.clear();
    },

    cacheKey: (req: GenerationRequest): string => makeCacheKey(id, version, req),
    estimateCost: (): CostEstimate => (usd === undefined ? { credits } : { credits, usd }),

    async submit(req: GenerationRequest): Promise<SubmitResult> {
      counts.submit += 1;
      const jobId = `${id}.job${counts.submit}`;
      jobs.set(jobId, { request: req, attempt: counts.submit, readyAt: Date.now() + readyAfterMs });
      return { jobId, submittedAt: new Date().toISOString() };
    },

    async poll(jobId: string): Promise<PollResult> {
      counts.poll += 1;
      polledAt.push(Date.now());
      const state = jobs.get(jobId);

      // Unknown job id is the resume-after-crash path: a real provider is still
      // holding the job, so it answers rather than pretending it never existed.
      // `src/adapters/mock.ts` takes the same position and for the same reason.
      // What a provider says it charged, when a check asks the stub to report
      // one. Attached to every `done` so the runner sees it wherever it settles.
      const settled = (id: string): PollResult =>
        options.reportsCost === undefined
          ? { status: 'done', assetUrl: `stub://${id}` }
          : { status: 'done', assetUrl: `stub://${id}`, costCredits: options.reportsCost };

      if (!state) return settled(jobId);

      if (Date.now() < state.readyAt) return { status: 'pending', progress: 0.5 };

      switch (behaviour.kind) {
        case 'never-ready':
          return { status: 'pending', progress: 0.1 };
        case 'always-fail':
          return { status: 'failed', error: 'conformance stub: always-fail' };
        case 'fail-unretryable':
          return { status: 'failed', error: 'conformance stub: fail-unretryable', retryable: false };
        case 'fail-first':
          return state.attempt <= behaviour.count
            ? { status: 'failed', error: `conformance stub: fail-first ${state.attempt}/${behaviour.count}` }
            : settled(jobId);
        case 'ready':
        default:
          return settled(jobId);
      }
    },

    async fetch(jobId: string, destPath: string): Promise<ResolvedAsset> {
      counts.fetch += 1;
      mkdirSync(path.dirname(destPath), { recursive: true });
      copyFileSync(stubMediaPath, destPath);
      const measured = probe(destPath);
      const asset: ResolvedAsset = {
        assetId: jobId,
        kind: 'footage',
        path: path.relative(fromRoot(), destPath).split(path.sep).join('/'),
        durationSec: measured.durationSec,
        hasAudio: measured.hasAudio,
      };
      if (measured.width) asset.width = measured.width;
      if (measured.height) asset.height = measured.height;
      return asset;
    },
  };
}

/** An adapter registered for a kind no check uses. Loud if that stops being true. */
function unusedStub(kind: AssetKind): Adapter {
  const fail = (): never => {
    throw new Error(`conformance harness: the ${kind} stub was called, but no half-A check uses ${kind}`);
  };
  return {
    id: `${MINE}unused-${kind}`,
    kind,
    version: '1',
    cacheKey: () => fail(),
    estimateCost: () => fail(),
    submit: async () => fail(),
    poll: async () => fail(),
    fetch: async () => fail(),
  };
}

/** `AdapterSet` is a plain record, so a set can be one real stub and two traps. */
function stubSet(footage: StubAdapter): AdapterSet {
  return {
    footage: footage as Adapter,
    avatar: unusedStub('avatar'),
    voice: unusedStub('voice'),
  };
}

/* ─────────────── drafts, built directly ─────────────── */

/**
 * `generateAssets` reads exactly two things off a draft: each scene's `id` and
 * its `generate` array. Constructing the full `SceneDraft` shape here would add
 * a page of narrative fields that nothing in the runner looks at, so this
 * builds the part that is read and casts.
 */
function draftOf(scenes: Array<{ id: string; generate: GenerationRequest[] }>): StoryboardDraft {
  return {
    schemaVersion: 1,
    meta: {
      title: 'adapter conformance',
      targetDurationSec: 30,
      language: 'en',
      aspect: '16:9',
      styleProfile: 'hype-trailer',
      musicBedId: null,
    },
    scenes,
  } as unknown as StoryboardDraft;
}

function footageRequest(tag: string, requestedDurationSec = 5): FootageRequest {
  return {
    kind: 'footage',
    prompt: `conformance harness payload ${tag}`,
    options: { requestedDurationSec, motion: 'slow', aspect: '16:9' },
    assetId: null,
    jobId: null,
  };
}

/** Milliseconds between consecutive entries. One fewer than the input. */
function gapsBetween(stamps: number[]): number[] {
  const gaps: number[] = [];
  for (let i = 1; i < stamps.length; i++) gaps.push((stamps[i] as number) - (stamps[i - 1] as number));
  return gaps;
}

/** Overrides that keep the whole suite in seconds rather than minutes. */
const FAST: Partial<RunnerOptions> = {
  pollIntervalMs: 20,
  maxPollIntervalMs: 60,
  jobTimeoutMs: 10_000,
  maxAttempts: 3,
  creditCeiling: 100_000,
};

/* ─────────────── check plumbing ─────────────── */

interface Outcome {
  ok: boolean;
  detail: string;
  /** Not run, for a stated environmental reason. Never a silent pass. */
  skipped?: boolean;
}

interface Check {
  id: string;
  describes: string;
  run(): Promise<Outcome>;
}

const skip = (reason: string): Outcome => ({ ok: true, skipped: true, detail: reason });

/**
 * A promise that must settle inside `ms`, or the wait becomes a named failure.
 *
 * The reason this exists is `timeout.fails-not-hangs`, which asserted its wall
 * time *after* `generateAssets` resolved. With the runner's deadline check
 * removed the call never resolved, so the assertion never ran: the Tester's
 * mutation produced no line, no summary and no exit code for 90 seconds, and
 * the `finally` never fired so the run also leaked its own cache entries. The
 * one runner bug that check exists to catch was the one bug that stopped it
 * reporting — a check named `fails-not-hangs` that hangs.
 *
 * Applied to every `check.run()` as well, so no future check can take the suite
 * down with it. A harness that can hang has no worst-case runtime, and CI needs
 * one.
 */
function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  // The loser of the race is still pending; swallow a late rejection so it
  // cannot surface as an unhandled rejection after the check has been reported.
  work.catch(() => undefined);
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(`${what} did not return within ${ms}ms — it hung rather than failing`)), ms).unref();
    }),
  ]);
}

/** Collects assertion failures so one run reports every one of them, not the first. */
class Report {
  private readonly notes: string[] = [];
  private readonly problems: string[] = [];
  /** Subjects actually examined, and subjects passed over. See `outcome()`. */
  private examined = 0;
  private passedOver = 0;

  note(text: string): void {
    this.notes.push(text);
  }

  expect(condition: boolean, whenFalse: string): void {
    if (!condition) this.problems.push(whenFalse);
  }

  /** Declare that one subject — a kind, a provider — is about to be checked. */
  subject(): void {
    this.examined += 1;
  }

  /** Declare that one subject cannot be checked here, and say why. */
  skipSubject(id: string, reason: string): void {
    this.passedOver += 1;
    this.notes.push(`${id}: skipped (${reason})`);
  }

  /**
   * A check that examined nothing reports `·`, not `✓`.
   *
   * On a clean clone `contract.cache-key` used to run **zero** assertions
   * against `fixture-ltx` — every kind bailed out on an absent library — and was
   * counted in `12 passed`. The harness applied its own "never a silent pass"
   * rule at check granularity and not at subject granularity, and the two
   * checks that degraded were the two that degraded quietly.
   *
   * Half A never declares subjects (each check is one indivisible scenario), so
   * both counters stay at zero there and the pass is unaffected.
   */
  outcome(): Outcome {
    if (this.problems.length > 0) return { ok: false, detail: this.problems.join('; ') };
    const detail = this.notes.join(' · ');
    if (this.examined === 0 && this.passedOver > 0) {
      return { ok: true, skipped: true, detail: detail || 'every subject was skipped' };
    }
    return { ok: true, detail };
  }
}

/* ─────────────── half A: the runner's four money rules ─────────────── */

function halfA(): Check[] {
  return [
    {
      id: 'resume.no-double-submit',
      describes: 'a pending job on disk is re-adopted instead of re-submitted',
      async run(): Promise<Outcome> {
        const r = new Report();

        /* asserted direction: the record exists, so nothing is submitted */
        const stub = makeStub('resume');
        const request = footageRequest(nonce('resume', 'inflight'));
        const draft = draftOf([{ id: 's1', generate: [request] }]);
        const id = runId('resume');

        const record: JobRecord = {
          jobId: `${MINE}resume.inflight-from-a-dead-run`,
          claimedBy: ['s1'],
          kind: 'footage',
          adapterId: stub.id,
          adapterVersion: stub.version,
          cacheKey: stub.cacheKey(request),
          submittedAt: new Date().toISOString(),
          status: 'pending',
          attempts: 1,
          estimatedCredits: 1,
        };
        const file: JobsFile = { runId: id, updatedAt: new Date().toISOString(), jobs: [record] };
        mkdirSync(fromRoot('runs', id), { recursive: true });
        writeFileSync(fromRoot('runs', id, 'jobs.json'), `${JSON.stringify(file, null, 2)}\n`, 'utf-8');

        const result = await generateAssets(draft, id, stubSet(stub), FAST);
        const readopted = result.warnings.filter(w => w.includes('re-adopted'));

        r.expect(stub.counts.submit === 0, `re-adopt submitted ${stub.counts.submit} time(s), expected 0`);
        r.expect((result.assets.get('s1') ?? []).length === 1, 's1 did not resolve an asset from the re-adopted job');
        r.expect(readopted.length === 1, `expected 1 re-adoption warning, saw ${result.warnings.length} warning(s)`);
        r.expect(
          readopted[0] !== undefined && readopted[0].includes(record.jobId),
          'the re-adoption warning does not name the job id it adopted',
        );

        /* control: same draft, no record on disk, a cold key */
        const control = makeStub('resume-control');
        const controlDraft = draftOf([
          { id: 's1', generate: [footageRequest(nonce('resume', 'cold'))] },
        ]);
        await generateAssets(controlDraft, runId('resume-control'), stubSet(control), FAST);
        r.expect(control.counts.submit === 1, `control submitted ${control.counts.submit} time(s), expected 1`);

        r.note(`submits: with record ${stub.counts.submit}, without record ${control.counts.submit}`);
        return r.outcome();
      },
    },

    {
      id: 'resume.orphan-is-reported',
      describes: 'an in-flight record the draft no longer claims is named, not skipped in silence',
      async run(): Promise<Outcome> {
        const r = new Report();

        /*
         * The failure this covers, carried as uncovered since 25 Aug.
         *
         * A run dies mid-flight. The draft then changes — an edit rewrites a
         * caption — so the request hashes to a different cacheKey and the old
         * record matches nothing. Step 3b's `if (!work) continue` skipped it
         * without a word: the provider is still holding that job and will still
         * bill for it, the new request is submitted alongside, and the stale
         * record sits at `pending` for ever because nothing ever polls it to a
         * terminal state.
         *
         * §11's rule is that money is never spent without a record. A record
         * nobody is ever shown is the same thing.
         */
        const stub = makeStub('orphan');
        const wanted = footageRequest(nonce('orphan', 'wanted'));
        const draft = draftOf([{ id: 's1', generate: [wanted] }]);
        const id = runId('orphan');

        // A pending record for a request this draft does NOT contain — exactly
        // what an edit between two runs leaves behind.
        const stale = footageRequest(nonce('orphan', 'abandoned-by-an-edit'));
        const record: JobRecord = {
          jobId: `${MINE}orphan.left-in-flight-by-a-dead-run`,
          claimedBy: ['s1'],
          kind: 'footage',
          adapterId: stub.id,
          adapterVersion: stub.version,
          cacheKey: stub.cacheKey(stale),
          submittedAt: new Date().toISOString(),
          status: 'pending',
          attempts: 1,
          estimatedCredits: 1,
        };
        const file: JobsFile = { runId: id, updatedAt: new Date().toISOString(), jobs: [record] };
        mkdirSync(fromRoot('runs', id), { recursive: true });
        writeFileSync(fromRoot('runs', id, 'jobs.json'), `${JSON.stringify(file, null, 2)}
`, 'utf-8');

        const result = await generateAssets(draft, id, stubSet(stub), FAST);
        const orphanWarnings = result.warnings.filter(w => w.includes(record.jobId));

        r.expect(
          orphanWarnings.length === 1,
          `expected the orphaned job to be named once, saw ${orphanWarnings.length} mention(s) among ` +
          `${result.warnings.length} warning(s)`,
        );
        r.expect(
          orphanWarnings[0] !== undefined && /bill/i.test(orphanWarnings[0]),
          'the warning does not say the provider may still bill for it, which is the whole point',
        );
        // The wanted asset still resolves: an orphan must not derail the run.
        r.expect(
          (result.assets.get('s1') ?? []).length === 1,
          's1 did not resolve — an unrelated orphaned record broke the run it should only have been reported in',
        );
        r.expect(stub.counts.submit === 1, `expected 1 submit for the wanted asset, saw ${stub.counts.submit}`);

        /*
         * control: the same record, but for the request the draft *does* want.
         * It must be re-adopted rather than reported as an orphan — otherwise
         * this check would pass by calling everything an orphan.
         */
        const adopt = makeStub('orphan-control');
        const adoptRequest = footageRequest(nonce('orphan', 'adopted'));
        const adoptDraft = draftOf([{ id: 's1', generate: [adoptRequest] }]);
        const adoptId = runId('orphan-control');
        const adoptRecord: JobRecord = {
          ...record,
          jobId: `${MINE}orphan-control.inflight`,
          adapterId: adopt.id,
          adapterVersion: adopt.version,
          cacheKey: adopt.cacheKey(adoptRequest),
        };
        mkdirSync(fromRoot('runs', adoptId), { recursive: true });
        writeFileSync(
          fromRoot('runs', adoptId, 'jobs.json'),
          `${JSON.stringify({ runId: adoptId, updatedAt: new Date().toISOString(), jobs: [adoptRecord] }, null, 2)}
`,
          'utf-8',
        );
        const adopted = await generateAssets(adoptDraft, adoptId, stubSet(adopt), FAST);
        r.expect(
          adopted.warnings.some(w => w.includes('re-adopted')),
          'control: a record the draft DOES claim was not re-adopted',
        );
        r.expect(
          !adopted.warnings.some(w => /may still bill/i.test(w)),
          'control: a record the draft DOES claim was reported as an orphan',
        );

        r.note(
          `unclaimed record → ${orphanWarnings.length} warning naming it, ${stub.counts.submit} submit for the wanted asset · ` +
          `claimed record → re-adopted, ${adopt.counts.submit} submit`,
        );
        return r.outcome();
      },
    },

    {
      id: 'ceiling.refuses-before-submit',
      describes: 'an estimate over creditCeiling throws before anything is submitted',
      async run(): Promise<Outcome> {
        const r = new Report();

        // Same stub, same request, same draft. Only the ceiling moves, which is
        // what makes the control a control rather than a second scenario.
        const request = footageRequest(nonce('ceiling'));
        const draft = draftOf([{ id: 's1', generate: [request] }]);

        const over = makeStub('ceiling-over', { credits: 100 });
        let threw: Error | null = null;
        try {
          await generateAssets(draft, runId('ceiling-over'), stubSet(over), { ...FAST, creditCeiling: 10 });
        } catch (error) {
          threw = error as Error;
        }
        r.expect(threw !== null, 'an estimate of 100 credits against a ceiling of 10 did not throw');
        r.expect(
          threw !== null && /ceiling/i.test(threw.message),
          `the refusal message does not mention the ceiling: ${threw?.message ?? '(no error)'}`,
        );
        r.expect(over.counts.submit === 0, `refused run still submitted ${over.counts.submit} time(s)`);

        /* control: the same 100 credits, under a ceiling that permits them */
        const under = makeStub('ceiling-under', { credits: 100 });
        const result = await generateAssets(draft, runId('ceiling-under'), stubSet(under), {
          ...FAST,
          creditCeiling: 1_000,
        });
        r.expect(under.counts.submit === 1, `control submitted ${under.counts.submit} time(s), expected 1`);
        r.expect((result.assets.get('s1') ?? []).length === 1, 'control did not resolve its asset');

        r.note(`100 credits: ceiling 10 → submits ${over.counts.submit} + throw, ceiling 1000 → submits ${under.counts.submit}`);
        return r.outcome();
      },
    },

    {
      id: 'ceiling.money-binds-separately',
      describes: 'usdCeiling refuses on money even when creditCeiling is nowhere near',
      async run(): Promise<Outcome> {
        const r = new Report();

        /*
         * The bug this check exists for.
         *
         * `creditCeiling` compares a unit that means something different per
         * adapter — a mock credit, an ElevenLabs character, a Runway credit —
         * so a run mixing two paid providers was adding up numbers that do not
         * add up. `usdCeiling` is the guard that means the same thing
         * everywhere, and it has to be able to refuse a run that the credit
         * ceiling would happily wave through.
         *
         * So: a tiny credit figure and a large dollar one, against a credit
         * ceiling that could never bind. If the run proceeds, money is not
         * actually being guarded.
         */
        const request = footageRequest(nonce('usd-ceiling'));
        const draft = draftOf([{ id: 's1', generate: [request] }]);

        const over = makeStub('usd-over', { credits: 1, usd: 100, paidAs: 'runway' });
        let threw: Error | null = null;
        try {
          await generateAssets(draft, runId('usd-over'), stubSet(over), {
            ...FAST,
            creditCeiling: 100_000,
            usdCeiling: 10,
          });
        } catch (error) {
          threw = error as Error;
        }
        r.expect(threw !== null, '$100 against a $10 ceiling did not throw, with credits far under their own ceiling');
        r.expect(
          threw !== null && /\$/.test(threw.message),
          `the refusal does not quote a dollar figure: ${threw?.message ?? '(no error)'}`,
        );
        r.expect(over.counts.submit === 0, `refused run still submitted ${over.counts.submit} time(s)`);

        /* control 1: the same $100, under a dollar ceiling that permits it */
        const under = makeStub('usd-under', { credits: 1, usd: 100, paidAs: 'runway' });
        const ok = await generateAssets(draft, runId('usd-under'), stubSet(under), {
          ...FAST,
          creditCeiling: 100_000,
          usdCeiling: 1_000,
        });
        r.expect(under.counts.submit === 1, `control submitted ${under.counts.submit} time(s), expected 1`);
        r.expect(
          Math.abs(ok.stats.estimatedUsd - 100) < 0.001,
          `control reported estimatedUsd ${ok.stats.estimatedUsd}, expected 100`,
        );

        /*
         * control 2: an adapter that cannot price itself must not be counted as
         * costing nothing *and* must not be silently ignored. A run of unpriced
         * work sails past any dollar ceiling — correctly, since there is no
         * figure to compare — and has to say so, which is what
         * `unpricedGenerations` is for.
         */
        const unpriced = makeStub('usd-unpriced', { credits: 1, paidAs: 'runway' });
        const blind = await generateAssets(draft, runId('usd-unpriced'), stubSet(unpriced), {
          ...FAST,
          creditCeiling: 100_000,
          usdCeiling: 0.01,
        });
        r.expect(unpriced.counts.submit === 1, 'an unpriced generation was refused by a dollar ceiling it cannot be compared to');
        r.expect(blind.stats.estimatedUsd === 0, `unpriced run reported estimatedUsd ${blind.stats.estimatedUsd}, expected 0`);
        r.expect(
          blind.stats.unpricedGenerations === 1,
          `unpriced run reported unpricedGenerations ${blind.stats.unpricedGenerations}, expected 1 — ` +
          'a dollar total nobody is told is partial is worse than none',
        );

        /*
         * control 3: an adapter that spends nothing must not be stopped by a
         * money ceiling, however large a number its `estimateCost` reports.
         *
         * This is a regression guard for a real defect rather than a
         * hypothetical. `mock-footage` reports `usd` — 0.14 a second, so the
         * estimate looked realistic before any provider existed — and once
         * `usdCeiling` landed, `eval-run --adapters mock` refused itself on
         * `partnership-announcement`: "$33.04 exceeds the ceiling of $25.00",
         * on a run that cannot spend a cent. Simulated money is not money.
         */
        const free = makeStub('usd-free', { credits: 1, usd: 100 });
        const freeRun = await generateAssets(draft, runId('usd-free'), stubSet(free), {
          ...FAST,
          creditCeiling: 100_000,
          usdCeiling: 0.01,
        });
        r.expect(
          free.counts.submit === 1,
          'an adapter with no requiresCredential was refused by a money ceiling, but it cannot spend money',
        );
        r.expect(
          freeRun.stats.estimatedUsd === 0,
          `a free adapter contributed $${freeRun.stats.estimatedUsd} to the money total; only paid adapters are money`,
        );
        r.expect(
          freeRun.stats.unpricedGenerations === 0,
          `a free adapter was counted as unpriced (${freeRun.stats.unpricedGenerations}); it is not unpriced, it is free`,
        );

        r.note(
          `$100 paid: ceiling $10 → submits ${over.counts.submit} + throw, ceiling $1000 → submits ${under.counts.submit} · ` +
          `unpriced paid work at $0.01 → submits ${unpriced.counts.submit}, flagged ${blind.stats.unpricedGenerations} · ` +
          `free adapter claiming $100 at ceiling $0.01 → submits ${free.counts.submit}, counted $${freeRun.stats.estimatedUsd}`,
        );
        return r.outcome();
      },
    },

    {
      id: 'cost.reported-is-kept-apart',
      describes: 'a provider-reported cost is recorded, and never mistaken for the estimate',
      async run(): Promise<Outcome> {
        const r = new Report();

        /*
         * Every `estimateCost` in this repo except Seedance's is a PLACEHOLDER,
         * because most providers publish no per-call price. Several *report*
         * one on the job - Runway returns `estimatedCost.credits` on submit and
         * on every poll - and that is the number the placeholders are guessing
         * at. Carrying it back is what lets one authenticated call replace a
         * guess instead of leaving it to be argued about.
         *
         * The two must stay separate. Folding a reported cost into
         * `estimatedCredits` would make the estimate look accurate by
         * overwriting it with the answer after the fact, and the ceiling - which
         * has to refuse *before* a submit - would be checking a number it can
         * never have in time.
         */
        const request = footageRequest(nonce('cost'));
        const draft = draftOf([{ id: 's1', generate: [request] }]);

        const reporting = makeStub('cost-reporting', { credits: 60, reportsCost: 48 });
        const result = await generateAssets(draft, runId('cost-reporting'), stubSet(reporting), FAST);

        r.expect(
          result.stats.reportedCredits === 48,
          `reportedCredits ${result.stats.reportedCredits}, expected the provider's 48`,
        );
        r.expect(
          result.stats.reportedBy === 1,
          `reportedBy ${result.stats.reportedBy}, expected 1 job to have reported`,
        );
        r.expect(
          result.stats.estimatedCredits === 60,
          `estimatedCredits ${result.stats.estimatedCredits} - the reported cost overwrote the estimate, ` +
          'which would make every estimate look right after the fact',
        );

        /*
         * control: a provider that reports nothing must leave the totals at
         * zero rather than being counted as having reported a cost of zero. The
         * difference matters - "3 of 6 jobs reported" is honest, "the run cost
         * 0" is not.
         */
        const silent = makeStub('cost-silent', { credits: 60 });
        const quiet = await generateAssets(draft, runId('cost-silent'), stubSet(silent), FAST);
        r.expect(
          quiet.stats.reportedBy === 0,
          `a silent provider was counted as reporting (reportedBy ${quiet.stats.reportedBy})`,
        );
        r.expect(
          quiet.stats.reportedCredits === 0,
          `a silent provider contributed ${quiet.stats.reportedCredits} to the reported total`,
        );
        r.expect(
          quiet.stats.estimatedCredits === 60,
          'the estimate moved when the provider said nothing',
        );

        r.note(
          `reporting stub: estimated ${result.stats.estimatedCredits}, provider said ` +
          `${result.stats.reportedCredits} (${result.stats.reportedBy} job) · ` +
          `silent stub: ${quiet.stats.reportedBy} reported, estimate ${quiet.stats.estimatedCredits}`,
        );
        return r.outcome();
      },
    },

    {
      id: 'retry.bounded',
      describes: 'a failure is retried, and retries stop at exactly maxAttempts',
      async run(): Promise<Outcome> {
        const r = new Report();

        /* transient: one failure, then success */
        const transient = makeStub('retry-transient', { behaviour: { kind: 'fail-first', count: 1 } });
        const transientResult = await generateAssets(
          draftOf([{ id: 's1', generate: [footageRequest(nonce('retry', 'transient'))] }]),
          runId('retry-transient'),
          stubSet(transient),
          FAST,
        );
        r.expect(transient.counts.submit === 2, `fail-then-succeed submitted ${transient.counts.submit} time(s), expected 2`);
        r.expect(
          (transientResult.assets.get('s1') ?? []).length === 1,
          'fail-then-succeed did not resolve the asset the retry produced',
        );
        r.expect(
          transientResult.jobs[0]?.status === 'done',
          `fail-then-succeed left the record at status "${transientResult.jobs[0]?.status}"`,
        );

        /* permanent: stops at exactly maxAttempts and records the failure */
        const permanent = makeStub('retry-permanent', { behaviour: { kind: 'always-fail' } });
        const permanentResult = await generateAssets(
          draftOf([{ id: 's1', generate: [footageRequest(nonce('retry', 'permanent'))] }]),
          runId('retry-permanent'),
          stubSet(permanent),
          { ...FAST, maxAttempts: 3 },
        );
        r.expect(permanent.counts.submit === 3, `always-fail submitted ${permanent.counts.submit} time(s), expected exactly 3`);
        r.expect(
          permanentResult.jobs[0]?.status === 'failed',
          `always-fail left the record at status "${permanentResult.jobs[0]?.status}", expected "failed"`,
        );
        r.expect(permanentResult.stats.failed === 1, `always-fail reported ${permanentResult.stats.failed} failure(s), expected 1`);

        /* control: a stub that never fails is submitted once */
        const clean = makeStub('retry-clean');
        await generateAssets(
          draftOf([{ id: 's1', generate: [footageRequest(nonce('retry', 'clean'))] }]),
          runId('retry-clean'),
          stubSet(clean),
          FAST,
        );
        r.expect(clean.counts.submit === 1, `never-failing control submitted ${clean.counts.submit} time(s), expected 1`);

        r.note(
          `submits — fail-once ${transient.counts.submit}, always-fail ${permanent.counts.submit} (cap 3), never-fail ${clean.counts.submit}`,
        );
        return r.outcome();
      },
    },

    {
      id: 'retry.permanent-is-not-retried',
      describes: 'a failure the adapter marks unretryable is submitted once, and says why it stopped',
      async run(): Promise<Outcome> {
        const r = new Report();

        /*
         * `PollResult.retryable === false` is an adapter saying the provider's
         * answer will not change inside this run — a rejected key, a spent
         * balance, a malformed request. Retrying spends a call and two backoffs
         * to be told the same thing, and in a bring-your-own-key tool the most
         * common failure of all is a wrong key.
         */
        const permanent = makeStub('retry-unretryable', { behaviour: { kind: 'fail-unretryable' } });
        const stopped = await generateAssets(
          draftOf([{ id: 's1', generate: [footageRequest(nonce('retry', 'unretryable'))] }]),
          runId('retry-unretryable'),
          stubSet(permanent),
          { ...FAST, maxAttempts: 3 },
        );
        r.expect(
          permanent.counts.submit === 1,
          `an unretryable failure submitted ${permanent.counts.submit} time(s), expected exactly 1`,
        );
        r.expect(
          stopped.jobs[0]?.status === 'failed',
          `an unretryable failure left the record at "${stopped.jobs[0]?.status}", expected "failed"`,
        );
        r.expect(stopped.stats.failed === 1, `expected 1 failure, got ${stopped.stats.failed}`);
        r.expect(
          stopped.warnings.some(w => w.includes('was not retried')),
          'nothing in the warnings says the attempt was withheld, so the run looks like it simply failed once',
        );

        /*
         * The control, and the reason this check is not just `retry.bounded`
         * again: the *same* stub without the flag must still be retried three
         * times. Without this, deleting the retry entirely would pass above.
         */
        const retried = makeStub('retry-unretryable-control', { behaviour: { kind: 'always-fail' } });
        await generateAssets(
          draftOf([{ id: 's1', generate: [footageRequest(nonce('retry', 'unretryable-control'))] }]),
          runId('retry-unretryable-control'),
          stubSet(retried),
          { ...FAST, maxAttempts: 3 },
        );
        r.expect(
          retried.counts.submit === 3,
          `the retryable control submitted ${retried.counts.submit} time(s), expected 3 — ` +
          'if this is 1 too, retry is broken rather than selective',
        );

        r.note(
          `submits — unretryable ${permanent.counts.submit}, retryable control ${retried.counts.submit} (cap 3)`,
        );
        return r.outcome();
      },
    },

    {
      id: 'timeout.fails-not-hangs',
      describes: 'a job that never becomes ready fails inside a bounded wall time',
      async run(): Promise<Outcome> {
        const r = new Report();
        // Bounds and ordering only. This machine loses work to memory pressure
        // often enough that an exact-millisecond assertion would flap, and a
        // flaky check trains people to ignore the suite.
        const jobTimeoutMs = 500;
        const ceilingMs = 15_000;

        const stuck = makeStub('timeout-stuck', { behaviour: { kind: 'never-ready' } });
        const startedStuck = Date.now();
        // Raced, not merely measured. If the runner's deadline check is broken
        // `generateAssets` never resolves, and an assertion placed after the
        // await never runs — the check would hang instead of reporting the one
        // bug it is named after. The throw is caught by the per-check handler in
        // `main()` and printed as `✗ timeout.fails-not-hangs threw: …`.
        const stuckResult = await withDeadline(
          generateAssets(
            draftOf([{ id: 's1', generate: [footageRequest(nonce('timeout', 'stuck'))] }]),
            runId('timeout-stuck'),
            stubSet(stuck),
            { ...FAST, jobTimeoutMs, maxAttempts: 1 },
          ),
          ceilingMs,
          `the never-ready job (deadline ${jobTimeoutMs}ms)`,
        );
        const stuckMs = Date.now() - startedStuck;

        r.expect(
          stuckResult.jobs[0]?.status === 'failed',
          `never-ready job ended at status "${stuckResult.jobs[0]?.status}", expected "failed"`,
        );
        r.expect(
          (stuckResult.jobs[0]?.error ?? '').includes('timed out'),
          `the failure was not recorded as a timeout: ${stuckResult.jobs[0]?.error ?? '(no error)'}`,
        );
        r.expect(stuckMs >= jobTimeoutMs, `gave up after ${stuckMs}ms, before its own ${jobTimeoutMs}ms deadline`);
        r.expect(stuck.counts.poll > 0, 'the never-ready job was never polled at all');

        /* control: ready immediately, same budget, finishes well inside it */
        const quick = makeStub('timeout-quick');
        const startedQuick = Date.now();
        const quickResult = await withDeadline(
          generateAssets(
            draftOf([{ id: 's1', generate: [footageRequest(nonce('timeout', 'quick'))] }]),
            runId('timeout-quick'),
            stubSet(quick),
            { ...FAST, jobTimeoutMs, maxAttempts: 1 },
          ),
          ceilingMs,
          'the ready-immediately control',
        );
        const quickMs = Date.now() - startedQuick;
        r.expect(
          quickResult.jobs[0]?.status === 'done',
          `control ended at status "${quickResult.jobs[0]?.status}", expected "done"`,
        );
        r.expect((quickResult.assets.get('s1') ?? []).length === 1, 'control did not resolve its asset');

        r.note(`never-ready failed after ${stuckMs}ms (deadline ${jobTimeoutMs}ms); ready-immediately done in ${quickMs}ms`);
        return r.outcome();
      },
    },

    {
      id: 'backoff.interval-grows',
      describes: 'the poll interval doubles up to its cap, and stops there',
      async run(): Promise<Outcome> {
        const r = new Report();

        // Gate 2's point: the reason backoff had no coverage was the harness's
        // own 20ms/60ms `FAST` overrides, where the doubling is inside
        // scheduler noise. At 100ms floor / 800ms cap it is not.
        //
        // The runner sleeps, doubles, then polls, so the observable gaps between
        // consecutive polls run 200, 400, 800, 800 — a 4x spread over ~3.1s.
        const pollIntervalMs = 100;
        const maxPollIntervalMs = 800;

        const growing = makeStub('backoff-growing', { behaviour: { kind: 'never-ready' } });
        await withDeadline(
          generateAssets(
            draftOf([{ id: 's1', generate: [footageRequest(nonce('backoff', 'growing'))] }]),
            runId('backoff-growing'),
            stubSet(growing),
            { ...FAST, pollIntervalMs, maxPollIntervalMs, jobTimeoutMs: 2_400, maxAttempts: 1 },
          ),
          20_000,
          'the backoff probe',
        );
        const growingGaps = gapsBetween(growing.polledAt);

        r.expect(growingGaps.length >= 3, `only ${growingGaps.length} gap(s) observed; need at least 3 to see a trend`);
        if (growingGaps.length >= 3) {
          const lo = Math.min(...growingGaps);
          const hi = Math.max(...growingGaps);
          // Bounds and ordering, never exact milliseconds: this machine loses
          // work to memory pressure and an exact assertion would flap. 200 to
          // 1200 is a 6x spread, so a 3x threshold has plenty of daylight.
          r.expect(hi >= lo * 3, `gaps ran ${lo}-${hi}ms; a doubling interval should span at least 3x`);
          r.expect(
            hi <= maxPollIntervalMs * 1.5 + 200,
            `longest gap was ${hi}ms, past the ${maxPollIntervalMs}ms cap plus slack — the interval is not being capped`,
          );
          r.note(`growing ${growingGaps.join('/')}ms (floor ${pollIntervalMs}, cap ${maxPollIntervalMs})`);
        }

        /* control: floor equal to cap, so the same code path cannot grow */
        const flat = makeStub('backoff-flat', { behaviour: { kind: 'never-ready' } });
        await withDeadline(
          generateAssets(
            draftOf([{ id: 's1', generate: [footageRequest(nonce('backoff', 'flat'))] }]),
            runId('backoff-flat'),
            stubSet(flat),
            { ...FAST, pollIntervalMs: 250, maxPollIntervalMs: 250, jobTimeoutMs: 1_300, maxAttempts: 1 },
          ),
          20_000,
          'the flat-interval control',
        );
        const flatGaps = gapsBetween(flat.polledAt);
        r.expect(flatGaps.length >= 3, `control produced only ${flatGaps.length} gap(s)`);
        if (flatGaps.length >= 3) {
          const lo = Math.min(...flatGaps);
          const hi = Math.max(...flatGaps);
          r.expect(hi < lo * 2.5, `control gaps ran ${lo}-${hi}ms; with floor === cap they should stay flat`);
          r.note(`flat ${flatGaps.join('/')}ms (floor === cap 250)`);
        }

        return r.outcome();
      },
    },

    {
      id: 'ceiling.bounds-retries',
      describes: 'a retry that would cross creditCeiling is not made',
      async run(): Promise<Outcome> {
        const r = new Report();

        /*
         * This check used to document the opposite.
         *
         * `runAdapters` tested `stats.estimatedCredits` once, before step 4, and
         * the retry path at step 5 called `adapter.submit` again without
         * consulting the ceiling — so a job estimated at exactly the ceiling was
         * submitted `maxAttempts` times and the work actually authorised was
         * `maxAttempts x creditCeiling`. At the defaults that is 12000 credits
         * behind a guard whose number says 4000, reported as `spentCredits: 0`.
         *
         * It was left standing while every adapter reported mock or zero
         * credits, and fixed on 26 Aug when the tool turned into something people
         * install with their own provider keys — at which point the exposure
         * stopped being theoretical and started being a stranger's money.
         *
         * `stats.authorisedCredits` now counts every submit, retries included,
         * and a retry that would cross the ceiling is not made. The refusal is
         * per-attempt rather than up front on purpose: capping
         * `estimate x maxAttempts` before the run would refuse legitimate work,
         * since a 2196-credit piece against the 4000 ceiling would never start.
         */
        const creditCeiling = 100;
        const maxAttempts = 3;

        const stub = makeStub('ceiling-retries', { behaviour: { kind: 'always-fail' }, credits: creditCeiling });
        const result = await generateAssets(
          draftOf([{ id: 's1', generate: [footageRequest(nonce('ceiling-retries'))] }]),
          runId('ceiling-retries'),
          stubSet(stub),
          { ...FAST, creditCeiling, maxAttempts },
        );

        r.expect(
          result.stats.estimatedCredits === creditCeiling,
          `pre-flight estimate was ${result.stats.estimatedCredits}, expected exactly the ceiling of ${creditCeiling}`,
        );
        r.expect(
          stub.counts.submit === 1,
          `an at-ceiling job was submitted ${stub.counts.submit} time(s); a second would cross the ceiling, so 1 is correct`,
        );
        r.expect(
          result.stats.authorisedCredits <= creditCeiling,
          `authorised ${result.stats.authorisedCredits} credits against a ceiling of ${creditCeiling}`,
        );

        /*
         * Control, and the one that matters: with headroom the cap must still be
         * `maxAttempts`. Without this, a fix that simply stopped retrying
         * altogether would pass the assertion above and look identical.
         */
        const roomy = makeStub('ceiling-retries-roomy', { behaviour: { kind: 'always-fail' }, credits: creditCeiling });
        const roomyResult = await generateAssets(
          draftOf([{ id: 's1', generate: [footageRequest(nonce('ceiling-retries', 'roomy'))] }]),
          runId('ceiling-retries-roomy'),
          stubSet(roomy),
          { ...FAST, creditCeiling: creditCeiling * maxAttempts, maxAttempts },
        );
        r.expect(
          roomy.counts.submit === maxAttempts,
          `with a ceiling of ${creditCeiling * maxAttempts} the retry cap should bind at ${maxAttempts}, got ${roomy.counts.submit}`,
        );

        r.note(
          `at ceiling ${creditCeiling}: ${stub.counts.submit} submit(s), ` +
          `${result.stats.authorisedCredits} authorised, ${result.stats.spentCredits} spent · ` +
          `with ceiling ${creditCeiling * maxAttempts}: ${roomy.counts.submit} submit(s), ` +
          `${roomyResult.stats.authorisedCredits} authorised`,
        );
        return r.outcome();
      },
    },

    {
      id: 'dedupe.identical-requests',
      describes: 'two scenes asking for the same asset are one submission',
      async run(): Promise<Outcome> {
        const r = new Report();

        const shared = footageRequest(nonce('dedupe', 'shared'));
        const same = makeStub('dedupe-same');
        const sameResult = await generateAssets(
          draftOf([
            { id: 's1', generate: [shared] },
            // A structurally equal copy, not the same object: the collapse has
            // to come from the cache key, not from reference identity.
            { id: 's2', generate: [{ ...shared, options: { ...shared.options } }] },
          ]),
          runId('dedupe-same'),
          stubSet(same),
          FAST,
        );
        r.expect(same.counts.submit === 1, `two identical requests submitted ${same.counts.submit} time(s), expected 1`);
        r.expect((sameResult.assets.get('s1') ?? []).length === 1, 's1 was not served by the shared job');
        r.expect((sameResult.assets.get('s2') ?? []).length === 1, 's2 was not served by the shared job');

        /* control: two requests that differ are two submissions */
        const differ = makeStub('dedupe-differ');
        const differResult = await generateAssets(
          draftOf([
            { id: 's1', generate: [footageRequest(nonce('dedupe', 'a'))] },
            { id: 's2', generate: [footageRequest(nonce('dedupe', 'b'))] },
          ]),
          runId('dedupe-differ'),
          stubSet(differ),
          FAST,
        );
        r.expect(differ.counts.submit === 2, `two differing requests submitted ${differ.counts.submit} time(s), expected 2`);
        r.expect(
          (differResult.assets.get('s1') ?? []).length === 1 && (differResult.assets.get('s2') ?? []).length === 1,
          'the two differing requests did not both resolve',
        );

        r.note(`submits — identical pair ${same.counts.submit}, differing pair ${differ.counts.submit}`);
        return r.outcome();
      },
    },

    {
      id: 'duration.measured-wins',
      describes: 'the probed duration overrides what the request asked for',
      async run(): Promise<Outcome> {
        const r = new Report();
        const requestedSec = 5;

        const stub = makeStub('duration');
        const result = await generateAssets(
          draftOf([{ id: 's1', generate: [footageRequest(nonce('duration'), requestedSec)] }]),
          runId('duration'),
          stubSet(stub),
          FAST,
        );

        const asset = (result.assets.get('s1') ?? [])[0];
        r.expect(asset !== undefined, 's1 resolved no asset at all');
        if (!asset) return r.outcome();

        // The control here is the file itself: the reported number has to track
        // what ffprobe says about the media, not the number in the request. An
        // assertion that it merely "differs from 5" would also pass on garbage.
        r.expect(
          Math.abs(asset.durationSec - stubMediaProbedSec) < 0.05,
          `reported ${asset.durationSec.toFixed(3)}s but the fetched file probes at ${stubMediaProbedSec.toFixed(3)}s`,
        );
        r.expect(
          Math.abs(asset.durationSec - requestedSec) > 1,
          `reported ${asset.durationSec.toFixed(3)}s, indistinguishable from the requested ${requestedSec}s`,
        );

        r.note(
          `requested ${requestedSec.toFixed(3)}s · file probes ${stubMediaProbedSec.toFixed(3)}s · reported ${asset.durationSec.toFixed(3)}s`,
        );
        return r.outcome();
      },
    },

    {
      id: 'cache.hit-skips-submit',
      describes: 'a second run over the same draft submits nothing',
      async run(): Promise<Outcome> {
        const r = new Report();

        const request = footageRequest(nonce('cache'));
        const draft = draftOf([{ id: 's1', generate: [request] }]);
        const stub = makeStub('cache');

        const cold = await generateAssets(draft, runId('cache-cold'), stubSet(stub), FAST);
        const coldSubmits = stub.counts.submit;
        r.expect(coldSubmits === 1, `the cold run submitted ${coldSubmits} time(s), expected 1`);
        r.expect(cold.stats.cacheHits === 0, `the cold run reported ${cold.stats.cacheHits} cache hit(s), expected 0`);

        // A *different* run id on purpose. Sharing one would let step 3 of the
        // runner serve the asset from `jobs.json`, which is the resume rule and
        // not the cache rule this check is named after.
        stub.reset();
        const warm = await generateAssets(draft, runId('cache-warm'), stubSet(stub), FAST);
        r.expect(stub.counts.submit === 0, `the warm run submitted ${stub.counts.submit} time(s), expected 0`);
        r.expect(warm.stats.cacheHits === 1, `the warm run reported ${warm.stats.cacheHits} cache hit(s), expected 1`);
        r.expect((warm.assets.get('s1') ?? []).length === 1, 'the warm run did not serve s1 from the cache');

        r.note(`submits — cold ${coldSubmits}, warm ${stub.counts.submit}; cache hits — cold ${cold.stats.cacheHits}, warm ${warm.stats.cacheHits}`);
        return r.outcome();
      },
    },

    {
      id: 'error.provider-http-paths',
      describes: 'every real provider turns a rejected key, a rate limit and an outage into a failed job, never a thrown run',
      async run(): Promise<Outcome> {
        const r = new Report();

        /*
         * The seven adapters, driven against a stubbed `globalThis.fetch`.
         *
         * `RELEASE-READINESS.md` listed these paths as "written and reasoned
         * about, never exercised", and they are the ones that decide what a
         * person sees on the worst day of using this tool: a key typo, an
         * exhausted quota, a provider outage. None of it needs a key or a
         * network, because the mapping is a pure function of the response.
         *
         * **Nothing reaches a provider.** `globalThis.fetch` is replaced before
         * a single credential is put in the environment and restored in a
         * `finally`; the replacement never delegates to the real one. `host` is
         * asserted rather than documented, so a request aimed anywhere
         * unexpected fails the check instead of leaving quietly. That is
         * CLAUDE.md's rule that this harness never reaches a paid provider,
         * enforced rather than trusted.
         */
        interface ProviderCase {
          adapter: Adapter;
          label: string;
          /** Every request this adapter makes must start with this. */
          host: string;
          env: Record<string, string>;
          /** A submit response that yields a pollable job id, per provider. */
          accepted: unknown;
          /**
           * False for a synchronous provider, whose `poll` makes no request and
           * therefore has no 429-on-poll rule to check. ElevenLabs returns the
           * audio from the POST — see `SESSION-LOG-2026-08-27.md` §10.
           */
          pollsOverHttp: boolean;
        }

        /*
         * One body that satisfies all six asynchronous providers: Runway, Luma
         * and Seedance read `id`, Veo reads `name`, Kling reads `data.id`
         * behind a `code` of 0, and HeyGen reads `data.video_id`.
         */
        const ACCEPTED = {
          id: 'conformance-job',
          name: 'operations/conformance-job',
          code: 0,
          message: '',
          error: null,
          data: { id: 'conformance-job', video_id: 'conformance-video', status: 'processing' },
        };

        const cases: ProviderCase[] = [
          { adapter: runwayFootageAdapter as Adapter, label: 'runway', host: 'https://api.dev.runwayml.com/', env: { RUNWAY_API_KEY: 'conformance' }, accepted: ACCEPTED, pollsOverHttp: true },
          { adapter: lumaFootageAdapter as Adapter, label: 'luma', host: 'https://api.lumalabs.ai/', env: { LUMA_API_KEY: 'conformance' }, accepted: ACCEPTED, pollsOverHttp: true },
          { adapter: klingFootageAdapter as Adapter, label: 'kling', host: 'https://api-singapore.klingai.com/', env: { KLING_API_KEY: 'conformance' }, accepted: ACCEPTED, pollsOverHttp: true },
          { adapter: seedanceFootageAdapter as Adapter, label: 'seedance', host: 'https://ark.ap-southeast.bytepluses.com/', env: { SEEDANCE_API_KEY: 'conformance' }, accepted: ACCEPTED, pollsOverHttp: true },
          { adapter: veoFootageAdapter as Adapter, label: 'veo', host: 'https://generativelanguage.googleapis.com/', env: { GEMINI_API_KEY: 'conformance' }, accepted: ACCEPTED, pollsOverHttp: true },
          { adapter: heygenAvatarAdapter as Adapter, label: 'heygen', host: 'https://api.heygen.com/', env: { HEYGEN_API_KEY: 'conformance', HEYGEN_AVATAR_ID: 'conformance-avatar', HEYGEN_VOICE_ID: 'conformance-voice' }, accepted: ACCEPTED, pollsOverHttp: true },
          { adapter: elevenLabsVoiceAdapter as Adapter, label: 'elevenlabs', host: 'https://api.elevenlabs.io/', env: { ELEVENLABS_API_KEY: 'conformance', ELEVENLABS_VOICE_ID: 'conformance-voice' }, accepted: ACCEPTED, pollsOverHttp: false },
        ];

        const realFetch = globalThis.fetch;
        const savedEnv = new Map<string, string | undefined>();
        let seen: string[] = [];

        const json = (status: number, body: unknown): Response =>
          new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

        const respondWith = (reply: (url: string) => Response): void => {
          globalThis.fetch = (async (input: unknown): Promise<Response> => {
            const url = String(input);
            seen.push(url);
            return reply(url);
          }) as unknown as typeof globalThis.fetch;
        };
        const respondByThrowing = (message: string): void => {
          globalThis.fetch = (async (input: unknown): Promise<Response> => {
            seen.push(String(input));
            throw new Error(message);
          }) as unknown as typeof globalThis.fetch;
        };

        /** submit + poll, reporting a throw as an outcome rather than letting it escape. */
        const settle = async (c: ProviderCase, tag: string): Promise<{ threw: string | null; result: PollResult | null }> => {
          try {
            const submitted = await c.adapter.submit(requestOfKind(c.adapter.kind, tag) as never);
            return { threw: null, result: await c.adapter.poll(submitted.jobId) };
          } catch (error) {
            return { threw: (error as Error).message, result: null };
          }
        };

        // Installed before any credential exists in the environment, so there is
        // no window in which a real request could be made with one.
        respondByThrowing('adapter-check: no request may escape error.provider-http-paths');

        let throttledPolls = 0;
        try {
          for (const c of cases) {
            r.subject();
            for (const [key, value] of Object.entries(c.env)) {
              if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
              process.env[key] = value;
            }

            seen = [];
            respondWith(() => json(401, { error: 'simulated', message: 'simulated' }));
            const rejectedKey = await settle(c, `${c.label}-401`);

            respondWith(() => json(429, { error: 'simulated', message: 'simulated' }));
            const rateLimited = await settle(c, `${c.label}-429`);

            respondByThrowing('ECONNREFUSED (simulated outage)');
            const unreachable = await settle(c, `${c.label}-outage`);

            const scenarios = [
              ['a rejected key', rejectedKey],
              ['a rate limit', rateLimited],
              ['an outage', unreachable],
            ] as const;

            for (const [what, outcome] of scenarios) {
              r.expect(
                outcome.threw === null,
                `${c.label}: ${what} threw out of submit/poll (${outcome.threw}) — that aborts the whole run, ` +
                'instead of leaving the runner its bounded retry and its ceilings',
              );
              r.expect(
                outcome.result?.status === 'failed',
                `${c.label}: ${what} settled as "${outcome.result?.status ?? 'nothing'}", expected "failed"`,
              );
              r.expect(
                (outcome.result?.error ?? '').trim().length > 0,
                `${c.label}: ${what} failed with no reason attached, so the UI has nothing to show`,
              );
            }

            /*
             * The control. Every assertion above would pass if the mapping
             * returned one constant string, which is exactly the failure mode
             * worth catching: "something went wrong" for a key typo is what
             * makes a bring-your-own-key tool unusable.
             */
            r.expect(
              rejectedKey.result?.error !== rateLimited.result?.error,
              `${c.label}: a rejected key and a rate limit produce the same message, so the mapping discriminates nothing`,
            );
            r.expect(
              (rejectedKey.result?.error ?? '').includes('401'),
              `${c.label}: the rejected-key message does not name the status — "${rejectedKey.result?.error}"`,
            );
            r.expect(
              (rateLimited.result?.error ?? '').includes('429'),
              `${c.label}: the rate-limit message does not name the status — "${rateLimited.result?.error}"`,
            );

            /*
             * And the verdict each one carries. A rejected key is the same
             * answer three times, so the adapter has to say so; a 429 and an
             * outage both clear on their own, so neither may.
             */
            r.expect(
              rejectedKey.result?.retryable === false,
              `${c.label}: a rejected key was not marked unretryable, so the runner will submit it ` +
              'maxAttempts times to be told the same thing',
            );
            r.expect(
              rateLimited.result?.retryable !== false,
              `${c.label}: a rate limit was marked unretryable — backing off is exactly what should happen there`,
            );
            r.expect(
              unreachable.result?.retryable !== false,
              `${c.label}: an outage was marked unretryable, so a provider blip loses the asset`,
            );

            const strayed = seen.find(url => !url.startsWith(c.host));
            r.expect(
              strayed === undefined,
              `${c.label}: contacted ${strayed}, which is not ${c.host}`,
            );
            r.expect(seen.length > 0, `${c.label}: made no request at all, so nothing above was actually exercised`);

            /*
             * A 429 on a *poll* is the provider saying "ask again", not the
             * generation failing. Treating it as failed spends the retry budget
             * and pays for the same clip twice.
             */
            if (!c.pollsOverHttp) {
              r.note(`${c.label}: synchronous, no 429-on-poll rule`);
              continue;
            }
            seen = [];
            let firstCall = true;
            respondWith(() => {
              if (firstCall) {
                firstCall = false;
                return json(200, c.accepted);
              }
              return json(429, { error: 'simulated', message: 'simulated' });
            });
            const submitted = await c.adapter.submit(requestOfKind(c.adapter.kind, `${c.label}-poll429`) as never);
            const polled = await c.adapter.poll(submitted.jobId);
            r.expect(
              polled.status === 'pending',
              `${c.label}: a 429 on poll settled as "${polled.status}", expected "pending" — ` +
              'a throttled poll is not a failed generation',
            );
            if (polled.status === 'pending') throttledPolls += 1;
          }
        } finally {
          globalThis.fetch = realFetch;
          for (const [key, value] of savedEnv) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
        }

        r.note(
          `${cases.length} providers · 401/429/outage → failed with a distinct, status-naming reason · ` +
          `429 on poll → pending on ${throttledPolls} of ${cases.filter(c => c.pollsOverHttp).length} async providers · ` +
          'no request left the process',
        );
        return r.outcome();
      },
    },
  ];
}

/* ─────────────── half B: the contract, per registered set ─────────────── */

const EXTENSION_BY_KIND: Record<string, string> = { footage: '.mp4', avatar: '.mp4', voice: '.wav' };

/** A request of the given kind, tagged so two calls can be made to differ. */
function requestOfKind(kind: AssetKind, tag: string): GenerationRequest {
  if (kind === 'footage') return footageRequest(tag, 2);
  if (kind === 'avatar') {
    return {
      kind: 'avatar',
      script: `Conformance ${tag}.`,
      options: { voiceId: 'default', language: 'en', tone: 'professional' },
      assetId: null,
      jobId: null,
    };
  }
  return {
    kind: 'voice',
    text: `Conformance ${tag}.`,
    options: { voiceId: 'default', language: 'en', speed: 1.0 },
    assetId: null,
    jobId: null,
  };
}

const KINDS: AssetKind[] = ['footage', 'avatar', 'voice'];

/** `${providerId}-${kind}` is how `src/adapters/fixture.ts` names its adapters. */
/**
 * The fixture provider behind an adapter, or null if it is not fixture-backed.
 *
 * The `fixture-` prefix is load-bearing and was added on 27 Aug 2026. This used
 * to read "not a mock, and the id ends in `-<kind>`", which was true of every
 * adapter that existed at the time — the mocks and three fixture libraries.
 * `elevenlabs-voice` is neither, and matched anyway: the harness went looking
 * for `assets/fixtures/elevenlabs/library.json` and failed the set because a
 * real provider had no fixture manifest on disk.
 *
 * `src/adapters/fixture.ts:287` builds its ids as `${providerId}-${kind}`, and
 * every fixture provider id is the name of a directory under
 * `assets/fixtures/`, all of which begin `fixture-`. Same shape as
 * `isMockAdapterId` in the registry, and for the same reason.
 */
function fixtureProviderOf(adapter: Adapter, kind: string): string | null {
  const suffix = `-${kind}`;
  if (adapter.id.startsWith('mock-') || !adapter.id.endsWith(suffix)) return null;
  const provider = adapter.id.slice(0, -suffix.length);
  return provider.startsWith('fixture-') ? provider : null;
}

/** Reads `library.json` without `loadLibrary`'s on-disk check — the media is gitignored. */
function readManifest(providerId: string): FixtureLibrary | null {
  const file = path.join(libraryDir(providerId), 'library.json');
  if (!existsSync(file)) return null;
  return parseOrThrow(FixtureLibrary, JSON.parse(readFileSync(file, 'utf-8')), file);
}

/** Files a manifest names that are not on disk. The 626 MB does not travel. */
function missingMedia(providerId: string, library: FixtureLibrary, kind: AssetKind): number {
  return entriesOfKind(library, kind).filter(e => !existsSync(path.join(libraryDir(providerId), e.file))).length;
}

/**
 * `src/adapters/mock-media.ts` renders into a shared scratch directory
 * (`assets/cache/.work`) and copies from there, so a live cycle over the mocks
 * leaves three files behind that are nothing to do with the cache proper.
 *
 * Removal here needs **both** conditions to hold: the file appeared while this
 * check was running, *and* its name carries a hash prefix derived from a cache
 * key that contains this process's nonce. Either alone would be a wildcard
 * delete against a directory a concurrent real run also writes to.
 */
function workDirListing(): Set<string> {
  const dir = fromRoot('assets', 'cache', '.work');
  if (!existsSync(dir)) return new Set();
  return new Set(readdirSync(dir));
}

function sweepWorkDir(before: Set<string>, keyPrefixes: string[]): number {
  const dir = fromRoot('assets', 'cache', '.work');
  if (!existsSync(dir) || keyPrefixes.length === 0) return 0;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    if (before.has(name)) continue;
    if (!keyPrefixes.some(prefix => name.includes(prefix))) continue;
    try {
      rmSync(path.join(dir, name));
      removed += 1;
    } catch {
      // A file another process is holding open is left where it is.
    }
  }
  return removed;
}

/** Every distinct fixture provider this set draws on, by kind. */
function fixtureProviders(set: AdapterSet): Map<string, AssetKind[]> {
  const out = new Map<string, AssetKind[]>();
  for (const kind of KINDS) {
    const adapter = set[kind];
    if (!adapter) continue;
    const provider = fixtureProviderOf(adapter, kind);
    if (!provider) continue;
    out.set(provider, [...(out.get(provider) ?? []), kind]);
  }
  return out;
}

/**
 * Reading `version` off a fixture adapter loads its library, which throws when
 * the media is absent. That is an environment fact, not a broken adapter, so
 * every half-B check that needs it goes through here.
 */
/** First line of an error, with the long absolute repo root stripped out. */
function briefly(message: string): string {
  const first = message.split('\n')[0] ?? message;
  return first.split(fromRoot() + path.sep).join('');
}

function versionOrNull(adapter: Adapter): { version: string } | { error: string } {
  try {
    return { version: adapter.version };
  } catch (error) {
    return { error: briefly((error as Error).message) };
  }
}

function halfB(setName: string): Check[] {
  const set = resolveAdapterSet(setName);

  return [
    {
      id: 'contract.identity',
      describes: 'id, kind and version agree with the registry key',
      async run(): Promise<Outcome> {
        const r = new Report();
        for (const kind of KINDS) {
          const adapter = set[kind];
          r.expect(adapter !== undefined, `${setName} registers no adapter for kind "${kind}"`);
          if (!adapter) continue;
          r.expect(adapter.kind === kind, `${kind}: adapter reports kind "${adapter.kind}"`);
          r.expect(typeof adapter.id === 'string' && adapter.id.length > 0, `${kind}: adapter id is empty`);

          const version = versionOrNull(adapter);
          if ('error' in version) {
            // Not a pass on this kind: the assertion that matters here is the
            // non-empty version, and it cannot be made without the library.
            r.skipSubject(kind, `version unavailable — ${version.error}`);
            continue;
          }
          r.subject();
          r.expect(
            typeof version.version === 'string' && version.version.length > 0,
            `${kind}: version is empty, so a provider bump could not invalidate the cache`,
          );
          r.note(`${kind}=${adapter.id}@${version.version}`);
        }
        return r.outcome();
      },
    },

    {
      id: 'contract.cache-key',
      describes: 'cache keys are stable, request-sensitive and version-sensitive',
      async run(): Promise<Outcome> {
        const r = new Report();
        for (const kind of KINDS) {
          const adapter = set[kind];
          if (!adapter) continue;
          const version = versionOrNull(adapter);
          if ('error' in version) {
            r.skipSubject(kind, version.error);
            continue;
          }
          r.subject();

          const request = requestOfKind(kind, nonce('cache-key', kind));
          const other = requestOfKind(kind, nonce('cache-key', `${kind}-other`));

          const first = adapter.cacheKey(request);
          const second = adapter.cacheKey(request);
          r.expect(first === second, `${kind}: two calls over one request gave different keys`);
          r.expect(first !== adapter.cacheKey(other), `${kind}: a different request produced the same key`);

          // Key order must not matter — `canonicalJson` sorts, and without it
          // the cache silently misses on requests that are the same request.
          const reordered = JSON.parse(JSON.stringify({ ...request })) as GenerationRequest;
          r.expect(adapter.cacheKey(reordered) === first, `${kind}: a round-tripped copy of the request keyed differently`);

          // Version sensitivity, stated without touching the adapter: its own
          // key must equal makeCacheKey over its declared version, and moving
          // that version must move the key.
          const reconstructed = makeCacheKey(adapter.id, version.version, request);
          r.expect(
            reconstructed === first,
            `${kind}: cacheKey is not makeCacheKey(id, version, request), so a version bump may not invalidate it`,
          );
          r.expect(
            makeCacheKey(adapter.id, `${version.version}-bumped`, request) !== first,
            `${kind}: bumping the version left the cache key unchanged`,
          );
          r.note(`${kind} ${first.slice(0, 12)}…`);
        }
        return r.outcome();
      },
    },

    {
      id: 'contract.estimate-cost',
      describes: 'estimateCost is deterministic, finite and never negative',
      async run(): Promise<Outcome> {
        const r = new Report();
        for (const kind of KINDS) {
          const adapter = set[kind];
          if (!adapter) continue;
          const request = requestOfKind(kind, nonce('estimate', kind));

          let first: CostEstimate;
          try {
            first = adapter.estimateCost(request);
          } catch (error) {
            r.skipSubject(kind, briefly((error as Error).message));
            continue;
          }
          r.subject();
          const second = adapter.estimateCost(request);
          r.expect(first.credits === second.credits, `${kind}: two estimates of one request disagreed`);
          r.expect(Number.isFinite(first.credits), `${kind}: estimate is not a finite number`);
          r.expect(first.credits >= 0, `${kind}: estimate is negative (${first.credits})`);

          if (kind === 'footage') {
            // Opposite direction: asking for more must never cost less.
            const longer = adapter.estimateCost(footageRequest(nonce('estimate', 'long'), 10));
            const shorter = adapter.estimateCost(footageRequest(nonce('estimate', 'short'), 2));
            r.expect(
              longer.credits >= shorter.credits,
              `footage: 10s estimates ${longer.credits} but 2s estimates ${shorter.credits}`,
            );
            r.note(`footage 2s=${shorter.credits} 10s=${longer.credits}`);
            continue;
          }
          r.note(`${kind}=${first.credits}`);
        }
        return r.outcome();
      },
    },

    {
      id: 'contract.mock-sourced-kinds',
      describes: 'mockSourcedKinds names exactly the kinds behind a mock adapter',
      async run(): Promise<Outcome> {
        const r = new Report();
        const reported = mockSourcedKinds(setName);

        for (const kind of KINDS) {
          const adapter = set[kind];
          if (!adapter) {
            r.skipSubject(kind, `${setName} registers no adapter for this kind`);
            continue;
          }
          r.subject();
          const isMock = adapter.id.startsWith('mock-');
          r.expect(
            reported.includes(kind) === isMock,
            `${kind}: adapter "${adapter.id}" is ${isMock ? '' : 'not '}a mock, but mockSourcedKinds ${reported.includes(kind) ? 'lists' : 'omits'} it`,
          );
        }

        // The registry documents what each shipped set is made of. Checking the
        // ids alone would only prove the function reads the same field twice.
        const documented: Record<string, string[]> = {
          mock: ['avatar', 'footage', 'voice'],
          'fixture-selftest': ['avatar', 'voice'],
          // Both libraries declare zero `voice` entries — their speech was baked
          // into the avatar clips — so both are mixed sets and draw voice from
          // the mocks, as `fixture-selftest` does. Changed 25 Aug 2026; before
          // that they registered a voice adapter that threw on every request.
          'fixture-kenburns': ['voice'],
          'fixture-ltx': ['voice'],
          // The inverse of every set above: the *real* adapter is the voice one,
          // so picture is what stays mocked. Added 27 Aug 2026 with the first
          // provider that can spend money.
          elevenlabs: ['avatar', 'footage'],
          runway: ['avatar', 'voice'],
          luma: ['avatar', 'voice'],
          kling: ['avatar', 'voice'],
          heygen: ['footage', 'voice'],
          seedance: ['avatar', 'voice'],
          veo: ['avatar', 'voice'],
        };
        // `hasOwnProperty`, not `documented[setName]`: a bare object lookup
        // answers for every `Object.prototype` key, so `--adapters constructor`
        // used to reach `expected.join is not a function`.
        const expected = Object.prototype.hasOwnProperty.call(documented, setName) ? documented[setName] : undefined;
        if (expected) {
          r.expect(
            reported.join(',') === expected.join(','),
            `${setName}: expected [${expected.join(', ')}] from the registry's own description, got [${reported.join(', ')}]`,
          );
        } else {
          r.note(`${setName} is not in this harness's documented table; checked against adapter ids only`);
        }

        r.note(`mock-sourced: [${reported.join(', ') || 'none'}]`);
        return r.outcome();
      },
    },

    {
      id: 'contract.live-cycle',
      describes: 'submit → poll → fetch returns a usable local ResolvedAsset',
      async run(): Promise<Outcome> {
        const r = new Report();
        resetMockState();
        resetFixtureState();

        const id = runId(`live-${setName}`);
        const dir = fromRoot('runs', id);
        mkdirSync(dir, { recursive: true });

        const workBefore = workDirListing();
        const keyPrefixes: string[] = [];

        // Speech on a fixture set is matched by exact contentKey and throws on
        // a miss, deliberately (src/adapters/fixture.ts) — a synthetic request
        // cannot match a baked one, so only footage is driven live there.
        const providers = fixtureProviders(set);
        const live: AssetKind[] = providers.size === 0 ? KINDS : ['footage'];
        if (providers.size > 0) {
          r.note('fixture set: footage only (speech is exact-match, see contract.speech-manifest)');
        }

        for (const kind of live) {
          const adapter = set[kind];
          if (!adapter) {
            r.skipSubject(kind, `${setName} registers no adapter for this kind`);
            continue;
          }

          /*
           * A paid adapter with no key configured is skipped, not failed. The
           * alternative is a conformance suite that goes red on every machine
           * without credentials — which is CI, and the default here — and a red
           * that means "no key" is a red nobody reads.
           *
           * This deliberately does *not* reach for the network to find out. If
           * the key is absent the adapter would refuse at submit before
           * spending anything, and asking it to prove that is a different check
           * from this one.
           */
          if (adapter.requiresCredential && !isConfigured(adapter.requiresCredential)) {
            r.skipSubject(
              kind,
              `"${adapter.id}" needs a ${adapter.requiresCredential} key and none is configured, ` +
              `so a live cycle would spend nothing and prove nothing`,
            );
            continue;
          }

          const provider = fixtureProviderOf(adapter, kind);
          if (provider) {
            const library = readManifest(provider);
            if (!library) {
              r.skipSubject(kind, `${provider}/library.json is not present, so nothing can be generated`);
              continue;
            }
            if (entriesOfKind(library, kind).length === 0) {
              r.skipSubject(kind, `${provider}@${library.version} declares no ${kind} entries`);
              continue;
            }
            const absent = missingMedia(provider, library, kind);
            if (absent > 0) {
              r.skipSubject(
                kind,
                `${absent} of ${entriesOfKind(library, kind).length} ${kind} file(s) named by ${provider}/library.json ` +
                `are not on disk — the fixture media is gitignored and does not travel with a clone`,
              );
              continue;
            }
          }

          r.subject();
          const request = requestOfKind(kind, nonce('live', kind));
          const destPath = path.join(dir, `${kind}${EXTENSION_BY_KIND[kind] ?? '.bin'}`);
          // Nonce-derived, so it can only ever match media this run produced.
          keyPrefixes.push(adapter.cacheKey(request).slice(0, 8));

          // A simulated failure from the mock's seeded 5% is legitimate provider
          // behaviour, so it is retried the way the runner retries rather than
          // special-cased away.
          const maxAttempts = 3;
          let asset: ResolvedAsset | null = null;
          let lastError = '';
          let attempts = 0;
          let polls = 0;

          while (attempts < maxAttempts && !asset) {
            attempts += 1;
            const submitted = await adapter.submit(request);
            const deadline = Date.now() + LIVE_CYCLE_POLL_MS;
            let status: PollResult = { status: 'pending' };
            while (Date.now() < deadline) {
              status = await adapter.poll(submitted.jobId);
              polls += 1;
              if (status.status !== 'pending') break;
              await new Promise(resolve => setTimeout(resolve, 50));
            }
            if (status.status === 'done') {
              asset = await adapter.fetch(submitted.jobId, destPath);
              break;
            }
            lastError = status.status === 'failed' ? (status.error ?? 'no reason given') : 'still pending at the deadline';
          }

          if (!asset) {
            r.expect(false, `${kind}: no asset after ${attempts} attempt(s) — ${lastError}`);
            continue;
          }

          r.expect(typeof asset.path === 'string' && asset.path.length > 0, `${kind}: ResolvedAsset.path is empty`);
          r.expect(!path.isAbsolute(asset.path), `${kind}: path "${asset.path}" is absolute; the composition needs a relative one`);
          r.expect(!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(asset.path), `${kind}: path "${asset.path}" is a URL, not a local file`);
          r.expect(!asset.path.includes('\\'), `${kind}: path "${asset.path}" is not forward-slashed`);
          r.expect(asset.kind === kind, `${kind}: ResolvedAsset reports kind "${asset.kind}"`);
          r.expect(asset.assetId.length > 0, `${kind}: ResolvedAsset carries no assetId`);

          // Resolve the way the pipeline does. `src/adapters/mock.ts` relativises
          // against process.cwd() and `src/adapters/fixture.ts` against the repo
          // root; both are checked so this does not report a discrepancy that
          // only exists when the two differ.
          const fromRepo = path.resolve(fromRoot(), asset.path);
          const fromCwd = path.resolve(process.cwd(), asset.path);
          const resolved = existsSync(fromRepo) ? fromRepo : existsSync(fromCwd) ? fromCwd : null;
          r.expect(resolved !== null, `${kind}: path "${asset.path}" does not resolve to a file on disk`);
          if (!resolved) continue;

          const measured = probe(resolved);
          r.expect(measured.durationSec > 0, `${kind}: the fetched file probes at ${measured.durationSec}s`);
          r.expect(asset.durationSec > 0, `${kind}: ResolvedAsset.durationSec is ${asset.durationSec}`);
          r.expect(
            Math.abs(asset.durationSec - measured.durationSec) < 0.05,
            `${kind}: reports ${asset.durationSec.toFixed(3)}s but the file probes at ${measured.durationSec.toFixed(3)}s`,
          );

          r.note(`${kind} ${attempts} submit(s)/${polls} poll(s) → ${measured.durationSec.toFixed(2)}s`);
        }

        const swept = sweepWorkDir(workBefore, keyPrefixes);
        if (swept > 0) r.note(`swept ${swept} scratch file(s) from assets/cache/.work`);

        return r.outcome();
      },
    },

    {
      id: 'contract.speech-manifest',
      describes: 'what a fixture set promises for the exact-match speech kinds',
      async run(): Promise<Outcome> {
        const providers = fixtureProviders(set);
        if (providers.size === 0) {
          return skip(`${setName} draws no kind from a fixture library, so there is no manifest to read`);
        }

        const r = new Report();
        r.subject();
        r.expect(requiresExactMatch('voice') && requiresExactMatch('avatar'), 'voice/avatar are no longer exact-match kinds');
        r.expect(!requiresExactMatch('footage'), 'footage has become an exact-match kind, which would change the live check');

        for (const [provider, kinds] of providers) {
          const library = readManifest(provider);
          if (!library) {
            // `library.json` is committed for every library, so a missing one is
            // a broken set rather than an absent-media environment fact.
            r.expect(false, `${provider}/library.json is missing, but ${setName} registers ${kinds.join('+')} against it`);
            continue;
          }
          r.expect(
            library.providerId === provider,
            `${provider}/library.json declares providerId "${library.providerId}"`,
          );

          const speech = kinds.filter(requiresExactMatch);
          if (speech.length === 0) {
            r.note(`${provider}@${library.version} serves only ${kinds.join('+')}; its speech kinds come from elsewhere`);
          }

          for (const kind of kinds) {
            if (!requiresExactMatch(kind)) continue;
            const entries = entriesOfKind(library, kind);
            const keyed = entries.filter(e => typeof e.contentKey === 'string' && e.contentKey.length > 0);
            r.expect(
              keyed.length === entries.length,
              `${provider}: ${entries.length - keyed.length} ${kind} entry/entries carry no contentKey, so they can never be matched`,
            );
            r.expect(
              new Set(keyed.map(e => e.contentKey)).size === keyed.length,
              `${provider}: two ${kind} entries share a contentKey, so the exact-match lookup is order-dependent`,
            );
            r.note(
              entries.length === 0
                ? `${provider} declares 0 ${kind} entries — any ${kind} request against this set will be refused at selectEntry`
                : `${provider} promises ${entries.length} exact-match ${kind} entry/entries`,
            );
          }
        }

        return r.outcome();
      },
    },
  ];
}

/* ─────────────── cleanup, self-verified ─────────────── */

interface CacheCensus {
  /** Every `.json` sidecar in `assets/cache/`. */
  sidecars: number;
  /** Sidecars this process wrote — `adapterId` carries this run's nonce. */
  mine: number;
  /** Sidecars from another `conformance-` run: a crashed one, or a live sibling. */
  otherConformance: number;
  /**
   * Everything else. **This is the number that must not move.** The ten approved
   * goldens are served from this directory, so an equality on the total would
   * false-red the moment a sibling run adds one of its own — and a false red
   * naming a money rule is how people stop believing a suite.
   */
  foreign: number;
}

function censusCache(): CacheCensus {
  const dir = cacheDir();
  const sidecars = readdirSync(dir).filter(f => f.endsWith('.json'));
  const census: CacheCensus = { sidecars: sidecars.length, mine: 0, otherConformance: 0, foreign: 0 };
  for (const file of sidecars) {
    const adapterId = adapterIdOf(path.join(dir, file)) ?? '';
    if (adapterId.startsWith(MINE)) census.mine += 1;
    else if (adapterId.startsWith(PREFIX)) census.otherConformance += 1;
    else census.foreign += 1;
  }
  return census;
}

function adapterIdOf(sidecar: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(sidecar, 'utf-8')) as { adapterId?: unknown };
    return typeof parsed.adapterId === 'string' ? parsed.adapterId : null;
  } catch {
    return null;
  }
}

/**
 * Deletion is driven by the sidecar's `adapterId` and by nothing else.
 *
 * Never a path glob and never a wildcard under `assets/cache/`: the ten
 * approved goldens are served from that directory, and re-approving them is a
 * human decision. Half A's `conformance-` stubs are the only thing in this file
 * that writes there — half B fetches into `runs/` and never calls `store()`.
 *
 * Two tiers, because crash recovery and concurrency used to be indistinguishable
 * here and the Tester measured the cost: a second run's `finally` deleted the
 * first's `runs/conformance-media/stub.mp4` mid-flight and failed three checks
 * named after money rules on a codebase where nothing was wrong.
 *
 *   this run's own (`adapterId` starts with `conformance-<nonce>-`)  removed always
 *   another run's, and older than STALE_AFTER_MS                     removed as junk
 *   another run's, and recent                                        left alone: a live sibling
 */
function cleanup(): { entriesRemoved: number; runsRemoved: number; liveSiblings: number } {
  const dir = cacheDir();
  let entriesRemoved = 0;
  let liveSiblings = 0;

  for (const file of readdirSync(dir).filter(f => f.endsWith('.json'))) {
    const sidecar = path.join(dir, file);
    const adapterId = adapterIdOf(sidecar);
    if (!adapterId || !adapterId.startsWith(PREFIX)) continue;
    if (!adapterId.startsWith(MINE) && !isStale(sidecar)) {
      liveSiblings += 1;
      continue;
    }

    try {
      const parsed = JSON.parse(readFileSync(sidecar, 'utf-8')) as { file?: unknown };
      // A bare filename, exactly as `CacheSidecar.file` promises. Anything with
      // a separator in it is left alone rather than followed out of the cache.
      if (typeof parsed.file === 'string' && /^[A-Za-z0-9._-]+$/.test(parsed.file)) {
        const media = path.join(dir, parsed.file);
        if (existsSync(media)) rmSync(media);
      }
    } catch {
      // Unparseable sidecar with a conformance id: remove the sidecar anyway.
    }
    rmSync(sidecar);
    entriesRemoved += 1;
  }

  let runsRemoved = 0;
  for (const id of new Set([...createdRuns, ...survivingRuns()])) {
    if (!id.startsWith(PREFIX)) continue;
    const runPath = fromRoot('runs', id);
    if (!existsSync(runPath)) continue;
    // Same two tiers. A run killed with Ctrl-C never reaches this `finally`, so
    // its directories have to be collectable by somebody — but not while it is
    // conceivably still running. A full run is 15-25s; the gate is 15 minutes.
    if (!id.startsWith(MINE) && !isStale(runPath)) {
      liveSiblings += 1;
      continue;
    }
    rmSync(runPath, { recursive: true, force: true });
    runsRemoved += 1;
  }
  return { entriesRemoved, runsRemoved, liveSiblings };
}

/** Every `runs/conformance-*` on disk, whoever created it. */
function survivingRuns(): string[] {
  const runs = fromRoot('runs');
  if (!existsSync(runs)) return [];
  return readdirSync(runs, { withFileTypes: true })
    .filter(e => e.isDirectory() && e.name.startsWith(PREFIX))
    .map(e => e.name);
}

/**
 * `assets/cache/.work` entries that mock-media keeps between runs rather than
 * leaving as scratch. `workspace()` in `src/adapters/mock-media.ts` copies the
 * two system fonts in on first use, so on a clean checkout they appear during
 * this run and legitimately stay.
 */
const WORK_DIR_FIXTURES = new Set(['mock-bold.ttf', 'mock-regular.ttf']);

/**
 * The per-check ceiling, as well as the per-await one inside
 * `timeout.fails-not-hangs`. A harness that can hang has no worst-case runtime
 * and a CI job needs one.
 *
 * **It has to follow `MOCK_LATENCY`, and until 27 Aug 2026 it did not.** 90s was
 * right when the whole suite ran in under 30 — but `src/adapters/mock.ts` puts
 * its realistic profile at 30-120s *per job*, and `contract.live-cycle` runs
 * three kinds serially, so the honest worst case there is around six minutes.
 * At a flat 90s that check could only ever fail, reporting "it hung rather than
 * failing" for a run that was working exactly as designed.
 *
 * That is why `MOCK_LATENCY=realistic` had never been run despite §11 asking
 * for it since July: the one run anybody tried went red for a reason that had
 * nothing to do with the adapters, and a red nobody believes is a red nobody
 * repeats.
 */
const CHECK_DEADLINE_MS = process.env['MOCK_LATENCY'] === 'realistic' ? 600_000 : 90_000;

/**
 * How long `contract.live-cycle` waits for one generation before calling it
 * stuck, per attempt.
 *
 * The same calibration problem as `CHECK_DEADLINE_MS`, one layer down. 20s is
 * generous against the mock's default 120-900ms and impossible against its
 * realistic 30-120s, so at `MOCK_LATENCY=realistic` this check reported
 * "no asset after 3 attempt(s) — still pending at the deadline" for three kinds
 * that were all working correctly and simply had not finished yet.
 *
 * 150s covers the mock's documented worst case with margin. It is deliberately
 * not derived from `DEFAULT_RUNNER_OPTIONS.jobTimeoutMs`: this loop is the
 * harness driving an adapter by hand, not the runner, and borrowing the
 * runner's number would make a change there quietly change what this proves.
 */
const LIVE_CYCLE_POLL_MS = process.env['MOCK_LATENCY'] === 'realistic' ? 150_000 : 20_000;

/* ─────────────── run ─────────────── */

/**
 * Runs the whole suite once per registered set, in a **child process each**.
 *
 * Shelling out rather than looping in-process, for the same reason
 * `golden.ts:composeCase` shells out to `generate.ts`: the adapters keep
 * module-level job state (`JOBS` in `mock.ts`, `fixture.ts` and
 * `elevenlabs.ts`), cleanup is driven by a module-level `RUN_NONCE`, and the
 * cache census is taken once per process. Looping in-process would share all
 * three, so a set could pass on state a previous set left behind — which is
 * precisely the "instrument that cannot be shown to fail" failure this harness
 * was built to prevent.
 *
 * The cost is one Node startup per set, about a second, against a suite that
 * already runs for ten.
 */
async function runEverySet(only: string | null): Promise<number> {
  const names = Object.keys(ADAPTER_SETS);
  const results: Array<{ name: string; code: number }> = [];

  for (const name of names) {
    const argv = [
      fromRoot('node_modules', 'tsx', 'dist', 'cli.mjs'),
      fromRoot('scripts', 'adapter-check.ts'),
      '--adapters', name,
      ...(only ? ['--only', only] : []),
    ];
    const result = spawnSync(process.execPath, argv, { stdio: 'inherit', cwd: fromRoot('.') });
    results.push({ name, code: result.status ?? 1 });
    console.log('');
  }

  const failedSets = results.filter(r => r.code !== 0);
  console.log('═'.repeat(64));
  for (const r of results) console.log(`  ${r.code === 0 ? '✓' : '✗'} ${r.name}`);
  console.log(
    `\n${results.length - failedSets.length} of ${results.length} set(s) passed` +
    (failedSets.length > 0 ? ` · failed: ${failedSets.map(r => r.name).join(', ')}` : ''),
  );

  // A run over zero sets is the golden-config bug again: an empty loop and a
  // green exit. The registry always has `mock`, so this can only fire if
  // ADAPTER_SETS is emptied — which is exactly when it should.
  if (results.length === 0) {
    console.log('No adapter sets are registered. A run that verifies nothing is a failure, not a pass.');
    return 1;
  }
  return failedSets.length > 0 ? 1 : 0;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));

  if (args.all) return runEverySet(args.only);

  /*
   * `resolveAdapterSet` owns this guard now, and accepts a per-kind spec
   * (`footage=fixture-ltx,voice=elevenlabs`) as well as a named set. Calling it
   * here keeps the failure early and the message in one place.
   *
   * The `hasOwnProperty` check this replaced lived in two copies, and only one
   * of them was right — `resolveAdapterSet` itself still used a bare lookup, so
   * `--adapters constructor` was refused here and accepted everywhere else.
   */
  resolveAdapterSet(args.adapters);

  const all = [...halfA(), ...halfB(args.adapters)];
  const selected = args.only ? all.filter(c => c.id.includes(args.only as string)) : all;

  console.log(`adapter conformance · set "${args.adapters}" · nonce ${RUN_NONCE}`);

  if (selected.length === 0) {
    // The exact failure `test/golden/golden.config.json` paid for: a harness
    // that checks nothing and prints a green summary.
    console.log(
      `\n0 of ${all.length} checks selected by --only "${args.only ?? ''}".\n` +
      `Available: ${all.map(c => c.id).join(', ')}\n` +
      'A run that checks nothing is a failure, not a pass.',
    );
    return 1;
  }

  const before = censusCache();
  const workBefore = workDirListing();
  if (before.otherConformance > 0) {
    console.log(
      `  note: ${before.otherConformance} conformance sidecar(s) from another run are in the cache; ` +
      'they will be removed if older than 15 minutes, and left alone if not',
    );
  }

  let passed = 0;
  let failed = 0;
  let skipped = 0;

  try {
    buildStubMedia();
    console.log(`  stub asset: 1 ffmpeg invocation, ${stubMediaProbedSec.toFixed(3)}s\n`);

    for (const check of selected) {
      let outcome: Outcome;
      try {
        outcome = await withDeadline(check.run(), CHECK_DEADLINE_MS, `check "${check.id}"`);
      } catch (error) {
        outcome = { ok: false, detail: `threw: ${(error as Error).message.split('\n')[0]}` };
      }

      const mark = outcome.skipped ? '·' : outcome.ok ? '✓' : '✗';
      if (outcome.skipped) skipped += 1;
      else if (outcome.ok) passed += 1;
      else failed += 1;

      console.log(`  ${mark} ${check.id.padEnd(30)} ${outcome.skipped ? 'SKIPPED: ' : ''}${outcome.detail}`);
    }
  } finally {
    const removed = cleanup();
    const after = censusCache();
    const workAfter = workDirListing();
    const myRunsLeft = survivingRuns().filter(id => id.startsWith(MINE));
    const otherRunsLeft = survivingRuns().filter(id => !id.startsWith(MINE));

    // Files that appeared in the mock's scratch directory during this run and
    // are still there. The two fonts `workspace()` installs are exempt; nothing
    // else in `.work` is meant to outlive the render that made it.
    const workLeaked = [...workAfter].filter(name => !workBefore.has(name) && !WORK_DIR_FIXTURES.has(name));

    console.log('');
    console.log(
      `cleanup: removed ${removed.entriesRemoved} cache entry/entries and ${removed.runsRemoved} run director(y/ies)` +
      (removed.liveSiblings > 0 ? `; left ${removed.liveSiblings} recent artefact(s) belonging to another run` : ''),
    );
    console.log(
      `         assets/cache sidecars ${before.sidecars} before · ${after.sidecars} after · ` +
      `non-conformance ${before.foreign} before · ${after.foreign} after`,
    );
    console.log(`         assets/cache/.work ${workBefore.size} before · ${workAfter.size} after`);

    // git cannot see any of this: .gitignore:24 ignores assets/cache/ and
    // .gitignore:27 ignores runs/. A cleanup nobody counted is a cleanup nobody
    // checked, which is the shape of bug this whole harness exists to prevent.
    //
    // The equality is on the *non-conformance* count rather than on the total.
    // That is the number that answers "did this delete an asset a golden is
    // approved against", and unlike the total it does not move when a sibling
    // run adds one of its own.
    if (after.foreign !== before.foreign) {
      console.log(
        `         ✗ non-conformance sidecar count is ${after.foreign}, was ${before.foreign} — ` +
        `moved by ${after.foreign - before.foreign}. Cleanup reached outside its own namespace.`,
      );
      failed += 1;
    }
    if (after.mine !== 0) {
      console.log(`         ✗ ${after.mine} of this run's own sidecar(s) survived cleanup`);
      failed += 1;
    }
    if (myRunsLeft.length > 0) {
      console.log(`         ✗ runs/ still holds this run's: ${myRunsLeft.join(', ')}`);
      failed += 1;
    }
    if (otherRunsLeft.length > 0) {
      console.log(`         note: runs/ holds ${otherRunsLeft.length} recent conformance director(y/ies) from another run`);
    }
    // Gate 2's fix 1: the `.work` sweep was the one piece of cleanup that was
    // swept and only *noted*. If `mock-media.ts` renames its scratch files the
    // nonce-keyed sweep silently removes nothing, which is the same
    // `0 passed · 0 failed` shape this harness exists to prevent.
    //
    // Unlike the sidecars, `.work` scratch carries no adapter id, so a leaked
    // file cannot be attributed to a process. With a sibling in flight its
    // scratch is indistinguishable from ours and this would be a false red, so
    // the finding is stated and not scored. Single-run — which is where the
    // rename regression lives — it fails properly.
    const siblingInFlight = removed.liveSiblings > 0 || otherRunsLeft.length > 0;
    if (workLeaked.length > 0 && siblingInFlight) {
      console.log(
        `         note: assets/cache/.work gained ${workLeaked.length} file(s) (${workLeaked.join(', ')}); ` +
        'not attributable to this run while another conformance run is in flight',
      );
    } else if (workLeaked.length > 0) {
      console.log(`         ✗ assets/cache/.work gained ${workLeaked.length} file(s) this run did not clean: ${workLeaked.join(', ')}`);
      failed += 1;
    }
  }

  console.log('');
  console.log(`${passed} passed · ${failed} failed${skipped > 0 ? ` · ${skipped} skipped` : ''}`);
  // Zero *executed* checks, not merely zero selected. The guard above covers
  // `--only` matching nothing; this covers every selected check skipping, which
  // is what a Phase 8 set with absent credentials would do. Both are the
  // golden-config regression, and a green tick on an adapter nobody tested is
  // the more expensive of the two.
  if (passed === 0 && failed === 0) {
    console.log('Every selected check skipped. A run that verifies nothing is a failure, not a pass.');
    return 1;
  }
  if (failed > 0) {
    console.log('An adapter that fails one of these is not safe to point at a paid provider.');
    return 1;
  }
  return 0;
}

main()
  .then(code => process.exit(code))
  .catch((error: Error) => {
    console.error(`\nadapter-check could not run: ${error.message}`);
    process.exit(1);
  });
