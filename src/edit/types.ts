/**
 * Edit-loop contract — implementation plan §2 step [7] and §15 Phase 5.
 *
 * Two shapes live here, and both are deliberate copies of decisions already
 * made elsewhere in this repo:
 *
 *   1. **A closed set of typed operations**, not a generic JSON-path patch.
 *      The same reason the planner emits `weight` instead of seconds: an edit
 *      the schema cannot express is an edit that cannot break the pipeline in a
 *      way nobody predicted. `set-text`, `set-vo`, `set-weight`,
 *      `set-emphasis`, `set-footage-prompt`. That is the whole v1 vocabulary.
 *
 *      Transitions are **not** editable, on purpose. They are derived in the
 *      retime pass from emphasis plus the style profile's transition table, and
 *      they do not exist in `StoryboardDraft` at all. "Make this cut a dissolve"
 *      is a request to change the profile, or the scene's emphasis — not a
 *      request to patch a storyboard node.
 *
 *   2. **An intent parser behind an interface**, shaped after `Planner` in
 *      `src/plan/types.ts`. Natural language in, `EditIntent` out, nothing else.
 *      `ruleIntentParser` is deterministic and offline; `llmIntentParser` is a
 *      labelled placeholder that throws. Whichever is used, everything below
 *      the interface — locate, patch, the four gates, the cost report — behaves
 *      identically, which is the only way the rule parser can be evidence about
 *      the eventual model.
 *
 * Edits patch the **draft**, never the resolved storyboard. Resolved is a build
 * output: retime regenerates it from the draft on every recompose, so a patch
 * applied there is thrown away the next time anything is composed.
 */
import type {
  DurationWeight,
  Emphasis,
  StoryboardDraft,
  StoryboardResolved,
} from '../schema/storyboard.js';

/* ─────────────── target ─────────────── */

/**
 * Which scene an edit is about.
 *
 * A timestamp is what a human reviewing a scrubbing preview has ("at 0:07 the
 * caption is wrong"). A scene id is what a human reviewing a diff has, and the
 * two must both work or the loop is awkward from one of those two chairs.
 */
export type EditTarget =
  | { kind: 'timestamp'; atSec: number; raw: string }
  | { kind: 'scene'; sceneId: string };

/* ─────────────── operations ─────────────── */

export type EditOpKind =
  | 'set-text'
  | 'set-vo'
  | 'set-weight'
  | 'set-emphasis'
  | 'set-footage-prompt';

export type EditOp =
  /**
   * `slot: null` means the instruction did not name one. It is then resolved
   * against the template manifest's `textSlots` — and refused, never guessed,
   * when more than one candidate is filled.
   */
  | { kind: 'set-text'; slot: string | null; value: string }
  | { kind: 'set-vo'; value: string }
  | { kind: 'set-weight'; value: DurationWeight }
  | { kind: 'set-emphasis'; value: Emphasis }
  /** `index: null` means "the only footage request", refused when there are two. */
  | { kind: 'set-footage-prompt'; index: number | null; value: string };

/**
 * True for the two operations that change a generation request, i.e. cost money.
 *
 * Not decoration: `scripts/edit.ts` cross-checks the measured cache impact against
 * this. A text edit that invalidated a key, or a footage-prompt edit that did not,
 * means the cache key stopped covering what it is supposed to cover — and that is a
 * bug that would otherwise only show up as an unexplained bill.
 */
export const invalidatesGeneration = (op: EditOp): boolean =>
  op.kind === 'set-vo' || op.kind === 'set-footage-prompt';

/* ─────────────── intent ─────────────── */

export interface EditIntent {
  target: EditTarget;
  op: EditOp;
  /** The instruction verbatim. Null when explicit flags bypassed parsing. */
  source: string | null;
  parserId: string;
  parserVersion: string;
  /** Free-text notes for the run record. Never parsed. */
  notes: string[];
}

/**
 * Everything a parser is allowed to see. There is no second channel.
 *
 * The resolved storyboard is here because a timestamp only means something
 * against absolute times, and the draft is here because relative instructions
 * ("make it shorter") have to read the current `weight`, which the resolved
 * storyboard does not carry — it carries the seconds that came out of it.
 */
export interface IntentParseRequest {
  instruction: string;
  storyboard: StoryboardResolved;
  draft: StoryboardDraft;
}

export interface IntentParser {
  /** 'rule-intent-parser', 'claude-sonnet-4', … */
  id: string;
  /** Part of the run record, for the same reason `Adapter.version` is. */
  version: string;
  parse(request: IntentParseRequest): EditIntent;
}

/* ─────────────── errors ─────────────── */

/**
 * Base class for every refusal in the edit loop.
 *
 * Refusals are a feature here. "Draft plus human approval" means the tool is
 * allowed to stop and ask; a guess that silently edits the wrong scene is the
 * one outcome that cannot be reviewed, because the reviewer is looking at a diff
 * that says what happened, not at what was meant.
 */
export class EditRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EditRefusedError';
  }
}

/** The instruction could not be parsed. Carries the forms that are understood. */
export class UnparseableInstructionError extends EditRefusedError {
  constructor(instruction: string, reason: string, forms: string[]) {
    super(
      `Could not parse the instruction: ${reason}\n` +
      `  instruction: ${JSON.stringify(instruction)}\n` +
      '  The rule-based parser understands these forms (Romanian and English):\n' +
      forms.map(f => `    ${f}`).join('\n') + '\n' +
      '  It refuses rather than guessing. Use explicit flags for anything else:\n' +
      '    npm run edit -- --run <id> --at 0:07 --set-text "…" [--slot caption]',
    );
    this.name = 'UnparseableInstructionError';
  }
}

/** A gate rejected the edit. `gate` is 1-4, cheapest first. */
export class EditGateError extends EditRefusedError {
  readonly gate: number;
  readonly gateName: string;

  constructor(gate: number, gateName: string, message: string) {
    super(`gate ${gate} (${gateName}) rejected the edit:\n${message}`);
    this.name = 'EditGateError';
    this.gate = gate;
    this.gateName = gateName;
  }
}
