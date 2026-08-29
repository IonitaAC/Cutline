/**
 * The two §13 criteria that only a browser can answer: "no overflow" and the
 * contrast half of "text legible".
 *
 * §13 lists three free gates from HyperFrames — `lint`, `validate`, `inspect`.
 * `check` runs all of them in one browser session, which is the only reason
 * scoring ten prompts is affordable: one Chrome launch per case rather than
 * three (~9s each on this machine).
 *
 * **Each case gets its own project directory.** `hyperframes check [DIR]` takes
 * a project root, so `runs/eval-run/<case>/` becomes a throwaway HyperFrames
 * project holding that case's `index.html`. The obvious alternative — write the
 * project-root `index.html` ten times and check it in place — would trash
 * whatever composition is currently on disk, break the `composed.json` binding
 * that Phase 5 added to stop picture and sound drifting apart, and race any
 * other process composing at the same time. An eval runner must not be able to
 * damage the working tree it is measuring.
 *
 * `assets/` is linked rather than copied: the composed HTML references
 * `assets/cache/<sha>.mp4` relative to the project root, and copying 353 cache
 * entries per case is absurd. A directory junction on Windows needs no
 * privileges; elsewhere it is a plain directory symlink.
 *
 * **Sampled at every scene's midpoint, not at fixed intervals.** The default is
 * nine evenly spaced layout samples and five contrast samples, which lands
 * wherever it lands — and on the first full run that was 0.55s into a 2.77s
 * outro, while the CTA was 10% of the way through its 0.45s fade-in. HyperFrames
 * duly reported 1.72:1 against WCAG's 3:1 and the rubric duly failed two cases
 * for it. That is a false positive: a fade caught mid-fade is not an
 * accessibility defect, and a rubric that reports one teaches its reader to
 * ignore it. Passing `--at <scene midpoints>` asks the question the criterion
 * actually means — *is the finished frame legible* — and as a side effect raises
 * layout coverage from nine arbitrary instants to every scene.
 *
 * Note what that does and does not cover. It is steady state only: text that
 * overflows solely during a 0.3s cross-dissolve passes. `--at-transitions`
 * answers that separate question, at the cost of a sample per tween boundary,
 * and is the obvious next dial to turn if seam artefacts ever matter. Contrast
 * is capped at five samples by HyperFrames regardless of how many timestamps it
 * is given, so the contrast pass covers at most five scenes — the report records
 * the sample count so that coverage is visible rather than assumed.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fromRoot } from '../util/paths.js';
import type { BrowserEvidence } from './rubric.js';

/** Shape of `hyperframes check --json`, narrowed to what the rubric reads. */
interface CheckSection {
  ok?: boolean;
  errorCount?: number;
  warningCount?: number;
  infoCount?: number;
  findings?: Array<{ code?: string; severity?: string }>;
  samples?: number[] | number;
  checked?: number;
  passed?: number;
  enabled?: boolean;
}
interface CheckJson {
  ok?: boolean;
  lint?: CheckSection;
  runtime?: CheckSection;
  layout?: CheckSection;
  contrast?: CheckSection;
}

/**
 * The pinned HyperFrames version, read out of package.json rather than repeated
 * here. Two places claiming a version is how one of them quietly goes stale.
 */
export function hyperframesSpec(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(fromRoot('package.json'), 'utf-8')) as {
      scripts?: Record<string, string>;
    };
    for (const command of Object.values(pkg.scripts ?? {})) {
      const match = /hyperframes@[\d.]+/.exec(command);
      if (match) return match[0];
    }
  } catch {
    /* fall through */
  }
  return 'hyperframes';
}

/**
 * Turns `runs/eval-run/<case>/` into a self-contained HyperFrames project.
 *
 * Only `index.html` is written: scene fragments are deliberately not, because
 * HyperFrames scans a project for compositions and a bare fragment fails its
 * lint — the same reason Phase 1 moved fragments out of `compositions/`.
 */
export function prepareProjectDir(dir: string, html: string, projectId: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), html, 'utf-8');
  fs.writeFileSync(
    path.join(dir, 'meta.json'),
    `${JSON.stringify({ id: projectId, name: projectId }, null, 2)}\n`,
    'utf-8',
  );
  fs.copyFileSync(fromRoot('hyperframes.json'), path.join(dir, 'hyperframes.json'));

  const link = path.join(dir, 'assets');
  if (!fs.existsSync(link)) {
    // 'junction' is ignored off Windows; on Windows it is the one link type an
    // unprivileged process may create.
    fs.symlinkSync(fromRoot('assets'), link, 'junction');
  }
}

export interface BrowserCheckResult {
  evidence: BrowserEvidence | null;
  /** Non-empty when the gate could not be run at all. */
  error: string | null;
  wallMs: number;
}

const codesOf = (section: CheckSection | undefined): string[] =>
  [...new Set((section?.findings ?? []).map(f => f.code ?? 'unknown'))].sort();

const sampleCount = (section: CheckSection | undefined): number =>
  Array.isArray(section?.samples) ? section.samples.length : typeof section?.samples === 'number' ? section.samples : 0;

/**
 * Runs the gate over an already-prepared project directory.
 *
 * `projectDir` is passed relative to the repo root: the repo path contains
 * spaces on this machine and a relative argument keeps the shell out of it.
 */
export function runBrowserCheck(
  relativeProjectDir: string,
  options: { tolerancePx: number; atSec?: number[]; timeoutMs?: number },
): BrowserCheckResult {
  const started = Date.now();

  // One command string rather than an argv array: `npx` on Windows is a .cmd,
  // which Node will only launch through a shell, and passing an argv array
  // alongside `shell: true` concatenates without escaping. Every token here is
  // generated from a pinned version, a run id and a list of numbers, so a single
  // string is both safe and honest about what actually runs.
  const at = options.atSec && options.atSec.length > 0
    ? ` --at ${options.atSec.map(t => t.toFixed(3)).join(',')}`
    : '';
  const command =
    `npx --yes ${hyperframesSpec()} check --json ` +
    `--tolerance ${options.tolerancePx}${at} ${relativeProjectDir}`;

  const result = spawnSync(command, {
    cwd: fromRoot('.'),
    encoding: 'utf-8',
    shell: true,
    maxBuffer: 1 << 26,
    timeout: options.timeoutMs ?? 300_000,
  });
  const wallMs = Date.now() - started;

  if (result.error) {
    return { evidence: null, error: `hyperframes check could not start: ${result.error.message}`, wallMs };
  }

  const stdout = result.stdout ?? '';
  const start = stdout.indexOf('{');
  const end = stdout.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return {
      evidence: null,
      error: `hyperframes check produced no JSON (exit ${result.status ?? '?'}): ${(result.stderr ?? '').slice(-400).trim()}`,
      wallMs,
    };
  }

  let parsed: CheckJson;
  try {
    parsed = JSON.parse(stdout.slice(start, end + 1)) as CheckJson;
  } catch (error) {
    return { evidence: null, error: `hyperframes check JSON did not parse: ${(error as Error).message}`, wallMs };
  }

  // Only counts and codes cross this boundary. The raw findings carry
  // `sourceFile` absolute paths, which must never reach a report that is read
  // as a diff.
  //
  // `ran` is not decoration. `hyperframes check` stops before it opens Chrome
  // when the static lint stage already has errors, and the stages that never
  // executed are still serialised as `errorCount: 0, warningCount: 0, ok: true`
  // — indistinguishable from a clean pass unless you look at whether anything
  // was sampled. Reporting that as "no overflow" would be the same false pass
  // the whole rubric is built to refuse, one level down.
  const layoutSamples = sampleCount(parsed.layout);
  const contrastSamples = sampleCount(parsed.contrast);

  return {
    evidence: {
      layoutErrors: parsed.layout?.errorCount ?? 0,
      layoutWarnings: parsed.layout?.warningCount ?? 0,
      layoutCodes: codesOf(parsed.layout),
      layoutSamples,
      layoutRan: layoutSamples > 0,
      contrastEnabled: parsed.contrast?.enabled ?? false,
      contrastChecked: parsed.contrast?.checked ?? 0,
      contrastPassed: parsed.contrast?.passed ?? 0,
      contrastSamples,
      contrastRan: (parsed.contrast?.enabled ?? false) && contrastSamples > 0,
      contrastCodes: codesOf(parsed.contrast),
      compositionLintErrors: parsed.lint?.errorCount ?? 0,
      compositionLintWarnings: parsed.lint?.warningCount ?? 0,
      compositionLintCodes: codesOf(parsed.lint),
      runtimeErrors: parsed.runtime?.errorCount ?? 0,
      runtimeCodes: codesOf(parsed.runtime),
    },
    error: null,
    wallMs,
  };
}
