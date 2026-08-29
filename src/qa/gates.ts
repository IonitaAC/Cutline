/**
 * The three HyperFrames gates — implementation plan §13, wired into the pipeline
 * "before any render".
 *
 * ## Why one command and not three
 *
 * §13 names three commands:
 *
 *   hyperframes lint       missing composition IDs, overlapping tracks, unregistered timelines
 *   hyperframes validate   JS errors, missing assets, WCAG contrast audit
 *   hyperframes inspect    overflow, off-frame elements, occluded text
 *
 * `hyperframes check` runs all three in **one browser session** and reports them
 * as separate stages, so nothing is lost by calling it once. Measured on this
 * machine against `runs/trailer-ro` v10, warm:
 *
 *   lint      2.6s      (static, no browser)
 *   validate  9.1s
 *   inspect   9.0s
 *   ────────  20.7s
 *   check     9.0s
 *
 * Three separate invocations pay the Chrome launch and the composition compile
 * three times for the same answer. The stage names below map back onto the three
 * §13 gates so a report still says which gate failed:
 *
 *   check.lint                  → hyperframes lint
 *   check.runtime + .contrast   → hyperframes validate
 *   check.layout  + .motion     → hyperframes inspect
 *
 * ## Contract
 *
 * `error` blocks, `warn` reports and continues — the same contract as the local
 * linter in `src/lint/`, and for the same reason: a rule says *what* is wrong, and
 * only the severity says whether it is worth stopping a build for.
 *
 * A gate that cannot run **throws**. It is never a pass. See
 * `HyperframesUnavailableError` in `src/render/hyperframes-cli.ts`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { HYPERFRAMES_VERSION, runHyperframesJson } from '../render/hyperframes-cli.js';
import { fromRoot } from '../util/paths.js';
import { parseOrThrow } from '../util/zod.js';

/* ─────────────── the shape hyperframes check --json returns ─────────────── */

/**
 * Loose on purpose: HyperFrames adds fields between patch releases and this must
 * not break on one. The fields named here are the ones the gate *decides* on, so
 * they are required — a release that removed `errorCount` would make every gate
 * silently pass, which is the failure mode this schema exists to prevent.
 */
const StageResult = z.looseObject({
  ok: z.boolean(),
  errorCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  infoCount: z.number().int().nonnegative(),
  findings: z.array(
    z.looseObject({
      code: z.string(),
      severity: z.string(),
      message: z.string(),
      selector: z.string().optional(),
      time: z.number().optional(),
    }),
  ).default([]),
  /**
   * Timeline positions the stage sampled. Present on `layout` and `contrast`.
   *
   * This is how a stage that never ran is told apart from a stage that ran and
   * found nothing — see `browserStagesRan` below. Both report `0E/0W`.
   *
   * `motion` spells the same field as a plain count, so the union is HyperFrames'
   * shape and not a convenience.
   */
  samples: z.union([z.array(z.number()), z.number()]).optional(),
  /** Present on `motion` and `contrast`: whether the pass was switched on at all. */
  enabled: z.boolean().optional(),
});

const CheckDocument = z.looseObject({
  ok: z.boolean(),
  lint: StageResult,
  runtime: StageResult,
  layout: StageResult,
  motion: StageResult,
  contrast: StageResult,
  _meta: z.looseObject({ version: z.string() }).optional(),
});

/* ─────────────── result ─────────────── */

export type GateName = 'lint' | 'validate' | 'inspect';

export interface GateFinding {
  /** Which §13 gate this came from. */
  gate: GateName;
  /** The `check` stage, kept because it is finer than the gate name. */
  stage: 'lint' | 'runtime' | 'layout' | 'motion' | 'contrast';
  code: string;
  severity: 'error' | 'warning' | 'info' | string;
  message: string;
  selector?: string;
  /** Timeline position the finding was observed at, when the stage samples time. */
  timeSec?: number;
}

export interface GateStageSummary {
  gate: GateName;
  errors: number;
  warnings: number;
  infos: number;
  /**
   * Whether the stage actually executed.
   *
   * `hyperframes check` stops before opening Chrome when the static lint stage
   * already has errors, and the stages that never ran are still serialised as
   * `0E/0W/ok:true`. Reporting that as a pass would be the exact failure this
   * whole gate exists to prevent, one level down.
   */
  ran: boolean;
}

export interface GateResult {
  /** True when no stage reported an error. Warnings do not clear this flag. */
  ok: boolean;
  skipped: false;
  errors: number;
  warnings: number;
  infos: number;
  stages: Record<'lint' | 'runtime' | 'layout' | 'motion' | 'contrast', GateStageSummary>;
  findings: GateFinding[];
  durationMs: number;
  hyperframesVersion: string;
  /** The untouched `check --json` document, for the report file. */
  raw: unknown;
}

export interface SkippedGateResult {
  ok: true;
  skipped: true;
  reason: string;
  durationMs: 0;
  hyperframesVersion: string;
}

const GATE_OF_STAGE: Record<'lint' | 'runtime' | 'layout' | 'motion' | 'contrast', GateName> = {
  lint: 'lint',
  runtime: 'validate',
  contrast: 'validate',
  layout: 'inspect',
  motion: 'inspect',
};

/* ─────────────── run ─────────────── */

export interface RunGatesOptions {
  /** Project directory to check. Defaults to the repo root, where index.html lives. */
  cwd?: string;
  /** Ms before the whole gate is considered hung. Chrome plus compile is ~9s warm, ~16s cold. */
  timeoutMs?: number;
}

/**
 * Runs the three gates and returns what they found.
 *
 * Does not decide anything: the caller owns the "errors block, warnings continue"
 * policy, because `build-video` downgrades it under a flag and other callers may
 * not want to.
 */
export function runHyperframesGates(options: RunGatesOptions = {}): GateResult {
  const started = Date.now();

  const { json, status } = runHyperframesJson(['check', '--json'], {
    cwd: options.cwd ?? fromRoot('.'),
    timeoutMs: options.timeoutMs ?? 180_000,
  });

  const doc = parseOrThrow(CheckDocument, json, `hyperframes check --json (exit ${status})`);

  const reported = doc._meta?.version;
  if (reported && reported !== HYPERFRAMES_VERSION) {
    // Not fatal — but goldens and render output are both pinned to a version, so
    // a silent drift here would invalidate them without anything saying so.
    throw new Error(
      `hyperframes check reported version ${reported} but this project pins ${HYPERFRAMES_VERSION}.\n` +
      `Golden frames and render output are both version-bound, so the mismatch is not ignorable.\n` +
      `Update the pin in package.json, src/render/render.ts and src/render/hyperframes-cli.ts together.`,
    );
  }

  const stageNames = ['lint', 'runtime', 'layout', 'motion', 'contrast'] as const;
  const findings: GateFinding[] = [];
  const stages = {} as GateResult['stages'];
  let errors = 0;
  let warnings = 0;
  let infos = 0;

  // The browser stages share one Chrome session, so they ran or did not run
  // together. `samples` is the evidence: an empty list means no timeline position
  // was ever visited.
  const sampleCount = (s: z.infer<typeof StageResult>): number =>
    Array.isArray(s.samples) ? s.samples.length : (s.samples ?? 0);
  const browserStagesRan = sampleCount(doc.layout) > 0 || sampleCount(doc.contrast) > 0;

  const ranByStage: Record<(typeof stageNames)[number], boolean> = {
    lint: true, // static; always runs first
    runtime: browserStagesRan,
    layout: browserStagesRan,
    contrast: browserStagesRan && (doc.contrast.enabled ?? true),
    motion: browserStagesRan && (doc.motion.enabled ?? false),
  };

  for (const stage of stageNames) {
    const s = doc[stage];
    stages[stage] = {
      gate: GATE_OF_STAGE[stage],
      errors: s.errorCount,
      warnings: s.warningCount,
      infos: s.infoCount,
      ran: ranByStage[stage],
    };
    errors += s.errorCount;
    warnings += s.warningCount;
    infos += s.infoCount;

    for (const f of s.findings) {
      findings.push({
        gate: GATE_OF_STAGE[stage],
        stage,
        code: f.code,
        severity: f.severity,
        message: f.message,
        ...(f.selector !== undefined ? { selector: f.selector } : {}),
        ...(f.time !== undefined ? { timeSec: f.time } : {}),
      });
    }
  }

  // "No errors" is only meaningful if the checks ran. A clean lint stage with a
  // Chrome that never opened would otherwise report a green gate over an
  // unvalidated composition — the same silent-pass shape as a missing gate, and
  // it must be as loud.
  if (errors === 0 && !browserStagesRan) {
    throw new Error(
      'hyperframes check reported no errors, but its browser stages never ran:\n' +
      '  validate (runtime + contrast) and inspect (layout) sampled 0 timeline positions.\n\n' +
      'Only the static lint stage executed, so the composition has not been checked for\n' +
      'contrast failures, off-frame elements, occluded text or runtime errors. This is not\n' +
      'a pass.\n\n' +
      `Reproduce with:  npx --yes hyperframes@${HYPERFRAMES_VERSION} check\n` +
      'Most likely a Chrome launch failure — try:  npx hyperframes browser ensure',
    );
  }

  return {
    ok: errors === 0,
    skipped: false,
    errors,
    warnings,
    infos,
    stages,
    findings,
    durationMs: Date.now() - started,
    hyperframesVersion: reported ?? HYPERFRAMES_VERSION,
    raw: json,
  };
}

/* ─────────────── report ─────────────── */

/**
 * Writes `runs/<runId>/report.gates.json`, and `report.gates.v{N}.json` when a
 * version is known.
 *
 * Same two-file pattern as `src/lint/runner.ts`: the unversioned name is what a
 * human looks at, the versioned one is the durable record a recompose cannot
 * overwrite. A skipped gate is written too — a run directory that renders without
 * gates must say so on disk, not only on a terminal that has scrolled away.
 */
export function writeGateReport(
  runId: string,
  version: number | undefined,
  result: GateResult | SkippedGateResult,
): string {
  const dir = fromRoot('runs', runId);
  fs.mkdirSync(dir, { recursive: true });

  const body = `${JSON.stringify(
    {
      runId,
      ...(version !== undefined ? { version } : {}),
      checkedAt: new Date().toISOString(),
      gates: ['lint', 'validate', 'inspect'],
      ...result,
    },
    null,
    2,
  )}\n`;

  const file = path.join(dir, 'report.gates.json');
  fs.writeFileSync(file, body, 'utf-8');
  if (version !== undefined) {
    fs.writeFileSync(path.join(dir, `report.gates.v${version}.json`), body, 'utf-8');
  }
  return file;
}

/* ─────────────── formatting ─────────────── */

export function summariseGates(result: GateResult): string {
  const perGate = (['lint', 'validate', 'inspect'] as const).map(gate => {
    const stages = (Object.keys(result.stages) as (keyof GateResult['stages'])[])
      .filter(s => result.stages[s].gate === gate);
    if (!stages.some(s => result.stages[s].ran)) return `${gate} not run`;
    const e = stages.reduce((n, s) => n + result.stages[s].errors, 0);
    const w = stages.reduce((n, s) => n + result.stages[s].warnings, 0);
    return `${gate} ${e}E/${w}W`;
  });

  const skipped = (['lint', 'validate', 'inspect'] as const).filter(gate =>
    !(Object.keys(result.stages) as (keyof GateResult['stages'])[])
      .filter(s => result.stages[s].gate === gate)
      .some(s => result.stages[s].ran));

  const head = `gates      ${perGate.join(' · ')} · ${(result.durationMs / 1000).toFixed(1)}s`;
  if (skipped.length === 0) return head;
  return (
    `${head}\n           ${skipped.join(' and ')} did not run: hyperframes check stops before ` +
    'opening Chrome\n           once the static lint stage has errors. Fix those first, then re-run to see the rest.'
  );
}

export function formatGateFindings(result: GateResult, limit = 20): string[] {
  const order: Record<string, number> = { error: 0, warning: 1, info: 2 };
  const sorted = [...result.findings].sort(
    (a, b) => (order[a.severity] ?? 3) - (order[b.severity] ?? 3),
  );
  const lines = sorted.slice(0, limit).map(f => {
    const mark = f.severity === 'error' ? '✗' : f.severity === 'warning' ? '⚠' : '·';
    const at = f.timeSec !== undefined ? ` @${f.timeSec.toFixed(2)}s` : '';
    const sel = f.selector ? ` ${f.selector}` : '';
    return `  ${mark} [${f.gate}] ${f.code}${at}${sel}\n      ${f.message}`;
  });
  if (sorted.length > limit) lines.push(`  … and ${sorted.length - limit} more`);
  return lines;
}
