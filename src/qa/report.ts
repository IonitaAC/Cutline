/**
 * The rubric report: the artefact §13 actually asks for.
 *
 * "Ten fixed prompts, re-run after every meaningful change, scored on a rubric
 * … Without this you cannot tell whether a change helped, and quality degrades
 * silently over weeks."
 *
 * That sentence is a specification for the *file*, not just for the numbers.
 * "Did this change help" is answered by diffing two of these, so the report
 * body is built to diff cleanly:
 *
 *   - stable order everywhere — cases in `EVAL_PROMPTS` order, criteria in §13
 *     order, evidence and rule ids sorted;
 *   - stable field names, present even when empty, so a key appearing is a
 *     signal rather than noise;
 *   - **no timestamps and no absolute paths in the compared body.** A report
 *     whose first line always differs trains you to skim the diff, and the
 *     project already pays for byte-stable output elsewhere (`index.html`
 *     hashes, deterministic mocks) precisely so this kind of comparison works.
 *     When the run happened, how long it took and which machine it ran on are
 *     real facts, so they are written — to `run-meta.json`, next door.
 *   - numbers rounded at the source, because an unrounded float that wobbles in
 *     the fifteenth decimal is a diff nobody can act on.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fromRoot } from '../util/paths.js';
import {
  CRITERIA,
  VERDICT_GLYPH,
  type CriterionId,
  type CriterionScore,
  type ThresholdSet,
  type Verdict,
} from './rubric.js';

export interface CaseShape {
  scenes: number;
  totalDurationSec: number;
  targetDurationSec: number;
  generativeClips: number;
  assetsCached: number;
  assetsGenerated: number;
}

export interface CaseReport {
  id: string;
  style: string;
  language: string;
  targetDurationSec: number;
  /** False when the planner never produced an accepted draft. */
  planned: boolean;
  acceptedOnAttempt: number | null;
  /** Null when planning failed, so nothing downstream ran. */
  shape: CaseShape | null;
  /** Post-retime lint, run without autofix. Null when it did not run. */
  lint: { errors: number; warnings: number; ruleIds: string[] } | null;
  /** How many findings an autofix pass would have repaired. Context, not a score. */
  autofixable: number | null;
  scores: CriterionScore[];
  /** Anything that stopped a measurement, in the order it happened. */
  problems: string[];
}

export interface RubricReport {
  schemaVersion: 1;
  /** Bumped when a criterion or a threshold changes: an old report is not comparable across it. */
  rubricVersion: number;
  planner: string;
  /**
   * What was actually collected. A report that skipped the browser is not a
   * worse version of a full one, it is a different measurement, and the diff
   * has to be able to say so.
   */
  fidelity: {
    generateAssets: boolean;
    browserGate: boolean;
    audioPass: boolean;
    /** Always false: the rubric scores what the pipeline produced, not what the linter repaired. */
    lintAutofix: boolean;
  };
  /**
   * Pinned versions of anything outside this repo that produced a number.
   *
   * In the body rather than in run-meta.json on purpose: this is not "when the
   * run happened", it is *what measured it*. A HyperFrames bump can move a
   * contrast or layout result on its own, and a diff that does not show the
   * instrument changing invites blaming the storyboard code.
   */
  instrumentVersions: { hyperframes: string };
  criteria: Array<{ id: CriterionId; label: string; code: string; kind: string; instrument: string }>;
  /** Only the profiles this set exercises, sorted by id. */
  thresholds: Record<string, ThresholdSet>;
  cases: CaseReport[];
  totals: {
    cases: number;
    planned: number;
    /** Verdict counts over every case x criterion cell. */
    verdicts: Record<Verdict, number>;
    /** Cases with no failing measurable criterion. Says nothing about the human two. */
    casesFullyMeasuredClean: number;
    humanSlotsTotal: number;
    humanSlotsFilled: number;
    humanSlotsStale: number;
  };
}

export interface RunMeta {
  generatedAt: string;
  wallMs: number;
  perCaseWallMs: Record<string, number>;
  hyperframes: string;
  node: string;
  platform: string;
  argv: string[];
}

/* ─────────────── build ─────────────── */

export function buildReport(input: {
  rubricVersion: number;
  planner: string;
  hyperframes: string;
  fidelity: RubricReport['fidelity'];
  thresholds: Record<string, ThresholdSet>;
  cases: CaseReport[];
}): RubricReport {
  const verdicts: Record<Verdict, number> = {
    pass: 0,
    fail: 0,
    'n/a': 0,
    'not-measured': 0,
    'awaiting-human': 0,
    'stale-human': 0,
  };

  let clean = 0;
  let humanFilled = 0;
  let humanStale = 0;

  for (const testCase of input.cases) {
    let anyFail = false;
    let anyUnmeasured = false;
    for (const score of testCase.scores) {
      verdicts[score.verdict] += 1;
      const criterion = CRITERIA.find(c => c.id === score.id)!;
      if (criterion.kind === 'human') {
        if (score.source === 'human' && score.verdict !== 'stale-human') humanFilled += 1;
        if (score.verdict === 'stale-human') humanStale += 1;
        continue;
      }
      if (score.verdict === 'fail') anyFail = true;
      if (score.verdict === 'not-measured') anyUnmeasured = true;
    }
    if (!anyFail && !anyUnmeasured && testCase.planned) clean += 1;
  }

  const humanCriteria = CRITERIA.filter(c => c.kind === 'human').length;

  return {
    schemaVersion: 1,
    rubricVersion: input.rubricVersion,
    planner: input.planner,
    fidelity: input.fidelity,
    instrumentVersions: { hyperframes: input.hyperframes },
    criteria: CRITERIA.map(c => ({
      id: c.id,
      label: c.label,
      code: c.code,
      kind: c.kind,
      instrument: c.instrument,
    })),
    thresholds: Object.fromEntries(Object.entries(input.thresholds).sort(([a], [b]) => (a < b ? -1 : 1))),
    cases: input.cases,
    totals: {
      cases: input.cases.length,
      planned: input.cases.filter(c => c.planned).length,
      verdicts,
      casesFullyMeasuredClean: clean,
      humanSlotsTotal: input.cases.length * humanCriteria,
      humanSlotsFilled: humanFilled,
      humanSlotsStale: humanStale,
    },
  };
}

/* ─────────────── write ─────────────── */

export const REPORT_DIR = ['runs', 'eval-run'] as const;

/**
 * The **approved** rubric baseline, and the reason it does not live next to the
 * report it is a copy of.
 *
 * `runs/` is in `.gitignore` — correctly, it is regenerable build output. But
 * that makes `runs/eval-run/report.json` a baseline that cannot survive a clone,
 * a cleaned working tree, or a second machine, and §13's whole claim is
 * *"re-run after every meaningful change … without this you cannot tell whether
 * a change helped, and quality degrades silently over weeks"*. A reference that
 * evaporates cannot answer that over weeks.
 *
 * So the baseline is tracked, exactly like `test/golden/`, and for the same
 * reason: both pin a blessed answer that a later run is measured against. The
 * two halves of §13's QA story are then symmetric — goldens pin pixels, this
 * pins rubric verdicts — and both are promoted by a deliberate act
 * (`--approve` there, `--approve-baseline` here) rather than by whichever run
 * happened last.
 *
 * Only the diffable body is stored. `run-meta.json` is deliberately not copied:
 * wall-clock timings from the machine that approved it are not a fact about any
 * later run, and committing them would put a guaranteed diff in a tracked file.
 */
export const BASELINE_PATH = ['test', 'eval', 'report.baseline.json'] as const;

/**
 * Where the approved baseline for one adapter set lives.
 *
 * Same reasoning as `setGoldenProvider` in `src/qa/golden.ts`: a rubric scored
 * over mock colour cards and one scored over real footage are answers to
 * different questions, and letting them share a file means approving either one
 * destroys the other. `mock` keeps the path it has always had — the file is in
 * git and moving it would be a pointless diff — and every other provider gets a
 * suffixed sibling.
 */
export function baselinePath(adapters: string): string {
  return adapters === 'mock'
    ? fromRoot(...BASELINE_PATH)
    : fromRoot('test', 'eval', `report.baseline.@${adapters}.json`);
}

/** Provenance for an approved baseline. Mirrors the golden manifest's header. */
export interface BaselineProvenance {
  approvedAt: string;
  approvedBy: string;
  approvedWith: string;
  hyperframes: string;
  node: string;
  platform: string;
}

export type BaselineKind = 'explicit' | 'approved' | 'last-run';

export interface BaselineChoice {
  report: RubricReport | null;
  path: string;
  kind: BaselineKind;
  provenance: BaselineProvenance | null;
}

/**
 * Picks what this run is compared against, in order of how deliberate the
 * choice was: an explicit `--against`, then the approved baseline, then merely
 * the last local run.
 *
 * An explicit path that does not exist **throws** rather than falling through.
 * Asking for a specific comparison and silently getting a different one is the
 * failure this whole file is arranged to prevent.
 */
export function resolveBaseline(explicit: string | null, adapters = 'mock'): BaselineChoice {
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (!fs.existsSync(resolved)) {
      throw new Error(
        `--against ${explicit} does not exist.\n` +
        'Refusing to fall back to another baseline: a diff against a file you did not ask for ' +
        'is worse than no diff, because it looks like the one you did.',
      );
    }
    return { report: readReport(resolved), path: resolved, kind: 'explicit', provenance: null };
  }

  const approved = baselinePath(adapters);
  if (fs.existsSync(approved)) {
    const parsed = JSON.parse(fs.readFileSync(approved, 'utf-8')) as { baseline?: BaselineProvenance };
    /*
     * `baseline` is provenance about the approval, not a scored field. It is
     * dropped before the diff so it can never register as a rubric change.
     */
    const { baseline, ...body } = parsed as { baseline?: BaselineProvenance } & Record<string, unknown>;
    void baseline;
    return {
      report: readReport(approved, body),
      path: approved,
      kind: 'approved',
      provenance: parsed.baseline ?? null,
    };
  }

  const lastRun = fromRoot(...REPORT_DIR, 'report.json');
  if (fs.existsSync(lastRun)) {
    return { report: readReport(lastRun), path: lastRun, kind: 'last-run', provenance: null };
  }

  return { report: null, path: approved, kind: 'approved', provenance: null };
}

/**
 * Promotes a report to the approved baseline.
 *
 * Never implied by a normal run, for the same reason `--approve` is never
 * implied in `scripts/golden.ts`: a baseline that updates itself every run can
 * only ever report "no change", which is the silent degradation §13 exists to
 * catch.
 */
export function approveBaseline(
  report: RubricReport,
  provenance: BaselineProvenance,
  adapters = 'mock',
): string {
  const file = baselinePath(adapters);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ ...report, baseline: provenance }, null, 2)}\n`, 'utf-8');
  return file;
}

export function writeReport(report: RubricReport, meta: RunMeta): { reportPath: string; metaPath: string } {
  const dir = fromRoot(...REPORT_DIR);
  fs.mkdirSync(dir, { recursive: true });

  const reportPath = path.join(dir, 'report.json');
  const metaPath = path.join(dir, 'run-meta.json');
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf-8');
  fs.writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf-8');
  return { reportPath, metaPath };
}

/**
 * @param body Already-parsed contents, when the caller had to inspect the file
 *   first. Keeps the schema check in one place instead of two.
 */
export function readReport(file: string, body?: unknown): RubricReport {
  const parsed = (body ?? JSON.parse(fs.readFileSync(file, 'utf-8'))) as Partial<RubricReport>;
  if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.cases)) {
    throw new Error(
      `${file} is not a rubric report of schemaVersion 1. ` +
      'Diffing against a foreign or older file would compare fields that do not mean the same thing.',
    );
  }
  return parsed as RubricReport;
}

/**
 * Strips the repo root out of a message.
 *
 * Tool stderr routinely carries absolute paths, and one of those in the compared
 * body would make the report machine-specific — the thing this file exists to
 * avoid.
 */
export function scrubPaths(message: string): string {
  const root = fromRoot('.').replace(/[\\/]+$/, '');
  return message
    .split(root)
    .join('<project>')
    .split(root.split(path.sep).join('/'))
    .join('<project>');
}

/* ─────────────── console ─────────────── */

const pad = (value: string, width: number): string => value.padEnd(width);

/** The rubric table: one row per prompt, one column per §13 criterion. */
export function renderTable(report: RubricReport): string[] {
  const lines: string[] = [];
  const idWidth = Math.max(6, ...report.cases.map(c => c.id.length));
  const styleWidth = Math.max(6, ...report.cases.map(c => c.style.length));

  lines.push(
    `  ${pad('prompt', idWidth)}  ${pad('style', styleWidth)}  ${CRITERIA.map(c => c.code.padEnd(5)).join('')}`,
  );
  lines.push(`  ${'─'.repeat(idWidth + styleWidth + 4 + CRITERIA.length * 5)}`);

  for (const testCase of report.cases) {
    const cells = CRITERIA.map(criterion => {
      const score = testCase.scores.find(s => s.id === criterion.id);
      return (score ? VERDICT_GLYPH[score.verdict] : '?').padEnd(5);
    }).join('');
    lines.push(`  ${pad(testCase.id, idWidth)}  ${pad(testCase.style, styleWidth)}  ${cells}`);
  }

  lines.push('');
  lines.push(`  ${CRITERIA.map(c => `${c.code} ${c.label}`).join(' · ')}`);
  lines.push('  ok pass · FAIL measured and outside threshold · n/a does not apply · -- not measured');
  lines.push('  ?  awaiting human review · ?! reviewed, but the cut has changed since');
  return lines;
}

/** Every non-pass cell, with the numbers that produced it. */
export function renderDetail(report: RubricReport): string[] {
  const lines: string[] = [];

  for (const testCase of report.cases) {
    const interesting = testCase.scores.filter(s => s.verdict !== 'pass' && s.verdict !== 'n/a');
    if (interesting.length === 0 && testCase.problems.length === 0) continue;

    lines.push(`  ${testCase.id}`);
    for (const problem of testCase.problems) lines.push(`    ! ${problem}`);
    for (const score of interesting) {
      const criterion = CRITERIA.find(c => c.id === score.id)!;
      const numbers = Object.entries(score.measures)
        .filter(([, v]) => v !== null && v !== '')
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(' ');
      lines.push(`    ${VERDICT_GLYPH[score.verdict].padEnd(4)} ${criterion.label.padEnd(20)} ${numbers}`);
      if (score.evidence.length > 0) lines.push(`         via ${score.evidence.join(', ')}`);
      if (score.note) lines.push(`         ${score.note}`);
    }
    lines.push('');
  }
  return lines;
}

/* ─────────────── diff ─────────────── */

export interface ReportDiff {
  verdictChanges: Array<{ caseId: string; criterion: CriterionId; from: Verdict; to: Verdict }>;
  measureChanges: Array<{ caseId: string; criterion: CriterionId; key: string; from: number; to: number }>;
  addedCases: string[];
  removedCases: string[];
  rubricChanged: boolean;
  fidelityChanged: boolean;
}

/**
 * What moved between two reports.
 *
 * A verdict flip is the headline, but the numbers matter more: an on-beat ratio
 * sliding 67% -> 61% is still a pass and is still the thing to look at.
 */
export function diffReports(before: RubricReport, after: RubricReport): ReportDiff {
  const diff: ReportDiff = {
    verdictChanges: [],
    measureChanges: [],
    addedCases: [],
    removedCases: [],
    rubricChanged: before.rubricVersion !== after.rubricVersion,
    fidelityChanged: JSON.stringify(before.fidelity) !== JSON.stringify(after.fidelity),
  };

  const beforeById = new Map(before.cases.map(c => [c.id, c]));
  const afterById = new Map(after.cases.map(c => [c.id, c]));

  for (const id of afterById.keys()) if (!beforeById.has(id)) diff.addedCases.push(id);
  for (const id of beforeById.keys()) if (!afterById.has(id)) diff.removedCases.push(id);

  for (const afterCase of after.cases) {
    const beforeCase = beforeById.get(afterCase.id);
    if (!beforeCase) continue;

    for (const criterion of CRITERIA) {
      const a = beforeCase.scores.find(s => s.id === criterion.id);
      const b = afterCase.scores.find(s => s.id === criterion.id);
      if (!a || !b) continue;

      if (a.verdict !== b.verdict) {
        diff.verdictChanges.push({
          caseId: afterCase.id,
          criterion: criterion.id,
          from: a.verdict,
          to: b.verdict,
        });
      }
      for (const [key, value] of Object.entries(b.measures)) {
        const previous = a.measures[key];
        if (typeof value === 'number' && typeof previous === 'number' && value !== previous) {
          diff.measureChanges.push({
            caseId: afterCase.id,
            criterion: criterion.id,
            key,
            from: previous,
            to: value,
          });
        }
      }
    }
  }
  return diff;
}

export function renderDiff(diff: ReportDiff): string[] {
  const lines: string[] = [];

  if (diff.rubricChanged) {
    lines.push('  ! the rubric version changed between these two reports; they are not strictly comparable');
  }
  if (diff.fidelityChanged) {
    lines.push('  ! the two runs collected different evidence (fidelity flags differ)');
  }
  for (const id of diff.addedCases) lines.push(`  + case ${id}`);
  for (const id of diff.removedCases) lines.push(`  - case ${id}`);

  for (const change of diff.verdictChanges) {
    const worse = change.to === 'fail' || (change.from === 'pass' && change.to !== 'pass');
    lines.push(
      `  ${worse ? '↓' : '↑'} ${change.caseId} ${change.criterion}: ${change.from} -> ${change.to}`,
    );
  }
  for (const change of diff.measureChanges) {
    lines.push(
      `    ~ ${change.caseId} ${change.criterion}.${change.key}: ${change.from} -> ${change.to}`,
    );
  }
  if (lines.length === 0) lines.push('  no change');
  return lines;
}
