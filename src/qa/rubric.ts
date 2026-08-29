/**
 * The §13 rubric, as data — "text legible, no overflow, audio synced, cuts on
 * beat, style consistent, hook lands, no transition spam".
 *
 * Seven criteria. Five of them are arithmetic over artefacts that already
 * exist; two of them are taste. This file scores the five and refuses to score
 * the other two.
 *
 * That refusal is the design, not a gap. CLAUDE.md: *"draft + human approval is
 * the target workflow, not full autonomy."* A rubric that auto-passes the two
 * criteria a machine cannot judge is worse than one that admits the gap,
 * because it silently converts "nobody looked" into "it passed" — and the whole
 * point of re-running ten prompts after every change is to notice quality
 * drifting. So `style-consistent` and `hook-lands` are review *slots*: they hold
 * `awaiting-human` until a reviewer fills them in (see review.ts), and the
 * answer is pinned to the exact cut it was given about.
 *
 * Two further honesty rules, both enforced below rather than documented and
 * hoped for:
 *
 *   A criterion whose evidence was not collected is `not-measured`, never
 *   `pass`. Skipping the browser gate with --no-browser must not read as
 *   "overflow is fine"; it reads as "nobody checked".
 *
 *   A criterion that cannot apply to this case is `n/a`, which is a third
 *   outcome distinct from pass and fail. Two of the ten eval prompts carry
 *   `musicBedId: null`, so they have no beat grid and "cuts on beat" is not a
 *   question that has an answer for them.
 *
 * Thresholds live in rubric.config.json, never here. Same standing rule as
 * src/lint/rules.ts: a rule states what is wrong, configuration states how much
 * is too much.
 */
import fs from 'node:fs';
import { z } from 'zod';
import type { LintReport } from '../lint/types.js';
import type { StoryboardResolved } from '../schema/storyboard.js';
import type { StyleProfile } from '../schema/style.js';
import { fromRoot } from '../util/paths.js';
import { parseOrThrow } from '../util/zod.js';

/* ─────────────── the seven criteria ─────────────── */

export const CRITERION_IDS = [
  'text-legible',
  'no-overflow',
  'audio-synced',
  'cuts-on-beat',
  'style-consistent',
  'hook-lands',
  'no-transition-spam',
] as const;
export type CriterionId = (typeof CRITERION_IDS)[number];

export interface Criterion {
  id: CriterionId;
  /** §13's own wording, so a row can be traced back to the plan. */
  label: string;
  /** Column header in the console table. Two characters, stable. */
  code: string;
  /**
   * `measured` is scored from artefacts. `human` can only ever be filled by a
   * reviewer — there is no code path that produces a pass for one.
   */
  kind: 'measured' | 'human';
  /**
   * Where the number actually comes from, in prose, for the report legend.
   *
   * Deliberately not a machine-readable list of required evidence: each scorer
   * below states its own preconditions in the one place that acts on them, and
   * a second declaration of the same fact is a second thing to keep in sync.
   */
  instrument: string;
}

/**
 * Order is §13's order and must not be sorted or regrouped: the report is read
 * as a diff across weeks, and a column that moves is a column nobody trusts.
 */
export const CRITERIA: readonly Criterion[] = [
  {
    id: 'text-legible',
    label: 'text legible',
    code: 'TL',
    kind: 'measured',
    instrument: 'lint text.min-on-screen (needs measured durations) + hyperframes check --json contrast pass',
  },
  {
    id: 'no-overflow',
    label: 'no overflow',
    code: 'OV',
    kind: 'measured',
    instrument: 'hyperframes check --json layout issues, sampled across the timeline',
  },
  {
    id: 'audio-synced',
    label: 'audio synced',
    code: 'AS',
    kind: 'measured',
    instrument: 'VO onset measured against the retimed placement, plus ducking depth vs the profile',
  },
  {
    id: 'cuts-on-beat',
    label: 'cuts on beat',
    code: 'CB',
    kind: 'measured',
    instrument: 'scene.onBeat over internal cuts, as the composer reports it',
  },
  {
    id: 'style-consistent',
    label: 'style consistent',
    code: 'SC',
    kind: 'human',
    instrument: 'human review — no mechanical proxy is honest here; lint evidence is attached, not scored',
  },
  {
    id: 'hook-lands',
    label: 'hook lands',
    code: 'HL',
    kind: 'human',
    instrument: 'human review — pacing.hook-timing measures the deadline, not whether it works',
  },
  {
    id: 'no-transition-spam',
    label: 'no transition spam',
    code: 'TS',
    kind: 'measured',
    instrument: 'transition.budget against the profile budgetPer30s, scored before autofix',
  },
];

/** The two §13 criteria a machine does not get to answer. */
export const HUMAN_CRITERIA: CriterionId[] = CRITERIA.filter(c => c.kind === 'human').map(c => c.id);

/* ─────────────── verdicts ─────────────── */

export type Verdict =
  /** Measured, and inside the threshold. */
  | 'pass'
  /** Measured, and outside the threshold. */
  | 'fail'
  /** The question does not apply to this case (no bed, so no beat grid). */
  | 'n/a'
  /** The evidence this criterion needs was not collected. Never a pass. */
  | 'not-measured'
  /** A human review slot with nothing in it yet. */
  | 'awaiting-human'
  /** A human answered, but about a different cut than the one in this report. */
  | 'stale-human';

export const VERDICT_GLYPH: Readonly<Record<Verdict, string>> = {
  pass: 'ok',
  fail: 'FAIL',
  'n/a': 'n/a',
  'not-measured': '--',
  'awaiting-human': '?',
  'stale-human': '?!',
};

export interface CriterionScore {
  id: CriterionId;
  verdict: Verdict;
  /** Who produced the verdict. `unfilled` means nobody has. */
  source: 'measured' | 'human' | 'unfilled';
  /**
   * The numbers behind the verdict, with stable keys. Present even on a pass,
   * because "did this change help" is answered by the numbers moving, not by
   * the verdict flipping.
   */
  measures: Record<string, number | string | boolean | null>;
  /** Rule ids or finding codes that drove the verdict. Sorted, deduplicated. */
  evidence: string[];
  /** Why it is n/a, not-measured, awaiting-human, or failing. Never a score. */
  note?: string;
}

/* ─────────────── thresholds ─────────────── */

const ThresholdSet = z.object({
  textLegible: z.object({
    maxMinOnScreenErrors: z.number().int().min(0),
    minContrastPassRatio: z.number().min(0).max(1),
  }),
  noOverflow: z.object({
    maxLayoutIssues: z.number().int().min(0),
    overflowTolerancePx: z.number().min(0),
  }),
  audioSynced: z.object({
    voPlacementToleranceMs: z.number().min(0),
    duckDepthToleranceDb: z.number().min(0),
  }),
  /*
   * `cutsOnBeat` is gone, and with it the last copy of §10's 60%.
   *
   * The criterion no longer has a threshold of its own to hold. It is scored the
   * way the workbook asks — act boundaries must land on the grid, full stop, so
   * the verdict is "did `rhythm.act-boundary-on-grid` fire" rather than a ratio
   * compared against a number. The tolerance window that decides *whether* a cut
   * landed lives in `style.lint.onBeat.toleranceFrames`, once, in the profile,
   * where every other threshold in this project lives.
   *
   * A threshold could come back here to hold QA to a stricter bar than the build
   * enforces. There is no reason to today, and an unread knob reads as an
   * enforced one.
   */
  noTransitionSpam: z.object({
    overBudgetAllowance: z.number().int().min(0),
  }),
});
export type ThresholdSet = z.infer<typeof ThresholdSet>;

const RubricConfig = z.object({
  version: z.number().int().positive(),
  default: ThresholdSet,
  byStyle: z.record(z.string(), ThresholdSet.partial()).default({}),
});
export type RubricConfig = z.infer<typeof RubricConfig>;

let cachedConfig: RubricConfig | null = null;

export function loadRubricConfig(): RubricConfig {
  if (cachedConfig) return cachedConfig;
  const file = fromRoot('src', 'qa', 'rubric.config.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
  delete raw['$comment'];
  cachedConfig = parseOrThrow(RubricConfig, raw, 'src/qa/rubric.config.json');
  return cachedConfig;
}

/** Per-style thresholds: the defaults with any override for this profile merged over them. */
export function thresholdsFor(styleId: string, config = loadRubricConfig()): ThresholdSet {
  const override = config.byStyle[styleId];
  if (!override) return config.default;
  return {
    textLegible: { ...config.default.textLegible, ...override.textLegible },
    noOverflow: { ...config.default.noOverflow, ...override.noOverflow },
    audioSynced: { ...config.default.audioSynced, ...override.audioSynced },
    noTransitionSpam: { ...config.default.noTransitionSpam, ...override.noTransitionSpam },
  };
}

/* ─────────────── evidence the scorer is handed ─────────────── */

/** `hyperframes check --json`, reduced to counts and codes. No absolute paths. */
export interface BrowserEvidence {
  layoutErrors: number;
  layoutWarnings: number;
  layoutCodes: string[];
  layoutSamples: number;
  /**
   * False when the stage never executed. `hyperframes check` abandons the
   * browser stages if the static lint stage errors, and serialises the skipped
   * ones as a clean zero — so this flag, not the counts, is what says a
   * measurement happened.
   */
  layoutRan: boolean;
  contrastEnabled: boolean;
  contrastChecked: number;
  contrastPassed: number;
  /** Timestamps the contrast pass actually rendered. HyperFrames caps this at five. */
  contrastSamples: number;
  /** False when the contrast pass never executed. See layoutRan. */
  contrastRan: boolean;
  contrastCodes: string[];
  compositionLintErrors: number;
  compositionLintWarnings: number;
  compositionLintCodes: string[];
  runtimeErrors: number;
  runtimeCodes: string[];
}

/** Measured off the built audio track, not inferred from the storyboard. */
export interface AudioEvidence {
  voSegments: number;
  /** Segments whose onset was found in the mixed track at all. */
  matchedSegments: number;
  maxPlacementErrorMs: number | null;
  worstPlacementSceneId: string | null;
  hasMusic: boolean;
  duckedSegments: number;
  worstDuckErrorDb: number | null;
  worstDuckSceneId: string | null;
}

/** A reviewer's answer, already matched against the cut in this report. */
export interface HumanEvidence {
  verdict: 'pass' | 'fail';
  reviewer: string;
  recordedAt: string;
  note: string | null;
  /** True when the answer was given about a different cut than this one. */
  stale: boolean;
}

export interface CaseEvidence {
  resolved: StoryboardResolved;
  style: StyleProfile;
  /** Post-retime lint, run WITHOUT autofix. See scoreCase for why. */
  lint: LintReport | null;
  /** Null when generation was skipped: durations are estimates, not measurements. */
  assetsGenerated: boolean;
  browser: BrowserEvidence | null;
  audio: AudioEvidence | null;
  human: Partial<Record<CriterionId, HumanEvidence>>;
}

/* ─────────────── scoring ─────────────── */

const round = (value: number, places: number): number => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};

const sortedUnique = (values: string[]): string[] => [...new Set(values)].sort();

function countRule(lint: LintReport, ruleId: string): number {
  return lint.findings.filter(f => f.ruleId === ruleId && f.severity !== 'info').length;
}

function firstValue(lint: LintReport, ruleId: string, key: string): number | null {
  const finding = lint.findings.find(f => f.ruleId === ruleId);
  const value = finding?.values?.[key];
  return typeof value === 'number' ? value : null;
}

/**
 * Scores one case against the rubric.
 *
 * The lint report handed in must have been produced **without autofix**. The
 * pipeline's own compose step runs the linter with autofix on, which demotes
 * over-budget transitions to cuts and extends short text — so scoring the fixed
 * output would report that transition spam never happens, which is true only in
 * the sense that it is always repaired. This is the same call Phase 4 made at
 * its lint gate: "a draft the linter repaired is not a draft the planner
 * produced correctly."
 */
export function scoreCase(evidence: CaseEvidence, thresholds: ThresholdSet): CriterionScore[] {
  const { resolved, style, lint, browser, audio } = evidence;

  const scores: CriterionScore[] = [];

  /* ── 1. text legible ── */

  scores.push(((): CriterionScore => {
    if (!lint || !evidence.assetsGenerated) {
      return {
        id: 'text-legible',
        verdict: 'not-measured',
        source: 'unfilled',
        measures: {},
        evidence: [],
        note: !lint
          ? 'post-retime lint did not run'
          : 'ran with --no-generate: on-screen time is computed against estimated durations, not measured ones',
      };
    }
    if (!browser || !browser.contrastRan) {
      return {
        id: 'text-legible',
        verdict: 'not-measured',
        source: 'unfilled',
        measures: { minOnScreenErrors: countRule(lint, 'text.min-on-screen') },
        evidence: browser ? browser.compositionLintCodes : [],
        note: browser
          ? 'the contrast pass never ran — hyperframes check stops before Chrome when the static lint stage errors'
          : 'the contrast half needs hyperframes check; run without --no-browser',
      };
    }

    const minOnScreenErrors = countRule(lint, 'text.min-on-screen');
    const simultaneousErrors = countRule(lint, 'text.simultaneous');
    const contrastRatio = browser.contrastChecked === 0 ? 1 : browser.contrastPassed / browser.contrastChecked;
    const ok =
      minOnScreenErrors <= thresholds.textLegible.maxMinOnScreenErrors &&
      contrastRatio >= thresholds.textLegible.minContrastPassRatio;

    return {
      id: 'text-legible',
      verdict: ok ? 'pass' : 'fail',
      source: 'measured',
      measures: {
        minOnScreenErrors,
        simultaneousTextErrors: simultaneousErrors,
        contrastChecked: browser.contrastChecked,
        contrastPassed: browser.contrastPassed,
        contrastSamples: browser.contrastSamples,
        contrastRatio: round(contrastRatio, 3),
      },
      evidence: sortedUnique([
        ...(minOnScreenErrors > 0 ? ['text.min-on-screen'] : []),
        ...browser.contrastCodes,
      ]),
      note:
        `contrast sampled at ${browser.contrastSamples} scene midpoint(s) of ` +
        `${evidence.resolved.scenes.length}; steady state only, transitions are not audited`,
    };
  })());

  /* ── 2. no overflow ── */

  scores.push(((): CriterionScore => {
    if (!browser || !browser.layoutRan) {
      return {
        id: 'no-overflow',
        verdict: 'not-measured',
        source: 'unfilled',
        measures: browser ? { compositionLintErrors: browser.compositionLintErrors } : {},
        evidence: browser ? browser.compositionLintCodes : [],
        note: browser
          ? 'the layout stage never ran — hyperframes check stops before Chrome when the static lint stage errors, ' +
            'and a stage that did not run serialises as zero issues'
          : 'needs hyperframes check; run without --no-browser',
      };
    }
    const issues = browser.layoutErrors + browser.layoutWarnings;
    const ok = issues <= thresholds.noOverflow.maxLayoutIssues;
    return {
      id: 'no-overflow',
      verdict: ok ? 'pass' : 'fail',
      source: 'measured',
      measures: {
        layoutErrors: browser.layoutErrors,
        layoutWarnings: browser.layoutWarnings,
        layoutSamples: browser.layoutSamples,
        runtimeErrors: browser.runtimeErrors,
      },
      evidence: sortedUnique([...browser.layoutCodes, ...browser.runtimeCodes]),
    };
  })());

  /* ── 3. audio synced ── */

  scores.push(((): CriterionScore => {
    if (!audio) {
      return {
        id: 'audio-synced',
        verdict: 'not-measured',
        source: 'unfilled',
        measures: {},
        evidence: [],
        note: evidence.assetsGenerated
          ? 'needs the audio pass; run without --no-audio'
          : 'ran with --no-generate: there is no VO to measure',
      };
    }
    if (audio.voSegments === 0) {
      return {
        id: 'audio-synced',
        verdict: 'n/a',
        source: 'measured',
        measures: { voSegments: 0 },
        evidence: [],
        note: 'no VO in this storyboard, so there is nothing to sync',
      };
    }

    const placementOk =
      audio.matchedSegments === audio.voSegments &&
      audio.maxPlacementErrorMs !== null &&
      audio.maxPlacementErrorMs <= thresholds.audioSynced.voPlacementToleranceMs;
    const duckOk =
      !audio.hasMusic ||
      audio.worstDuckErrorDb === null ||
      audio.worstDuckErrorDb <= thresholds.audioSynced.duckDepthToleranceDb;
    const voClipErrors = lint ? countRule(lint, 'audio.vo-clip') : 0;
    const ok = placementOk && duckOk && voClipErrors === 0;

    return {
      id: 'audio-synced',
      verdict: ok ? 'pass' : 'fail',
      source: 'measured',
      measures: {
        voSegments: audio.voSegments,
        segmentsLocated: audio.matchedSegments,
        maxPlacementErrorMs: audio.maxPlacementErrorMs === null ? null : round(audio.maxPlacementErrorMs, 1),
        worstPlacementScene: audio.worstPlacementSceneId,
        duckedSegments: audio.duckedSegments,
        worstDuckErrorDb: audio.worstDuckErrorDb === null ? null : round(audio.worstDuckErrorDb, 2),
        worstDuckScene: audio.worstDuckSceneId,
        voClipErrors,
      },
      evidence: sortedUnique([
        ...(placementOk ? [] : ['vo-placement']),
        ...(duckOk ? [] : ['duck-depth']),
        ...(voClipErrors > 0 ? ['audio.vo-clip'] : []),
      ]),
      ...(audio.hasMusic ? {} : { note: 'no music bed: ducking is not applicable, placement is' }),
    };
  })());

  /* ── 4. cuts on beat ── */

  scores.push(((): CriterionScore => {
    if (!resolved.music) {
      return {
        id: 'cuts-on-beat',
        verdict: 'n/a',
        source: 'measured',
        measures: { hasMusicBed: false },
        evidence: [],
        note: 'musicBedId is null, so there is no grid to land on — a third outcome, not a pass',
      };
    }
    /*
     * Scored the way the workbook asks, not as a ratio against the timeline.
     *
     * `measured` excludes cuts inside breath, reveal and the held CTA — the
     * beats the library marks `countsTowardOnBeat: 'excluded'` — because those
     * are the two places an editor deliberately resists cutting to the grid.
     * Including them in a denominator penalised exactly the restraint that makes
     * the fast sections feel fast.
     */
    const { early, late } = style.lint.onBeat.toleranceFrames;
    const measuredScenes = resolved.scenes.filter((s, i) => i > 0 && s.onBeatOffsetFrames !== null);
    const internal = Math.max(1, measuredScenes.length);
    const inWindow = measuredScenes.filter(s => {
      const off = s.onBeatOffsetFrames!;
      return off >= early && off <= late;
    }).length;
    const ratio = inWindow / internal;
    const onBeat = inWindow;

    if (!evidence.assetsGenerated) {
      // The number is still reported — it is the only way to compare a cheap
      // run against a real one, and that comparison is worth having: on this
      // eval set the placeholder-plate ratio is not the same as the measured
      // one. It is reported without a verdict, because quantisation acted on
      // estimated durations and passing on an estimate is not passing.
      return {
        id: 'cuts-on-beat',
        verdict: 'not-measured',
        source: 'unfilled',
        measures: { onBeat, internalCuts: internal, ratio: round(ratio, 3), againstEstimatedDurations: true },
        evidence: [],
        note: 'ran with --no-generate: quantisation acted on estimated durations, so this ratio is not the delivered one',
      };
    }

    /*
     * The verdict is the act boundaries, not the average.
     *
     * "Act boundaries […] must land on grid. Hard error, no ratio, 100% or
     * fail." So this cell fails when `rhythm.act-boundary-on-grid` fired, and
     * the high-energy hit rate is reported beside it rather than folded into a
     * single percentage. A run whose proof blocks are loose but whose acts land
     * is a different edit from one whose acts are late, and the old ratio scored
     * them identically.
     */
    const actBoundaryFailures = lint ? countRule(lint, 'rhythm.act-boundary-on-grid') : 0;
    const looseBeats = lint ? countRule(lint, 'rhythm.beat-hit-rate') : 0;
    const ok = actBoundaryFailures === 0;

    /*
     * A boundary touching a vo_driven scene can only move inside
     * beatQuantizeToleranceMs, because moving it further clips speech. Counting
     * those separately is what turns this cell from "43%" into "43%, and four
     * of the misses were never movable" — see src/lint/rules.ts.
     */
    let speechBoundMisses = 0;
    for (let i = 1; i < resolved.scenes.length; i++) {
      const scene = resolved.scenes[i]!;
      const off = scene.onBeatOffsetFrames;
      if (off === null || (off >= early && off <= late)) continue;
      if (
        resolved.scenes[i - 1]!.durationPolicy === 'vo_driven' ||
        scene.durationPolicy === 'vo_driven'
      ) speechBoundMisses++;
    }

    const offsets = measuredScenes.map(s => s.onBeatOffsetFrames!);
    const meanSignedFrames = offsets.length
      ? offsets.reduce((a, b) => a + b, 0) / offsets.length
      : 0;

    return {
      id: 'cuts-on-beat',
      verdict: ok ? 'pass' : 'fail',
      source: 'measured',
      measures: {
        actBoundaryFailures,
        looseHighEnergyBeats: looseBeats,
        inWindow: onBeat,
        measuredCuts: internal,
        excludedCuts: resolved.scenes.length - 1 - measuredScenes.length,
        ratio: round(ratio, 3),
        meanSignedFrames: round(meanSignedFrames, 2),
        toleranceFrames: `${early}..+${late}`,
        speechBoundMisses,
        movableMisses: internal - onBeat - speechBoundMisses,
        quantizeTo: style.pacing.quantizeTo,
        beatQuantizeToleranceMs: style.pacing.beatQuantizeToleranceMs,
      },
      evidence: [
        ...(actBoundaryFailures > 0 ? ['rhythm.act-boundary-on-grid'] : []),
        ...(looseBeats > 0 ? ['rhythm.beat-hit-rate'] : []),
      ],
    };
  })());

  /* ── 5. style consistent (human) ── */

  scores.push(humanScore('style-consistent', evidence, lint));

  /* ── 6. hook lands (human) ── */

  scores.push(humanScore('hook-lands', evidence, lint));

  /* ── 7. no transition spam ── */

  scores.push(((): CriterionScore => {
    if (!lint) {
      return {
        id: 'no-transition-spam',
        verdict: 'not-measured',
        source: 'unfilled',
        measures: {},
        evidence: [],
        note: 'post-retime lint did not run',
      };
    }
    const decorative = resolved.scenes.filter(s => s.transitionIn.type !== 'cut').length;
    const budget =
      firstValue(lint, 'transition.budget', 'budget') ??
      Math.max(1, Math.ceil(resolved.totalDurationSec / 30)) * style.transitions.budgetPer30s;
    const sameTemplateDissolves = countRule(lint, 'transition.same-template-dissolve');
    const ok =
      decorative <= budget + thresholds.noTransitionSpam.overBudgetAllowance &&
      sameTemplateDissolves === 0;

    return {
      id: 'no-transition-spam',
      verdict: ok ? 'pass' : 'fail',
      source: 'measured',
      measures: {
        decorativeTransitions: decorative,
        budget,
        budgetPer30s: style.transitions.budgetPer30s,
        sameTemplateDissolves,
        cuts: resolved.scenes.length - decorative,
      },
      evidence: sortedUnique([
        ...(countRule(lint, 'transition.budget') > 0 ? ['transition.budget'] : []),
        ...(sameTemplateDissolves > 0 ? ['transition.same-template-dissolve'] : []),
      ]),
    };
  })());

  return scores;
}

/**
 * A human criterion.
 *
 * There is deliberately no branch here that computes a verdict. The mechanical
 * findings that *bear on* the question are attached as evidence so a reviewer
 * does not start from nothing — `pacing.hook-timing` knows whether the hook
 * cleared its deadline, and `structure.template-repeat` / `rhythm.monotony`
 * know whether the edit repeats itself — but a deadline met is not a hook that
 * lands, and shot-length variance is not house style.
 */
function humanScore(
  id: 'style-consistent' | 'hook-lands',
  evidence: CaseEvidence,
  lint: LintReport | null,
): CriterionScore {
  const supporting: Record<string, number | string | boolean | null> = {};
  const attached: string[] = [];

  if (lint) {
    if (id === 'hook-lands') {
      const hook = evidence.resolved.scenes.find(s => s.intent === 'hook');
      supporting['hookScene'] = hook?.id ?? null;
      supporting['hookEndsAtSec'] = hook ? round(hook.startSec + hook.durationSec, 3) : null;
      supporting['hookMustLandBySec'] = evidence.style.lint.hookMustLandBySec;
      supporting['hookTimingErrors'] = countRule(lint, 'pacing.hook-timing');
      if (countRule(lint, 'pacing.hook-timing') > 0) attached.push('pacing.hook-timing');
    } else {
      supporting['templateRepeatWarnings'] = countRule(lint, 'structure.template-repeat');
      supporting['monotonyWarnings'] = countRule(lint, 'rhythm.monotony');
      supporting['statDensityWarnings'] = countRule(lint, 'structure.stat-density');
      supporting['styleProfile'] = evidence.style.id;
      for (const ruleId of ['structure.template-repeat', 'rhythm.monotony', 'structure.stat-density']) {
        if (countRule(lint, ruleId) > 0) attached.push(ruleId);
      }
    }
  }

  const human = evidence.human[id];
  if (!human) {
    return {
      id,
      verdict: 'awaiting-human',
      source: 'unfilled',
      measures: supporting,
      evidence: attached.sort(),
      note: 'no mechanical proxy is honest here; record a verdict with --review',
    };
  }
  if (human.stale) {
    return {
      id,
      verdict: 'stale-human',
      source: 'human',
      measures: { ...supporting, previousVerdict: human.verdict, reviewer: human.reviewer },
      evidence: attached.sort(),
      note: `answered "${human.verdict}" about an earlier cut of this case; the edit has changed since, so re-review`,
    };
  }
  return {
    id,
    verdict: human.verdict,
    source: 'human',
    measures: { ...supporting, reviewer: human.reviewer },
    evidence: attached.sort(),
    ...(human.note ? { note: human.note } : {}),
  };
}
