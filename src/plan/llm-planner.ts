/**
 * PLACEHOLDER: swap for <provider> API when credentials available.
 *
 * There is no orchestrator LLM contracted for this tool yet — §17 question 4 is
 * still open, and it is asked about generative video, not about the planner, so
 * nobody has even been asked which model writes the storyboard. Until that is
 * answered and a key exists, this file is a stub that implements `Planner` and
 * refuses to run.
 *
 * It refuses **loudly**. A stub that quietly fell back to `mockPlanner` would
 * hide the day the credentials stopped working, and the failure would surface as
 * "the drafts got worse" three weeks later rather than as an error on the first
 * call. `CLAUDE.md`: flag any point where a real credential is required, rather
 * than silently mocking around it.
 *
 * ── What a real implementation needs ──────────────────────────────────────────
 *
 * Credentials, none of which exist on this machine:
 *   - an API key for the chosen provider, read from the environment, never from
 *     a file in the repo (`PLANNER_API_KEY` below is only a name, not a promise
 *     that the variable is meaningful yet)
 *   - the base URL and model id, both of which belong in configuration rather
 *     than here, because a model id is part of `version` and bumping it must
 *     invalidate cached drafts
 *
 * Everything else is already built and provider-agnostic:
 *   - `bundle.messages` is a role-tagged transcript. Every current provider
 *     takes that shape; the system turn may need to move to a top-level field.
 *   - `bundle.constraints` is the machine-readable mirror. If the provider
 *     supports a JSON schema for structured output, generate it from
 *     `StoryboardDraft` — do not hand-write a second copy of the schema.
 *   - Validation, the meta contract check, the pre-generation lint gate and the
 *     retry loop live in `orchestrator.ts` and must not be duplicated here.
 *     `plan()` returns raw parsed JSON and nothing else.
 *   - Set `latencyMs` from a real measurement and `estimateCost` from the
 *     provider's token accounting, so the run report stops being fiction.
 *
 * The one thing to be careful about on the way in: a model that returns the JSON
 * wrapped in a markdown fence is the most common structured-output failure, and
 * it is a parse error rather than a schema error, so it never reaches the retry
 * loop's correction path. Strip the fence in `plan()`, before returning.
 */
import { defaultPromptKey, estimateTokens } from './prompts/assemble.js';
import type { PlanCandidate, PlanCost, Planner, PromptBundle } from './types.js';

/** Bump together with the model id. Part of the prompt key. */
const VERSION = '0-placeholder';

/** PLACEHOLDER: the name a real key would arrive under. Never read today. */
const API_KEY_ENV = 'PLANNER_API_KEY';

export class MissingPlannerCredentialsError extends Error {
  constructor() {
    super(
      'llmPlanner has no credentials and makes no network call.\n' +
      `  No orchestrator LLM is contracted for this tool: there is no ${API_KEY_ENV}, no base URL and no model id.\n` +
      '  Run with the mock planner instead:  npm run plan -- --planner mock\n' +
      '  To wire a real provider, implement plan() in src/plan/llm-planner.ts. The prompt\n' +
      '  assembly, Zod validation, meta contract check, lint gate and retry loop above it\n' +
      '  are provider-agnostic and need no changes.',
    );
    this.name = 'MissingPlannerCredentialsError';
  }
}

export const llmPlanner: Planner = {
  id: 'llm-planner-placeholder',
  version: VERSION,

  promptKey: bundle => defaultPromptKey('llm-planner-placeholder', VERSION, bundle),

  // Honest about the shape, not about the numbers: a real planner reports what
  // the provider billed. Priced at zero because nothing is called.
  estimateCost: (bundle): PlanCost => ({ tokens: estimateTokens(bundle) + 2_000, usd: 0 }),

  // eslint-disable-next-line @typescript-eslint/require-await
  async plan(_bundle: PromptBundle): Promise<PlanCandidate> {
    // PLACEHOLDER: swap for <provider> API when credentials available.
    // No fetch, no client construction, no import of an SDK. Nothing here can
    // reach the network by accident.
    throw new MissingPlannerCredentialsError();
  },
};
