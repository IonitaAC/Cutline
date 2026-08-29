/**
 * Lint runner — implementation plan §10.
 *
 * "`error` blocks the render unless `--force`. `warn` prints and continues.
 * Every finding goes into `runs/<runId>/report.json` with rule ID, scene ID,
 * and the values that triggered it. Autofixes are logged as diffs, never
 * applied silently."
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { rulesForPhase } from './rules.js';
import type { Finding, LintContext, LintReport, Phase } from './types.js';
import { fromRoot } from '../util/paths.js';

export interface RunLintOptions {
  runId: string;
  /** Apply autofixes where a rule offers one. Every fix is recorded. */
  autofix?: boolean;
  /** Write runs/<runId>/report.<phase>.json. */
  write?: boolean;
  /**
   * Storyboard version this lint belongs to. When given, the report is *also*
   * written as `report.<phase>.v{N}.json`.
   *
   * A run directory holds many versions and the unversioned name is a single
   * slot, so v2's report was destroyed the moment v3 composed — the reports
   * became useless for exactly the history the edit loop exists to keep. The
   * unversioned copy is still written so anything already reading that name
   * keeps working; the versioned one is the durable record.
   */
  version?: number;
}

export interface LintOutcome {
  report: LintReport;
  /** True when at least one error survived autofixing. */
  blocked: boolean;
}

export function runLint(ctx: LintContext, options: RunLintOptions): LintOutcome {
  const rules = rulesForPhase(ctx.phase);
  const findings: Finding[] = [];
  const fixes: string[] = [];

  for (const rule of rules) {
    for (const finding of rule.check(ctx)) {
      if (options.autofix && rule.autofix) {
        const diff = rule.autofix(ctx, finding);
        if (diff) {
          fixes.push(`[${rule.id}] ${diff}`);
          findings.push({ ...finding, severity: 'info', fixed: diff });
          continue;
        }
      }
      findings.push(finding);
    }
  }

  // Re-check after fixing: an autofix can resolve a finding another rule
  // reported, and a report listing an error that no longer exists is worse
  // than no report.
  if (options.autofix && fixes.length > 0) {
    const remaining: Finding[] = [];
    for (const rule of rules) remaining.push(...rule.check(ctx));

    const stillFailing = new Set(remaining.map(f => `${f.ruleId}:${f.sceneId ?? ''}`));
    for (const finding of findings) {
      if (finding.fixed && stillFailing.has(`${finding.ruleId}:${finding.sceneId ?? ''}`)) {
        finding.severity = 'warn';
        finding.message = `${finding.message} (autofix applied but the rule still fails)`;
      }
    }
  }

  const counts = { error: 0, warn: 0, info: 0 };
  for (const finding of findings) counts[finding.severity] += 1;

  const report: LintReport = {
    runId: options.runId,
    phase: ctx.phase,
    ...(options.version !== undefined ? { version: options.version } : {}),
    generatedAt: new Date().toISOString(),
    counts,
    findings,
    fixes,
  };

  if (options.write !== false) {
    const dir = fromRoot('runs', options.runId);
    mkdirSync(dir, { recursive: true });
    const body = `${JSON.stringify(report, null, 2)}\n`;

    // Unversioned first, so a caller that knows nothing about versions still gets
    // the same file it always got.
    writeFileSync(path.join(dir, `report.${ctx.phase}.json`), body, 'utf-8');
    if (options.version !== undefined) {
      writeFileSync(path.join(dir, `report.${ctx.phase}.v${options.version}.json`), body, 'utf-8');
    }
  }

  return { report, blocked: counts.error > 0 };
}

/**
 * Write a report for findings that were produced somewhere other than `runLint`.
 *
 * The `edl` phase runs inside `repair()`, not through the runner: repair calls
 * the rules itself, in a loop, because it has to re-ask after every nudge. So
 * its findings never passed through the code above and were never written down —
 * they surfaced as warnings on stdout and then vanished.
 *
 * That is the one thing §10 does not permit: "Every finding goes into
 * `runs/<runId>/report.json` with rule ID, scene ID, and the values that
 * triggered it." A rule nobody can see the output of is a rule nobody can trust,
 * and twelve of them were in that state.
 *
 * Same file shape as every other phase, so `report.edl.json` diffs against its
 * siblings and any tool that reads one reads all of them.
 */
export function writeFindingsReport(
  phase: Phase,
  findings: Finding[],
  options: RunLintOptions & { fixes?: string[] },
): LintReport {
  const counts = { error: 0, warn: 0, info: 0 };
  for (const finding of findings) counts[finding.severity] += 1;

  const report: LintReport = {
    runId: options.runId,
    phase,
    ...(options.version !== undefined ? { version: options.version } : {}),
    generatedAt: new Date().toISOString(),
    counts,
    findings,
    fixes: options.fixes ?? [],
  };

  if (options.write !== false) {
    const dir = fromRoot('runs', options.runId);
    mkdirSync(dir, { recursive: true });
    const body = `${JSON.stringify(report, null, 2)}\n`;
    writeFileSync(path.join(dir, `report.${phase}.json`), body, 'utf-8');
    if (options.version !== undefined) {
      writeFileSync(path.join(dir, `report.${phase}.v${options.version}.json`), body, 'utf-8');
    }
  }
  return report;
}

const ICON: Record<Finding['severity'], string> = { error: '✗', warn: '⚠', info: 'ℹ' };

/** One line per finding, ordered so errors are read first. */
export function formatFindings(report: LintReport): string[] {
  const order: Record<Finding['severity'], number> = { error: 0, warn: 1, info: 2 };
  const sorted = [...report.findings].sort((a, b) => order[a.severity] - order[b.severity]);

  return sorted.map(f => {
    const where = f.sceneId ? ` ${f.sceneId}` : '';
    return `  ${ICON[f.severity]} ${f.ruleId}${where}: ${f.message}`;
  });
}

export function summarise(phase: Phase, report: LintReport): string {
  const { error, warn, info } = report.counts;
  return `${phase}: ${error} error(s), ${warn} warning(s), ${info} fixed/info`;
}
