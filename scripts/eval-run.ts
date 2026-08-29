/**
 * Phase 6's eval runner — implementation plan §13.
 *
 *   npm run eval-run                       # ten prompts, full pipeline, full rubric
 *   npm run eval-run -- --no-browser       # skip headless Chrome (~9s/case)
 *   npm run eval-run -- --no-generate      # placeholder plates; most criteria go unmeasured
 *   npm run eval-run -- --only recap-eveniment,open-beta-en
 *   npm run eval-run -- --against some/other/report.json
 *   npm run eval-run -- --approve-baseline --reviewer "AM"
 *   npm run eval-run -- --review lansare-platforma:hook-lands=pass --reviewer "AM" --note "..."
 *
 * §13: *"Ten fixed prompts, re-run after every meaningful change, scored on a
 * rubric: text legible, no overflow, audio synced, cuts on beat, style
 * consistent, hook lands, no transition spam."*
 *
 * `npm run eval-plan` already measures the half of that which costs nothing:
 * does the plan step produce a draft the pipeline accepts. This is the layer
 * above it — the same ten prompts driven through generation, retime, compose,
 * the browser gates and the audio graph, then scored. It reuses the Phase 4
 * orchestrator rather than reimplementing planning, so the two scripts cannot
 * drift apart about what "a plan" is.
 *
 * Four things about this runner are deliberate and easy to undo by accident:
 *
 * **Five of the seven criteria are scored; two are not.** "Style consistent"
 * and "hook lands" have no honest mechanical measurement, so they are human
 * review slots that persist across runs. See src/qa/rubric.ts for why a rubric
 * that auto-passes them would be worse than one that admits the gap.
 *
 * **The post-retime linter runs without autofix.** Compose runs it *with*
 * autofix, which demotes over-budget transitions to cuts. Scoring the repaired
 * output would report that transition spam never happens. Phase 4 made the same
 * call at its lint gate, for the same reason.
 *
 * **Failures are reported, not tuned away.** HANDOFF §7.3 documents that
 * `rhythm.on-beat-ratio` legitimately fires on several of these cases for two
 * root causes that were deliberately left unfixed. A rubric calibrated until
 * everything is green measures nothing.
 *
 * **The baseline is approved, tracked, and never updated as a side effect.**
 * §13's value is in the comparison, not in one run's numbers, so the reference
 * lives in `test/eval/report.baseline.json` — in git, like `test/golden/` — and
 * moves only when someone types `--approve-baseline`. A run with no baseline
 * says so loudly rather than printing nothing. See `src/qa/report.ts`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { EVAL_PROMPTS } from '../src/plan/evalset.js';
import { planStoryboard, PlanRejectedError } from '../src/plan/orchestrator.js';
import { mockPlanner } from '../src/plan/mock-planner.js';
import { llmPlanner } from '../src/plan/llm-planner.js';
import type { Planner } from '../src/plan/types.js';
import { loadStyleProfile } from '../src/style/loader.js';
import { loadMusicBed } from '../src/music/loader.js';
import { generateAssets } from '../src/adapters/runner.js';
import {
  DEFAULT_ADAPTERS,
  adapterSetNames,
  describeAdapterSet,
  resolveAdapterSet,
} from '../src/adapters/registry.js';
import { retime } from '../src/retime/retime.js';
import { solveScrims } from '../src/render/scrim.js';
import { compose } from '../src/compose/composer.js';
import { runLint } from '../src/lint/runner.js';
import { RULES } from '../src/lint/rules.js';
import { ffprobeAvailable } from '../src/media/probe.js';
import type { ResolvedAsset } from '../src/schema/storyboard.js';
import type { MusicBed } from '../src/schema/music.js';
import { fromRoot } from '../src/util/paths.js';
import {
  CRITERIA,
  HUMAN_CRITERIA,
  loadRubricConfig,
  scoreCase,
  thresholdsFor,
  type BrowserEvidence,
  type CriterionId,
  type ThresholdSet,
} from '../src/qa/rubric.js';
import { hyperframesSpec, prepareProjectDir, runBrowserCheck } from '../src/qa/browser.js';
import { measureCaseAudio } from '../src/qa/audio.js';
import {
  appendReview,
  humanEvidenceFor,
  loadReviewLog,
  pendingSlots,
  subjectHash,
} from '../src/qa/review.js';
import { approver } from '../src/qa/environment.js';
import {
  BASELINE_PATH,
  approveBaseline,
  buildReport,
  diffReports,
  resolveBaseline,
  renderDetail,
  renderDiff,
  renderTable,
  scrubPaths,
  writeReport,
  type CaseReport,
} from '../src/qa/report.js';

const PLANNERS: Record<string, Planner> = { mock: mockPlanner, llm: llmPlanner };

interface ReviewRequest {
  caseId: string;
  criterion: CriterionId;
  verdict: 'pass' | 'fail';
}

interface Args {
  planner: string;
  /** Which adapter set generates assets. See src/adapters/registry.ts. */
  adapters: string;
  generate: boolean;
  browser: boolean;
  audio: boolean;
  only: string[] | null;
  against: string | null;
  approveBaseline: boolean;
  strict: boolean;
  reviews: ReviewRequest[];
  reviewer: string;
  note: string | null;
}

function parseReview(spec: string): ReviewRequest {
  const match = /^([\w-]+):([\w-]+)=(pass|fail)$/.exec(spec);
  if (!match) {
    throw new Error(
      `--review wants <caseId>:<criterion>=<pass|fail>, got "${spec}".\n` +
      `  criteria awaiting a human: ${HUMAN_CRITERIA.join(', ')}`,
    );
  }
  const [, caseId, criterion, verdict] = match;
  if (!HUMAN_CRITERIA.includes(criterion as CriterionId)) {
    throw new Error(
      `"${criterion}" is not a human-review criterion. The rubric measures the other five itself; ` +
      `only ${HUMAN_CRITERIA.join(' and ')} take a human verdict.`,
    );
  }
  return { caseId: caseId!, criterion: criterion as CriterionId, verdict: verdict as 'pass' | 'fail' };
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    planner: 'mock',
    adapters: DEFAULT_ADAPTERS,
    generate: true,
    browser: true,
    audio: true,
    only: null,
    against: null,
    approveBaseline: false,
    strict: false,
    reviews: [],
    reviewer: 'unnamed reviewer',
    note: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case '--planner': args.planner = argv[++i] ?? 'mock'; break;
      case '--adapters': {
        const value = argv[++i];
        if (!value) throw new Error(`--adapters needs one of: ${adapterSetNames()}`);
        args.adapters = value;
        break;
      }
      case '--no-generate': args.generate = false; break;
      case '--no-browser': args.browser = false; break;
      case '--no-audio': args.audio = false; break;
      case '--strict': args.strict = true; break;
      case '--approve-baseline': args.approveBaseline = true; break;
      case '--only': {
        const value = argv[++i];
        if (!value) throw new Error('--only needs one or more comma-separated case ids');
        args.only = value.split(',').map(s => s.trim()).filter(Boolean);
        break;
      }
      case '--against': {
        const value = argv[++i];
        if (!value) throw new Error('--against needs a path to a previous report.json');
        args.against = value;
        break;
      }
      case '--review': {
        const value = argv[++i];
        if (!value) throw new Error('--review needs <caseId>:<criterion>=<pass|fail>');
        args.reviews.push(parseReview(value));
        break;
      }
      case '--reviewer': {
        const value = argv[++i];
        if (!value) throw new Error('--reviewer needs a name');
        args.reviewer = value;
        break;
      }
      case '--note': {
        const value = argv[++i];
        if (!value) throw new Error('--note needs text');
        args.note = value;
        break;
      }
      default: throw new Error(`Unknown argument "${flag}"`);
    }
  }
  return args;
}

/* ─────────────── recording a human verdict ─────────────── */

/**
 * Fills a review slot.
 *
 * The verdict is pinned to the cut it was given about, by hashing the editorial
 * content of the storyboard this case last produced. That is why this reads
 * from disk and refuses when there is nothing there: a verdict about a video
 * nobody has generated is not a verdict about anything.
 */
function recordReviews(args: Args): void {
  const recordedAt = new Date().toISOString();

  for (const review of args.reviews) {
    const file = fromRoot('runs', 'eval-run', review.caseId, 'storyboard.v1.json');
    if (!fs.existsSync(file)) {
      throw new Error(
        `No storyboard on disk for "${review.caseId}" (looked for runs/eval-run/${review.caseId}/storyboard.v1.json).\n` +
        `Run \`npm run eval-run\` first: a review has to be about a specific cut, and the hash that pins it comes from that file.`,
      );
    }
    const sb = JSON.parse(fs.readFileSync(file, 'utf-8')) as Parameters<typeof subjectHash>[1];
    const hash = subjectHash(review.criterion, sb);

    appendReview({
      caseId: review.caseId,
      criterion: review.criterion as 'style-consistent' | 'hook-lands',
      verdict: review.verdict,
      subjectHash: hash,
      reviewer: args.reviewer,
      recordedAt,
      note: args.note,
    });

    console.log(
      `recorded  ${review.caseId} ${review.criterion} = ${review.verdict}  ` +
      `(subject ${hash.slice(0, 12)}…, reviewer "${args.reviewer}")`,
    );
  }

  console.log('');
  console.log('The ledger is append-only: a changed opinion is a new entry, and nothing is overwritten.');
  console.log('runs/eval-run/review-log.json');
}

/* ─────────────── one case ─────────────── */

interface RunCaseResult {
  report: CaseReport;
  wallMs: number;
  fatal: boolean;
}

async function runCase(
  testCase: (typeof EVAL_PROMPTS)[number],
  args: Args,
  planner: Planner,
  thresholds: ThresholdSet,
): Promise<RunCaseResult> {
  const started = Date.now();
  const id = testCase.id;
  const runId = `eval-run/${id}`;
  const caseDir = fromRoot('runs', 'eval-run', id);
  const relativeCaseDir = `runs/eval-run/${id}`;
  const style = loadStyleProfile(testCase.request.styleProfile);
  const problems: string[] = [];

  const base = {
    id,
    style: testCase.request.styleProfile,
    language: testCase.request.language,
    targetDurationSec: testCase.request.targetDurationSec,
  };

  /* ── 1. plan ── */

  let draft;
  let acceptedOnAttempt: number;
  try {
    const planned = await planStoryboard(testCase.request, { planner, style, runId });
    draft = planned.draft;
    acceptedOnAttempt = planned.acceptedOnAttempt;
  } catch (error) {
    const detail = scrubPaths(
      error instanceof PlanRejectedError
        ? error.attempts.map(a => `attempt ${a.attempt} rejected at ${a.stage}`).join('; ')
        : (error as Error).message,
    );
    return {
      report: {
        ...base,
        planned: false,
        acceptedOnAttempt: null,
        shape: null,
        lint: null,
        autofixable: null,
        scores: CRITERIA.map(criterion => ({
          id: criterion.id,
          verdict: 'not-measured' as const,
          source: 'unfilled' as const,
          measures: {},
          evidence: [],
          note: 'the planner produced no accepted draft, so nothing downstream ran',
        })),
        problems: [`plan rejected: ${detail}`],
      },
      wallMs: Date.now() - started,
      fatal: true,
    };
  }

  /* ── 2. generate ── */

  let assets = new Map<string, ResolvedAsset[]>();
  let cached = 0;
  let generated = 0;

  if (args.generate) {
    const result = await generateAssets(draft, runId, resolveAdapterSet(args.adapters));
    assets = result.assets;
    cached = result.stats.cacheHits;
    generated = result.stats.generated;
    if (result.stats.failed > 0) problems.push(`${result.stats.failed} asset(s) failed to generate`);
  }

  /* ── 3. retime ── */

  const music: MusicBed | null = draft.meta.musicBedId ? loadMusicBed(draft.meta.musicBedId) : null;
  const { storyboard: retimed } = retime(draft, assets, style, music, { runId, version: 1 });

  // Solve the scrims, exactly as `scripts/generate.ts` does. The rubric grades
  // contrast, so a run that skipped this would be measuring the profile's fixed
  // 0.06 centre alpha and reporting failures the pipeline no longer produces.
  const { storyboard } = solveScrims(retimed, style);

  fs.mkdirSync(caseDir, { recursive: true });
  fs.writeFileSync(
    path.join(caseDir, 'storyboard.v1.json'),
    `${JSON.stringify(storyboard, null, 2)}\n`,
    'utf-8',
  );

  /* ── 4. lint, post-retime, WITHOUT autofix ── */

  const lint = runLint(
    { phase: 'post-retime', style, resolved: storyboard, music },
    { runId, autofix: false, write: true, version: 1 },
  );
  const autofixable = lint.report.findings.filter(
    f => f.severity !== 'info' && RULES.some(r => r.id === f.ruleId && r.autofix),
  ).length;

  /* ── 5. compose ── */

  // Only index.html is written into the case directory: HyperFrames treats a
  // project dir as a set of compositions, and the per-scene fragments would
  // each fail its lint as a headless composition (Phase 1 found this).
  const { html } = compose(storyboard, style, { gradePreview: true });

  /* ── 6. browser gate ── */

  let browser: BrowserEvidence | null = null;
  if (args.browser) {
    prepareProjectDir(caseDir, html, `eval-run-${id}`);
    // Every scene at rest, rather than nine evenly spaced instants: a sample
    // that lands inside an entry tween measures the animation, not the frame.
    // See src/qa/browser.ts.
    const midpoints = storyboard.scenes.map(s => s.startSec + s.durationSec / 2);
    const check = runBrowserCheck(relativeCaseDir, {
      tolerancePx: thresholds.noOverflow.overflowTolerancePx,
      atSec: midpoints,
    });
    browser = check.evidence;
    if (check.error) problems.push(scrubPaths(check.error));
  } else {
    fs.writeFileSync(path.join(caseDir, 'index.html'), html, 'utf-8');
  }

  /* ── 7. audio pass ── */

  let audio = null;
  if (args.audio && args.generate) {
    try {
      const measured = measureCaseAudio({ sb: storyboard, style, music, workDir: caseDir });
      audio = measured.evidence;
      fs.writeFileSync(
        path.join(caseDir, 'audio-measurements.json'),
        `${JSON.stringify({ placements: measured.placements, ducks: measured.ducks }, null, 2)}\n`,
        'utf-8',
      );
    } catch (error) {
      problems.push(scrubPaths(`audio pass failed: ${(error as Error).message}`));
    }
  }

  /* ── 8. score ── */

  const human = humanEvidenceFor(id, storyboard, loadReviewLog());
  const scores = scoreCase(
    {
      resolved: storyboard,
      style,
      lint: lint.report,
      assetsGenerated: args.generate,
      browser,
      audio,
      human,
    },
    thresholds,
  );

  return {
    report: {
      ...base,
      planned: true,
      acceptedOnAttempt,
      shape: {
        scenes: storyboard.scenes.length,
        totalDurationSec: Math.round(storyboard.totalDurationSec * 1000) / 1000,
        targetDurationSec: testCase.request.targetDurationSec,
        generativeClips: draft.scenes.reduce((sum, s) => sum + s.generate.length, 0),
        assetsCached: cached,
        assetsGenerated: generated,
      },
      lint: {
        errors: lint.report.counts.error,
        warnings: lint.report.counts.warn,
        ruleIds: [...new Set(lint.report.findings.filter(f => f.severity !== 'info').map(f => f.ruleId))].sort(),
      },
      autofixable,
      scores,
      problems,
    },
    wallMs: Date.now() - started,
    fatal: false,
  };
}

/* ─────────────── main ─────────────── */

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.reviews.length > 0) {
    recordReviews(args);
    return;
  }

  const planner = PLANNERS[args.planner];
  if (!planner) throw new Error(`Unknown planner "${args.planner}". Available: ${Object.keys(PLANNERS).join(', ')}`);

  if (args.generate && !ffprobeAvailable()) {
    throw new Error(
      'ffprobe is not on PATH. Every asset duration is measured with it.\n' +
      'Run with --no-generate to score the criteria that do not need real assets.',
    );
  }

  const cases = args.only
    ? EVAL_PROMPTS.filter(c => args.only!.includes(c.id))
    : EVAL_PROMPTS;
  if (cases.length === 0) throw new Error(`--only matched no case ids. Known: ${EVAL_PROMPTS.map(c => c.id).join(', ')}`);

  /*
   * Resolved here, with the other preconditions, and not at the diff site a
   * hundred seconds later: an unreadable `--against` path is a typo, and a typo
   * should cost the time it takes to read it, not a full ten-case run.
   */
  const chosen = resolveBaseline(args.against, args.adapters);

  const config = loadRubricConfig();
  const wallStart = Date.now();

  console.log(`planner    ${planner.id}@${planner.version}`);
  console.log(
    `fidelity   assets ${args.generate ? 'generated' : 'PLACEHOLDER (--no-generate)'} · ` +
    `browser ${args.browser ? hyperframesSpec() : 'skipped'} · audio ${args.audio && args.generate ? 'measured' : 'skipped'}`,
  );
  console.log(`lint       post-retime, autofix off (the rubric scores what the pipeline produced)`);
  console.log(`cases      ${cases.length} of ${EVAL_PROMPTS.length}`);
  console.log('');

  const caseReports: CaseReport[] = [];
  const perCaseWallMs: Record<string, number> = {};
  const thresholds: Record<string, ThresholdSet> = {};
  let fatal = false;

  for (const testCase of cases) {
    process.stdout.write(`  ${testCase.id.padEnd(24)} `);
    const styleThresholds = thresholdsFor(testCase.request.styleProfile, config);
    thresholds[testCase.request.styleProfile] = styleThresholds;

    const result = await runCase(testCase, args, planner, styleThresholds);
    caseReports.push(result.report);
    perCaseWallMs[testCase.id] = result.wallMs;
    fatal = fatal || result.fatal;

    const summary = CRITERIA.map(c => {
      const score = result.report.scores.find(s => s.id === c.id);
      return score?.verdict === 'fail' ? c.code : null;
    }).filter(Boolean);

    console.log(
      `${(result.wallMs / 1000).toFixed(1)}s  ` +
      (summary.length > 0 ? `fail: ${summary.join(',')}` : 'no measured failure'),
    );
  }

  /* ── report ── */

  const report = buildReport({
    rubricVersion: config.version,
    planner: `${planner.id}@${planner.version}`,
    hyperframes: args.browser ? hyperframesSpec() : 'not run',
    fidelity: {
      generateAssets: args.generate,
      browserGate: args.browser,
      audioPass: args.audio && args.generate,
      lintAutofix: false,
    },
    thresholds,
    cases: caseReports,
  });

  const baseline = chosen.report;
  const baselinePath = chosen.path;

  console.log('');
  for (const line of renderTable(report)) console.log(line);
  console.log('');

  const detail = renderDetail(report);
  if (detail.length > 0) {
    console.log('what is not a pass, and why:');
    console.log('');
    for (const line of detail) console.log(line);
  }

  /* ── totals ── */

  const t = report.totals;
  console.log('totals');
  console.log(`  cases                 ${t.planned}/${t.cases} planned`);
  console.log(`  pass                  ${t.verdicts.pass}`);
  console.log(`  fail                  ${t.verdicts.fail}`);
  console.log(`  not applicable        ${t.verdicts['n/a']}`);
  console.log(`  not measured          ${t.verdicts['not-measured']}`);
  console.log(`  awaiting human        ${t.verdicts['awaiting-human']}`);
  if (t.verdicts['stale-human'] > 0) console.log(`  stale human verdict   ${t.verdicts['stale-human']}`);
  console.log(`  clean on all five measurable criteria: ${t.casesFullyMeasuredClean}/${t.cases} case(s)`);
  console.log('');

  /* ── the human half ── */

  const log = loadReviewLog();
  const pending = pendingSlots(caseReports.map(c => c.id), log);
  console.log(`human review           ${t.humanSlotsFilled}/${t.humanSlotsTotal} slot(s) filled` +
    (t.humanSlotsStale > 0 ? `, ${t.humanSlotsStale} stale` : ''));
  console.log(
    '  "style consistent" and "hook lands" are not scored by this runner. Nothing here measures them,',
  );
  console.log(
    '  and a rubric that auto-passed them would turn "nobody looked" into "it passed". Fill one in with:',
  );
  if (pending.length > 0) {
    const first = pending[0]!;
    console.log(
      `    npm run eval-run -- --review ${first.caseId}:${first.criterion}=pass --reviewer "you" --note "why"`,
    );
    console.log(`  ${pending.length} slot(s) still empty.`);
  } else {
    console.log('    (every slot has an answer)');
  }
  console.log('');

  /* ── diff ── */

  const rel = (file: string): string => path.relative(fromRoot('.'), file).split(path.sep).join('/');

  if (baseline) {
    const provenance = chosen.provenance;
    console.log(
      `diff vs ${rel(baselinePath)}` +
      (chosen.kind === 'approved'
        ? `  (approved baseline${provenance ? ` · ${provenance.approvedBy} · ${provenance.approvedAt}` : ''})`
        : chosen.kind === 'last-run'
          ? '  (last local run — NOT an approved baseline; see --approve-baseline)'
          : '  (--against)'),
    );
    for (const line of renderDiff(diffReports(baseline, report))) console.log(line);
    console.log('');
  } else {
    /*
     * Never silent. A run with nothing to compare against has to look different
     * from a run that compared clean, or the first one gets read as the second —
     * which is precisely the "quality degrades silently over weeks" that §13 is
     * written to prevent.
     */
    console.log('diff       NOT COMPARED — no approved baseline on disk.');
    console.log(`           Expected ${rel(fromRoot(...BASELINE_PATH))}, which is tracked in git so it`);
    console.log('           survives a clone. This run measured the rubric but answered nothing about');
    console.log('           whether anything changed. Once these numbers are the ones you want to hold:');
    console.log('             npm run eval-run -- --approve-baseline --reviewer "you"');
    console.log('');
  }

  /* ── write ── */

  const wallMs = Date.now() - wallStart;

  if (args.only) {
    console.log(
      'subset run (--only): report.json was NOT written, because a partial report would destroy the baseline\n' +
      'the next full run is diffed against.',
    );
  } else {
    const written = writeReport(report, {
      generatedAt: new Date().toISOString(),
      wallMs,
      perCaseWallMs,
      hyperframes: hyperframesSpec(),
      node: process.version,
      platform: process.platform,
      argv: process.argv.slice(2),
    });
    console.log(`wrote ${rel(written.reportPath)}` +
      ` (diffable body) and run-meta.json (when, how long, on what)`);
  }

  /* ── approve ── */

  if (args.approveBaseline) {
    /*
     * A baseline is a claim that these numbers are the ones to hold future runs
     * to, so it may only be made from a run that actually measured everything.
     * A subset run does not write report.json at all, and a run with the browser
     * or audio switched off leaves criteria unmeasured — promoting either would
     * bake "we did not look" into the reference and make the gaps invisible from
     * then on.
     */
    const degraded = [
      args.only ? '--only (a subset is not a baseline for ten prompts)' : null,
      args.generate ? null : '--no-generate (most criteria go unmeasured)',
      args.browser ? null : '--no-browser (legibility and overflow go unmeasured)',
      args.audio ? null : '--no-audio (sync goes unmeasured)',
      args.planner === 'mock' ? null : `--planner ${args.planner} (baseline is pinned to the deterministic planner)`,
    ].filter((reason): reason is string => reason !== null);

    if (degraded.length > 0) {
      console.log('');
      console.log('refusing to approve a baseline from this run:');
      for (const reason of degraded) console.log(`  · ${reason}`);
      console.log('A baseline records what was measured. Approving a run that skipped a measurement');
      console.log('would make the gap permanent and invisible. Re-run without those flags.');
      process.exit(1);
    }

    const file = approveBaseline(
      report,
      {
        approvedAt: new Date().toISOString(),
        approvedBy: approver(),
        approvedWith:
          `npm run eval-run -- --approve-baseline${args.adapters === 'mock' ? '' : ` --adapters ${args.adapters}`}`,
        hyperframes: hyperframesSpec(),
        node: process.version,
        platform: process.platform,
      },
      args.adapters,
    );
    console.log('');
    console.log(`approved ${rel(file)} as the baseline.`);
    console.log('Commit it: future runs diff against this until it is deliberately replaced.');
  }
  console.log(`wall clock ${(wallMs / 1000).toFixed(1)}s for ${cases.length} case(s)`);

  /* ── exit ── */

  if (fatal) {
    console.log('');
    console.log('At least one prompt produced no plan at all. That is an eval-plan level regression, not a rubric result.');
    process.exit(1);
  }
  if (args.strict) {
    const bad = report.totals.verdicts.fail + report.totals.verdicts['not-measured'];
    if (bad > 0) {
      console.log('');
      console.log(`--strict: ${bad} measurable cell(s) failed or went unmeasured.`);
      process.exit(1);
    }
  }
}

main().catch((error: unknown) => {
  console.error(`\n${(error as Error).message}\n`);
  process.exit(1);
});
