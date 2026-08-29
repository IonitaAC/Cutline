/**
 * Linter contract — implementation plan §10.
 *
 * "This is where your editorial taste actually lives, and it is the highest
 * leverage file in the repo. Rules are data, run in two phases, and each
 * carries an ID so a bad output can be traced to the rule that produced it."
 */
import type { StoryboardDraft, StoryboardResolved } from '../schema/storyboard.js';
import type { StyleProfile } from '../schema/style.js';
import type { MusicBed } from '../schema/music.js';
import type { Allocation } from '../beats/allocator.js';

/**
 * `edl` is workbook item 4's `validate(edl) -> list[Violation]`.
 *
 * A third phase rather than more `post-retime` rules, because the two are run by
 * different things for different reasons. `post-retime` runs once, reports, and
 * blocks the render on an error. `edl` runs repeatedly inside `repair()`, which
 * nudges the timeline and asks again — so its rules must be cheap, must not
 * autofix (see `Rule.autofix` below), and must be able to say *how far off* they
 * are rather than only that they are off.
 */
export type Phase = 'pre-generation' | 'post-retime' | 'edl';
export type Severity = 'error' | 'warn' | 'info';

/**
 * What a rule would like changed, for the repair pass to act on.
 *
 * A finding says a shot is wrong; a suggestion says which shot and by how many
 * seconds. Repair needs the second because it has to hold total runtime constant
 * — it can only grant a shot more time by taking it from another, so "this is
 * too short" is not actionable but "s14 wants +0.31s" is.
 *
 * Advisory. Repair clamps every suggestion against the template range, the
 * legibility floor and the beat's own budget, and may grant none of it.
 */
export interface RepairSuggestion {
  sceneId: string;
  /** Positive asks for more time, negative offers to give some back. */
  deltaSec: number;
  /** Ranked below other suggestions when repair cannot satisfy them all. */
  priority?: number;
  /**
   * Where the compensating seconds may come from, relative to this shot.
   *
   * Default `'either'`: repair takes them from the nearest shot with room, on
   * whichever side, which is right when the goal is *this shot's duration*.
   *
   * `'after'` is for suggestions whose real goal is **the boundary at the end of
   * this shot** — moving a cut, not resizing a clip. Scene starts are a prefix
   * sum, so that boundary sits at the sum of every duration before it. Growing
   * this shot by 0.47s and funding it from a shot *earlier in the piece* leaves
   * that sum unchanged and the cut exactly where it was.
   *
   * That is not hypothetical: it is why `rhythm.act-boundary-nudge` appeared to
   * work and never did. Repair reported `s28 1.50s -> 1.97s, funded by s17, s16`
   * — a correct-looking fix, applied faithfully, that moved the boundary zero
   * frames, so the post-retime `rhythm.act-boundary-on-grid` kept failing the
   * same cut at 14 frames early and blocked the render. The one earlier case
   * that *did* work, `s31 … funded by s42`, only worked because the nearest shot
   * with room happened to be on the far side.
   */
  fundFrom?: 'either' | 'after';
}

export interface Finding {
  ruleId: string;
  severity: Severity;
  sceneId?: string;
  message: string;
  /** The numbers that triggered it, so a report can be argued with. */
  values?: Record<string, unknown>;
  /** Set by the runner when an autofix changed something. */
  fixed?: string;
  /** `edl` phase only. What repair should try. See `RepairSuggestion`. */
  suggest?: RepairSuggestion;
}

export interface LintContext {
  phase: Phase;
  style: StyleProfile;
  /** Present in the pre-generation phase. */
  draft?: StoryboardDraft;
  /** Present in the post-retime phase. */
  resolved?: StoryboardResolved;
  /**
   * The loaded bed, passed in rather than read inside a rule.
   *
   * `check()` is supposed to be a pure function of its context; reading a file
   * from inside one makes rules order-dependent, hard to unit test, and reloads
   * the same manifest once per rule that needs it.
   */
  music?: MusicBed | null;
  /**
   * The beat allocation the draft was planned against.
   *
   * Present on the orchestrator's pre-generation pass, which is where a
   * planner's output is gated — and therefore where a rule has to live if a
   * future planner is to inherit it rather than reimplement it.
   *
   * Absent when `generate.ts` lints a hand-authored draft: the draft "still
   * carries no seconds" by design, so there is nothing to derive a per-beat
   * budget from. Rules that need it check for it and stand down; the beat
   * budget is the planner's contract, not a property of a file someone wrote.
   */
  allocation?: Allocation;
}

export interface Rule {
  id: string;
  phase: Phase;
  severity: Severity;
  describe: string;
  check(ctx: LintContext): Finding[];
  /**
   * Applies a fix in place and returns a description of what changed.
   *
   * Autofixes are logged as diffs, never applied silently (§10). Returning null
   * means the rule could not fix this instance and it stands as a finding.
   *
   * **Never defined on an `edl` rule** (Gate 1 amendment A4). The runner already
   * does check → autofix → re-check, and repair does nudge → renormalise →
   * re-check; running both loops over one timeline makes them fight. Concretely:
   * `text.min-on-screen`'s autofix extends a scene, repair renormalises it back
   * to hold total runtime, autofix extends it again, and the pass burns its cap
   * reporting an unresolved violation it created itself. So in the `edl` phase
   * **repair owns every mutation and rules only report**, carrying `suggest`.
   */
  autofix?(ctx: LintContext, finding: Finding): string | null;
}

export interface LintReport {
  runId: string;
  phase: Phase;
  /**
   * Storyboard version this report describes, when the caller knows it.
   *
   * The filename carries it too (`report.<phase>.v{N}.json`), but a report that
   * has been copied or pasted somewhere loses its filename and a lint report
   * nobody can attribute to a version is not evidence of anything.
   */
  version?: number;
  generatedAt: string;
  counts: { error: number; warn: number; info: number };
  findings: Finding[];
  /** Human-readable record of every autofix applied. */
  fixes: string[];
}

export const wordCount = (text: string): number =>
  text.trim().split(/\s+/).filter(Boolean).length;

/**
 * Names of the slots actually rendered as on-screen text.
 *
 * Filtered against the template manifest's `textSlots`, because a slot holding
 * a string is not necessarily copy: `captionPosition`, `layout` and
 * `avatarSide` are enum configuration and must not be counted as text.
 */
export function slotTextElements(
  declaredTextSlots: Record<string, unknown>,
  slots: Record<string, unknown>,
): string[] {
  return Object.entries(slots)
    .filter(([k, v]) => k in declaredTextSlots && typeof v === 'string' && v.trim().length > 0)
    .map(([k]) => k);
}
