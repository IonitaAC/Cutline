/**
 * Prompt assembly — the provider-agnostic half of Phase 4.
 *
 * Nothing below knows which planner will read the result. A `PromptBundle` is a
 * complete, self-contained description of one attempt: system rules, few-shot
 * turns, the brief, and every correction so far. Swapping `mockPlanner` for a
 * real API must not change a byte of it.
 *
 * Corrections are appended as a real assistant turn holding the rejected
 * candidate followed by a user turn holding the errors, rather than as a rewrite
 * of the original request. That shape matters: the model sees what it produced,
 * sees exactly what was wrong with it, and can patch. Restating the brief with
 * "and this time do it properly" throws away the part that was already correct.
 */
import { canonicalJson, sha256 } from '../../adapters/cache.js';
import { fewShotCorpus, orderFewShot, type FewShotExample } from '../fewshot/index.js';
import { systemPrompt } from './system.js';
import type {
  Correction,
  PlanConstraints,
  PlanRequest,
  PromptBundle,
  PromptMessage,
} from '../types.js';

const STAGE_HEADING: Record<Correction['stage'], string> = {
  schema: 'The JSON did not validate against StoryboardDraft.',
  contract: 'The JSON validated, but "meta" does not repeat the run parameters.',
  lint: 'The JSON validated, but the pre-generation linter rejected it.',
};

function paramsBlock(params: {
  targetDurationSec: number;
  language: string;
  aspect: string;
  styleProfile: string;
  musicBedId: string | null;
}): string {
  return [
    `  targetDurationSec  ${params.targetDurationSec}`,
    `  language           ${params.language}`,
    `  aspect             ${params.aspect}`,
    `  styleProfile       ${params.styleProfile}`,
    `  musicBedId         ${params.musicBedId === null ? 'null' : `"${params.musicBedId}"`}`,
  ].join('\n');
}

function briefTurn(brief: string, params: Parameters<typeof paramsBlock>[0], title?: string | null): string {
  const titleLine = title ? `\n\nTITLE\n  ${title}` : '';
  return `BRIEF\n${brief.trim()}\n\nPARAMETERS\n${paramsBlock(params)}${titleLine}`;
}

function fewShotTurns(examples: FewShotExample[]): PromptMessage[] {
  return examples.flatMap((e): PromptMessage[] => [
    { role: 'user', content: briefTurn(e.brief, e.params) },
    { role: 'assistant', content: e.json },
  ]);
}

function correctionTurns(corrections: Correction[]): PromptMessage[] {
  return corrections.flatMap((c): PromptMessage[] => [
    { role: 'assistant', content: JSON.stringify(c.candidate, null, 2) },
    {
      role: 'user',
      content:
        `${STAGE_HEADING[c.stage]}\n\n` +
        `${c.errors.map(e => `  - ${e}`).join('\n')}\n\n` +
        'Return the corrected JSON object in full. Change only what the errors above ' +
        'name; leave every other field byte-identical to what you just produced.',
    },
  ]);
}

export interface AssembleOptions {
  /** Override the corpus. Used by tests and by anyone curating per-client sets. */
  fewShot?: FewShotExample[];
  corrections?: Correction[];
  /** 1-based. Attempt 1 must carry no corrections. */
  attempt?: number;
}

export function buildPromptBundle(
  request: PlanRequest,
  constraints: PlanConstraints,
  options: AssembleOptions = {},
): PromptBundle {
  const corrections = options.corrections ?? [];
  const attempt = options.attempt ?? corrections.length + 1;
  const examples = orderFewShot(options.fewShot ?? fewShotCorpus(), request);

  const messages: PromptMessage[] = [
    { role: 'system', content: systemPrompt(constraints) },
    ...fewShotTurns(examples),
    {
      role: 'user',
      content: briefTurn(
        request.prompt,
        {
          targetDurationSec: request.targetDurationSec,
          language: request.language,
          aspect: request.aspect,
          styleProfile: request.styleProfile,
          musicBedId: request.musicBedId,
        },
        request.title ?? null,
      ),
    },
    ...correctionTurns(corrections),
  ];

  return { attempt, messages, constraints, request, corrections };
}

/**
 * Default `Planner.promptKey`.
 *
 * Same construction as `makeCacheKey` in the adapter layer, and for the same
 * reason: the planner id and version are part of the key, so the same brief sent
 * to a different provider — or to a bumped model — is a different draft and must
 * not be treated as the same one.
 *
 * Keyed on the assembled messages rather than on the request, so a change to the
 * system prompt or to the few-shot corpus invalidates too. A corpus edit that
 * silently kept producing the old draft would be a very slow bug to find.
 */
export function defaultPromptKey(plannerId: string, version: string, bundle: PromptBundle): string {
  return sha256(`${plannerId}@${version}:${canonicalJson(bundle.messages)}`);
}

/** Rough token estimate. Four characters per token is close enough to budget with. */
export function estimateTokens(bundle: PromptBundle): number {
  const chars = bundle.messages.reduce((sum, m) => sum + m.content.length, 0);
  return Math.ceil(chars / 4);
}
