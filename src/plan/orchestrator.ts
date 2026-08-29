/**
 * LLM orchestrator — implementation plan §2 step [1], §4 and §15 Phase 4.
 *
 * §4's call contract, in full: "validate against `StoryboardDraft`. On failure,
 * return the flattened Zod error to the model and retry, maximum two attempts,
 * then fail loudly. Never render unvalidated model output. Log every rejected
 * draft; the rejection patterns tell you what to fix in the prompt."
 *
 * This file is the whole of that, and it sits **above** the `Planner` interface
 * on purpose. Nothing below is provider-specific: swap `mockPlanner` for a real
 * adapter and the validation, the retry loop and the gate behave identically,
 * which is the only way the mock can be evidence about the real integration.
 *
 * A candidate has to clear three gates, in this order, because they get more
 * expensive as they go:
 *
 *   1. **schema** — Zod. Cheap, and the only one that can reject malformed JSON.
 *   2. **contract** — `meta` must repeat the run parameters. A model that
 *      quietly plans 45 seconds when it was asked for 30 produces a draft that
 *      validates, lints clean, and lands on the wrong duration after retime,
 *      where the cause is no longer visible.
 *   3. **lint, pre-generation** — the existing Phase 3 rule set, run before a
 *      single credit could be spent (§3 step [2]). This is the gate the handoff
 *      calls the safety net for exactly this phase: a structurally wrong draft
 *      from a model is stopped before generation, not after.
 *
 * Failing any gate produces correction context — the errors, plus the rejected
 * candidate itself — which is fed back on the next attempt. Failing all attempts
 * throws; nothing downstream ever sees an unvalidated draft.
 */
import { StoryboardDraft } from '../schema/storyboard.js';
import type { StyleProfile } from '../schema/style.js';
import { runLint } from '../lint/runner.js';
import type { Finding, LintReport } from '../lint/types.js';
import { zodIssueLines } from '../util/zod.js';
import { buildConstraints } from './constraints.js';
import { buildPromptBundle } from './prompts/assemble.js';
import type { FewShotExample } from './fewshot/index.js';
import {
  DEFAULT_PLAN_OPTIONS,
  type Correction,
  type PlanConstraints,
  type PlanOptions,
  type PlanRequest,
  type Planner,
  type RejectionStage,
} from './types.js';

export interface PlanAttempt {
  /** 1-based. */
  attempt: number;
  accepted: boolean;
  /** Which gate rejected it. Undefined when accepted. */
  stage?: RejectionStage;
  errors: string[];
  /**
   * The raw candidate, kept even when accepted.
   *
   * §4: "Log every rejected draft; the rejection patterns tell you what to fix
   * in the prompt." Keeping the accepted one too means a run report shows the
   * before and after of a correction, which is what makes the pattern legible.
   */
  candidate: unknown;
  latencyMs: number;
  /** Free-text notes from the planner. Never parsed. */
  notes: string[];
}

export interface PlanResult {
  draft: StoryboardDraft;
  /** 1-based index of the attempt that was accepted. */
  acceptedOnAttempt: number;
  attempts: PlanAttempt[];
  /** Pre-generation lint report for the accepted draft. */
  lint: LintReport;
  constraints: PlanConstraints;
  plannerId: string;
  plannerVersion: string;
  promptKey: string;
  estimatedTokens: number;
}

/** Thrown when every attempt was rejected. Carries the full attempt log. */
export class PlanRejectedError extends Error {
  readonly attempts: PlanAttempt[];

  constructor(request: PlanRequest, attempts: PlanAttempt[]) {
    const detail = attempts
      .map(a => `  attempt ${a.attempt} (${a.stage}):\n${a.errors.map(e => `    - ${e}`).join('\n')}`)
      .join('\n');
    super(
      `No valid StoryboardDraft after ${attempts.length} attempt(s) for "${truncate(request.prompt, 60)}".\n` +
      `${detail}\n` +
      '  Nothing was generated, so nothing was spent.',
    );
    this.name = 'PlanRejectedError';
    this.attempts = attempts;
  }
}

export interface PlanStoryboardOptions extends Partial<PlanOptions> {
  planner: Planner;
  style: StyleProfile;
  /** Used for the lint report's `runId` field. No files are written here. */
  runId: string;
  /** Override the few-shot corpus. Defaults to `fewshot/index.ts`. */
  fewShot?: FewShotExample[];
}

export async function planStoryboard(
  request: PlanRequest,
  options: PlanStoryboardOptions,
): Promise<PlanResult> {
  const settings: PlanOptions = { ...DEFAULT_PLAN_OPTIONS, ...options };
  const { planner, style, runId } = options;

  if (style.id !== request.styleProfile) {
    throw new Error(
      `Style profile mismatch: request asks for "${request.styleProfile}" but "${style.id}" was loaded.`,
    );
  }

  const constraints = buildConstraints(request, style);
  const corrections: Correction[] = [];
  const attempts: PlanAttempt[] = [];

  for (let attempt = 1; attempt <= settings.maxAttempts; attempt++) {
    const bundle = buildPromptBundle(request, constraints, {
      attempt,
      corrections,
      ...(options.fewShot ? { fewShot: options.fewShot } : {}),
    });

    const candidate = await planner.plan(bundle);
    const notes = candidate.notes ?? [];

    const reject = (stage: RejectionStage, errors: string[]): void => {
      attempts.push({
        attempt,
        accepted: false,
        stage,
        errors,
        candidate: candidate.raw,
        latencyMs: candidate.latencyMs,
        notes,
      });
      corrections.push({ attempt, stage, errors, candidate: candidate.raw });
    };

    /* ── gate 1: schema ── */

    const parsed = StoryboardDraft.safeParse(candidate.raw);
    if (!parsed.success) {
      reject('schema', zodIssueLines(parsed.error));
      continue;
    }
    const draft = parsed.data;

    /* ── gate 2: meta repeats the run parameters ── */

    const drift = metaDrift(draft, request);
    if (drift.length > 0) {
      reject('contract', drift);
      continue;
    }

    /* ── gate 3: pre-generation lint ── */

    // `write: false` — the orchestrator has no business writing files for an
    // attempt that may yet be rejected. The caller writes the accepted report.
    const outcome = settings.lint
      ? runLint(
          { phase: 'pre-generation', style, draft, music: null, allocation: constraints.allocation },
          { runId, autofix: settings.autofix, write: false },
        )
      : emptyReport(runId);

    if (outcome.blocked) {
      reject('lint', outcome.report.findings.filter(f => f.severity === 'error').map(findingLine));
      continue;
    }

    attempts.push({
      attempt,
      accepted: true,
      errors: [],
      candidate: candidate.raw,
      latencyMs: candidate.latencyMs,
      notes,
    });

    return {
      draft,
      acceptedOnAttempt: attempt,
      attempts,
      lint: outcome.report,
      constraints,
      plannerId: candidate.plannerId,
      plannerVersion: candidate.plannerVersion,
      promptKey: planner.promptKey(bundle),
      estimatedTokens: planner.estimateCost(bundle).tokens,
    };
  }

  throw new PlanRejectedError(request, attempts);
}

/* ─────────────── helpers ─────────────── */

/**
 * `meta` must repeat the run parameters, not reinterpret them.
 *
 * `title` is excluded: the planner is allowed to choose it, and the request only
 * overrides it when the caller passed one — which is checked here.
 */
function metaDrift(draft: StoryboardDraft, request: PlanRequest): string[] {
  const errors: string[] = [];
  const check = (field: string, got: unknown, want: unknown): void => {
    if (got !== want) {
      errors.push(`meta.${field}: got ${JSON.stringify(got)}, run parameter is ${JSON.stringify(want)}`);
    }
  };

  check('targetDurationSec', draft.meta.targetDurationSec, request.targetDurationSec);
  check('language', draft.meta.language, request.language);
  check('aspect', draft.meta.aspect, request.aspect);
  check('styleProfile', draft.meta.styleProfile, request.styleProfile);
  check('musicBedId', draft.meta.musicBedId, request.musicBedId);
  if (request.title) check('title', draft.meta.title, request.title);

  return errors;
}

const findingLine = (f: Finding): string =>
  `${f.ruleId}${f.sceneId ? ` (${f.sceneId})` : ''}: ${f.message}`;

function emptyReport(runId: string): { report: LintReport; blocked: boolean } {
  return {
    report: {
      runId,
      phase: 'pre-generation',
      generatedAt: new Date().toISOString(),
      counts: { error: 0, warn: 0, info: 0 },
      findings: [],
      fixes: [],
    },
    blocked: false,
  };
}

const truncate = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;
