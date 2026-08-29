/**
 * PLACEHOLDER: swap for <provider> API when credentials available.
 *
 * The natural-language half of the edit loop, behind the same interface as the
 * rule-based parser and for the same reason `src/plan/llm-planner.ts` exists: the
 * provider is unknown, no key exists on this machine, and the question of *which
 * model* is not answered anywhere (`HANDOFF.md` §9 item 7 asks it about the
 * planner; the edit parser would be the same contract or a second one).
 *
 * It refuses **loudly**. A stub that quietly fell back to `ruleIntentParser` would
 * be worse here than in the planner: the rule parser refuses instructions it does
 * not understand, so a silent fallback would turn "the model is unreachable" into
 * "the tool suddenly stopped understanding my sentence", and the day the
 * credentials broke would be invisible.
 *
 * ── What a real implementation needs ──────────────────────────────────────────
 *
 * Credentials, none of which exist:
 *   - an API key from the environment (`EDIT_PARSER_API_KEY` below is a name, not
 *     a promise that the variable means anything yet)
 *   - a base URL and a **version-pinned** model id. The id belongs in `version`,
 *     which goes into the per-version edit record, so a vendor moving a `latest`
 *     alias cannot make old-model edits look like new-model ones.
 *
 * Everything else already exists and is provider-agnostic:
 *   - `request.storyboard` is the resolved storyboard: scene ids, absolute windows,
 *     current copy. That is the entire context a model needs to turn "at 0:07" into
 *     a scene id, and it is the same context the rule parser gets.
 *   - The output contract is `EditIntent` and nothing else — a target, one typed
 *     operation, a value. Generate a JSON schema from that type for structured
 *     output; do **not** let the model emit a JSON patch. The four gates in
 *     `scripts/edit.ts` (target and limits, Zod, single-node diff, pre-generation
 *     lint) then apply unchanged, which is the only reason a model can be trusted
 *     with this at all.
 *   - Refusal must survive the swap. A model asked to edit an ambiguous scene has
 *     to be able to answer "ambiguous" — leave `slot: null` and let
 *     `resolveTextSlot()` refuse, rather than teaching the model to pick one.
 *
 * The failure mode to expect on the way in is the planner's: JSON wrapped in a
 * markdown fence, which is a parse error rather than a schema error. Strip the
 * fence before validating.
 */
import type { EditIntent, IntentParseRequest, IntentParser } from './types.js';

/** Bump together with the model id. Part of the edit record. */
const VERSION = '0-placeholder';

/** PLACEHOLDER: the name a real key would arrive under. Never read today. */
const API_KEY_ENV = 'EDIT_PARSER_API_KEY';

export class MissingIntentParserCredentialsError extends Error {
  constructor() {
    super(
      'llmIntentParser has no credentials and makes no network call.\n' +
      `  No model is contracted for parsing edit instructions: there is no ${API_KEY_ENV}, no base\n` +
      '  URL and no model id. This is the same open question as the storyboard planner\n' +
      '  (HANDOFF.md §9 item 7), and it is still unanswered.\n' +
      '  Use the deterministic parser instead:  npm run edit -- --parser rule …\n' +
      '  Or bypass parsing entirely with explicit flags:\n' +
      '    npm run edit -- --run <id> --at 0:07 --set-text "…" --slot caption\n' +
      '  To wire a real provider, implement parse() in src/edit/llm-intent.ts. Locate, patch,\n' +
      '  the four gates and the cost report above it are provider-agnostic and need no changes.',
    );
    this.name = 'MissingIntentParserCredentialsError';
  }
}

export const llmIntentParser: IntentParser = {
  id: 'llm-intent-parser-placeholder',
  version: VERSION,

  parse(_request: IntentParseRequest): EditIntent {
    // PLACEHOLDER: swap for <provider> API when credentials available.
    // No fetch, no client construction, no SDK import. Nothing here can reach the
    // network by accident, and nothing falls back to the rule parser.
    throw new MissingIntentParserCredentialsError();
  },
};
