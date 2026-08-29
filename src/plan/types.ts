/**
 * Planner contract — implementation plan §2 step [1] and §15 Phase 4.
 *
 * Deliberately shaped like `src/adapters/types.ts`, for the same reason that
 * file is shaped the way it is: the swap to a real provider must be a swap, not
 * a rewrite. So a planner is an object with an id, a version that participates
 * in the key, a cost estimate, and one call that takes a fully assembled prompt
 * and returns *raw* output.
 *
 * Two rules follow from that, and neither is negotiable:
 *
 *   1. `plan()` returns unvalidated JSON. Validation, the retry loop and the
 *      lint gate live in `orchestrator.ts`, above this interface, so they behave
 *      identically no matter which planner is plugged in. A planner that
 *      validated its own output would let a real provider and the mock diverge
 *      exactly where it matters.
 *   2. Everything the planner is allowed to see arrives in the `PromptBundle`.
 *      There is no second channel. The mock reads `constraints`; a real model
 *      reads `messages`; both are derived from the same request by the same
 *      code, so what the mock is tested against is what the model will be told.
 */
import type {
  AspectRatio,
  AssetKind,
  DurationPolicy,
  Language,
  TemplateId,
} from '../schema/storyboard.js';
import type { Allocation } from '../beats/allocator.js';

/* ─────────────── request ─────────────── */

/**
 * Prompt plus params. This is the entire user-facing input to the PLAN step.
 *
 * Everything here except `prompt` and `title` lands in `meta` unchanged; the
 * orchestrator checks that the planner did not quietly change any of it
 * (`stage: 'contract'`). Timing decisions are not in this list on purpose —
 * `targetDurationSec` is a target for the retime pass, not a duration the
 * planner may distribute.
 */
export interface PlanRequest {
  /** The prompt or script, in the user's own words. */
  prompt: string;
  targetDurationSec: number;
  /** Filename stem in `styles/`. */
  styleProfile: string;
  language: Language;
  aspect: AspectRatio;
  /** Id of a bed in `assets/music/`, or null for a silent bed. */
  musicBedId: string | null;
  /** Optional override for `meta.title`. Null lets the planner choose. */
  title?: string | null;
}

/* ─────────────── constraints ─────────────── */

export interface SlotConstraint {
  /** min(template manifest maxChars, profile `lint.maxTextChars`). */
  maxChars: number;
  maxLines: number;
  required: boolean;
}

export interface TemplateConstraint {
  id: TemplateId;
  durationPolicy: DurationPolicy;
  /**
   * Effective seconds after `pacing.durationRangeOverrides`. Present so the
   * planner can tell which templates are cheap and which are expensive in
   * runtime. The planner never emits seconds — `weight` is the only duration
   * signal the schema allows.
   */
  durationRangeSec: { min: number; max: number };
  slots: Record<string, SlotConstraint>;
  requires: Array<{ kind: AssetKind; count: number }>;
  optional: Array<{ kind: AssetKind; count: number }>;
  /**
   * Word ceiling for `vo` on this template at this profile, derived from the
   * effective duration range. Mirrors the `copy.vo-word-rate` lint rule.
   * 0 means this template does not carry voice-over.
   */
  maxVoWords: number;
  /**
   * Word ceiling across *all* on-screen text slots on this template, together.
   *
   * Derived from `type.minOnScreenSec`: text needs `floor + perWord × words`
   * seconds to be read, and a shot cannot outlast its template's ceiling, so
   * copy longer than this can never be legible however the retime pass lays it
   * out. HANDOFF §5 states the principle — legibility is a threshold on shot
   * duration, and legibility wins.
   *
   * This is the one constraint the pre-generation linter cannot enforce, since
   * `text.min-on-screen` runs post-retime, after generation has been paid for.
   * The planner has to not create the problem.
   */
  maxTextWords: number;
}

/**
 * Everything the linter and the schema will hold the draft to, computed once
 * from the request plus the style profile plus the template manifests.
 *
 * This exists so there is exactly one derivation of "what is legal here". The
 * prompt text is rendered from it and the mock planner reads it directly, which
 * means the constraints stated to a real model are provably the constraints the
 * mock was built against.
 */
export interface PlanConstraints {
  targetDurationSec: number;
  language: Language;
  aspect: AspectRatio;
  styleProfile: string;
  musicBedId: string | null;

  /** Scene count band. `target` is the number to aim at. */
  sceneCount: { min: number; target: number; max: number };
  /** The number `sceneCount.target` was derived from. */
  averageShotSec: number;

  /**
   * The beat allocation this plan must fill — tier, beat spans, and how many
   * shots each beat carries.
   *
   * Computed at plan time (A1), so a planner is told the *shape* of the piece
   * rather than left to invent one. It is also what makes `ContentTooThin` a
   * refusal before generation instead of a discovery after it.
   */
  allocation: Allocation;
  /** Distinct claims found in the prompt. `allocation` was sized against these. */
  claims: string[];


  maxConsecutiveSameTemplate: number;
  /**
   * Filled text slots allowed on one scene, from `lint.maxSimultaneousTextElements`.
   *
   * The second post-retime error a planner can create and the linter cannot warn
   * about before generation: a `title-card` carrying kicker, title and subtitle
   * is three elements where every shipped profile allows two.
   */
  maxTextSlotsPerScene: number;
  /** From `structure.stat-density`. 0 when the profile does not cut fast. */
  minStatPunches: number;
  maxGenerativeClips: number | null;
  /**
   * What to put behind a template that asks for no footage of its own.
   *
   * See `StyleProfile.backgroundPolicy`. The planner needs it because it is the
   * only stage that can act on it: by compose time the scene either has an asset
   * or it does not.
   */
  backgroundPolicy: 'reuse' | 'generate' | 'none';
  /** From `gen.prompt-quality`. */
  minFootagePromptWords: number;

  /**
   * The reading rate, from `type.minOnScreenSec`.
   *
   * The planner needs it because on-screen text sets a *runtime* floor, not just
   * a legibility one: a shot carrying words cannot be shorter than
   * `floor + perWord × words`, whatever the beat wanted. Without this the planner
   * cannot tell that choosing a `stat-punch` costs roughly twice what a
   * `broll-caption` costs, and a long piece fills with text shots it has no room
   * for. Measured on a 120s brief before this existed: 34 of 67 shots carried
   * text, the binding floors summed to 126.88s against a 120s target, and 60 of
   * 67 shots sat pinned on their floor with nothing left to compress.
   */
  minOnScreenSec: { floor: number; perWord: number };

  templates: TemplateConstraint[];
}

/* ─────────────── prompt bundle ─────────────── */

export type PromptRole = 'system' | 'user' | 'assistant';

export interface PromptMessage {
  role: PromptRole;
  content: string;
}

/** Why a previous attempt was rejected, fed back verbatim on the next one. */
export interface Correction {
  /** 1-based index of the attempt that produced the rejected candidate. */
  attempt: number;
  stage: RejectionStage;
  /** Flattened Zod issues, or one line per blocking lint finding. */
  errors: string[];
  /** The rejected candidate, so a model can patch instead of starting over. */
  candidate: unknown;
}

export type RejectionStage = 'schema' | 'contract' | 'lint';

export interface PromptBundle {
  /** 1-based. Attempt 1 carries no corrections. */
  attempt: number;
  messages: PromptMessage[];
  /** Machine-readable mirror of what `messages` states in prose. */
  constraints: PlanConstraints;
  request: PlanRequest;
  corrections: Correction[];
}

/* ─────────────── planner ─────────────── */

export interface PlanCost {
  /** Input + output tokens, when the planner can estimate them. */
  tokens: number;
  usd?: number;
}

export interface PlanCandidate {
  /**
   * Parsed JSON, not yet schema-checked. `unknown` on purpose: a planner that
   * typed this as `StoryboardDraft` would be asserting the very thing the
   * orchestrator exists to verify.
   */
  raw: unknown;
  plannerId: string;
  plannerVersion: string;
  attempt: number;
  latencyMs: number;
  /** Free-text provider notes for the run report. Never parsed. */
  notes?: string[];
}

export interface Planner {
  /** 'mock-planner', 'claude-sonnet-4', 'gpt-4o'. */
  id: string;
  /**
   * Part of the prompt key. Bump to invalidate every draft this planner has
   * produced — a provider changing its model silently is otherwise invisible,
   * exactly as with `Adapter.version`.
   */
  version: string;

  /** sha256(id + version + canonical bundle). Stable across runs and machines. */
  promptKey(bundle: PromptBundle): string;
  estimateCost(bundle: PromptBundle): PlanCost;

  plan(bundle: PromptBundle): Promise<PlanCandidate>;
}

/* ─────────────── orchestrator options ─────────────── */

export interface PlanOptions {
  /**
   * Attempts, including the first.
   *
   * §4 says "retry, maximum two attempts"; §15 says "two-retry loop". Read as
   * one attempt plus two retries. The Phase 4 exit criterion is stricter than
   * both — schema-valid *and* lint-clean by attempt 2 — and `scripts/eval-plan.ts`
   * measures against that, not against this ceiling.
   */
  maxAttempts: number;
  /** Run the pre-generation lint phase as a gate. */
  lint: boolean;
  /**
   * Apply lint autofixes instead of feeding findings back as correction context.
   *
   * Off by default. An autofixed draft passes the linter because the linter
   * changed it, which is not the same claim as the planner having produced a
   * draft that passes — and Phase 4's exit criterion is the second claim.
   */
  autofix: boolean;
}

export const DEFAULT_PLAN_OPTIONS: PlanOptions = {
  maxAttempts: 3,
  lint: true,
  autofix: false,
};
