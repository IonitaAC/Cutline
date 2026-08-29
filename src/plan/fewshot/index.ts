/**
 * Few-shot corpus — implementation plan §15 Phase 4: "Few-shot with three to
 * five approved storyboards."
 *
 * Four, curated rather than collected. Two things drove the selection:
 *
 * **`examples/trailer-ro.storyboard.json` is deliberately not in here.**
 * HANDOFF §7.2: twenty scenes in thirty seconds averages 1.5s per shot, which
 * leaves the retime pass nothing to vary once the legibility floor is applied,
 * and shows up as `rhythm.monotony`. Twelve to fourteen is the stated target.
 * A few-shot corpus is imitated, not evaluated, so putting the dense cut in it
 * would make every generated trailer inherit the defect the handoff flagged.
 * `trailer-ro-13` is the same piece re-cut to thirteen scenes.
 *
 * **The four span the parameter space, not the subject matter.** Different
 * profiles, both languages, with and without a music bed, 20s to 40s, and every
 * one of the six templates appears at least once across the set. A corpus of
 * four trailers would teach the shape of a trailer and nothing else.
 *
 * Every example is validated at load. A few-shot example that does not itself
 * parse is worse than no example: it teaches the exact mistake the retry loop
 * then has to catch.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StoryboardDraft } from '../../schema/storyboard.js';
import { runLint } from '../../lint/runner.js';
import { loadStyleProfile } from '../../style/loader.js';
import { parseOrThrow } from '../../util/zod.js';
import { buildConstraints } from '../constraints.js';
import type { PlanRequest } from '../types.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export interface FewShotExample {
  id: string;
  /** The brief this storyboard is the approved answer to. */
  brief: string;
  /**
   * The params this storyboard was planned under. Shown next to the brief so the
   * mapping params -> `meta` is demonstrated rather than only asserted in the
   * system prompt.
   */
  params: {
    targetDurationSec: number;
    language: string;
    aspect: string;
    styleProfile: string;
    musicBedId: string | null;
  };
  /** The authored JSON, exactly as it sits on disk. */
  json: string;
}

interface Entry {
  id: string;
  file: string;
  brief: string;
}

/**
 * Briefs live here rather than inside the JSON because the JSON has to stay a
 * valid `StoryboardDraft` — an extra key would be silently stripped by Zod and
 * then silently missing from the prompt.
 */
const ENTRIES: Entry[] = [
  {
    id: 'trailer-en-13',
    file: 'trailer-en-13.storyboard.json',
    brief:
      'Short trailer for Humans.ai: verifiable digital identity, one avatar licensed ' +
      'across several campaigns, rights stay with the real person. 30 seconds, fast ' +
      'pace, with a music bed.',
  },
  {
    id: 'explainer-en',
    file: 'explainer-en.storyboard.json',
    brief:
      'Explain in three steps how a Humans.ai avatar is licensed and how the right ' +
      'can be revoked. The audience is B2B customers. 40 seconds, with a presenter ' +
      'who appears twice.',
  },
  {
    id: 'corporate-en',
    file: 'corporate-en.storyboard.json',
    brief:
      'Platform overview for an investor audience: what Humans.ai builds, how the ' +
      'licensing ledger works, who keeps the rights. 35 seconds, measured pace, no ' +
      'music bed.',
  },
  {
    id: 'launch-en',
    file: 'launch-en.storyboard.json',
    brief:
      '20 second announcement for the beta opening: anyone can build an avatar in ' +
      'minutes and keeps the rights to what they generate.',
  },
];

/**
 * "Approved" has to mean something checkable, or the corpus rots.
 *
 * An example is held to exactly what a generated draft is held to: Zod, the
 * pre-generation rule set under its own style profile, and the per-scene word
 * budget that keeps text legible. Three of the four originals failed the word
 * budget when it was added — `corporate-clean` allows two words across a
 * stat-punch's headline and support line, and "3.2M / avatars generated to date"
 * is five. Caught here, they would otherwise have been copied into every
 * generated draft, and only surfaced post-retime after generation was paid for.
 */
function audit(id: string, draft: StoryboardDraft): void {
  const style = loadStyleProfile(draft.meta.styleProfile);

  const outcome = runLint(
    { phase: 'pre-generation', style, draft, music: null },
    { runId: `fewshot-${id}`, autofix: false, write: false },
  );
  const blocking = outcome.report.findings.filter(f => f.severity === 'error');
  if (blocking.length > 0) {
    throw new Error(
      `Few-shot example "${id}" does not pass the pre-generation linter:\n` +
      blocking.map(f => `  ${f.ruleId}${f.sceneId ? ` (${f.sceneId})` : ''}: ${f.message}`).join('\n'),
    );
  }

  const constraints = buildConstraints(
    {
      prompt: '',
      targetDurationSec: draft.meta.targetDurationSec,
      styleProfile: draft.meta.styleProfile,
      language: draft.meta.language,
      aspect: draft.meta.aspect,
      musicBedId: draft.meta.musicBedId,
    },
    style,
    // A finished example, not a brief: there is no prompt to extract claims
    // from, so satisfy the allocator's claim gate with what this tier needs.
    { claimCount: Number.MAX_SAFE_INTEGER },
  );

  for (const scene of draft.scenes) {
    const t = constraints.templates.find(x => x.id === scene.template)!;
    const texts = Object.entries(scene.slots as Record<string, unknown>)
      .filter(([key, value]) => key in t.slots && typeof value === 'string' && value.trim().length > 0)
      .map(([, value]) => (value as string).trim());
    const words = texts.reduce((sum, text) => sum + text.split(/\s+/).filter(Boolean).length, 0);

    if (words > t.maxTextWords) {
      throw new Error(
        `Few-shot example "${id}" scene ${scene.id}: ${words} words of on-screen text on a ` +
        `${scene.template}, which "${style.id}" can hold legible for at most ${t.maxTextWords}. ` +
        'Shorten it or drop the optional slot.',
      );
    }
    if (texts.length > constraints.maxTextSlotsPerScene) {
      throw new Error(
        `Few-shot example "${id}" scene ${scene.id}: ${texts.length} text slots filled, ` +
        `"${style.id}" allows ${constraints.maxTextSlotsPerScene} on screen at once.`,
      );
    }
  }
}

function load(entry: Entry): FewShotExample {
  const file = path.join(HERE, entry.file);
  const json = fs.readFileSync(file, 'utf-8').trim();

  // Validated, then thrown away. What goes into the prompt is the authored text:
  // the parsed value would carry every Zod default expanded, which is a larger
  // and less representative example than the one a reviewer approved.
  const draft = parseOrThrow(StoryboardDraft, JSON.parse(json), `few-shot ${entry.id}`);
  audit(entry.id, draft);

  return {
    id: entry.id,
    brief: entry.brief,
    params: {
      targetDurationSec: draft.meta.targetDurationSec,
      language: draft.meta.language,
      aspect: draft.meta.aspect,
      styleProfile: draft.meta.styleProfile,
      musicBedId: draft.meta.musicBedId,
    },
    json,
  };
}

let cache: FewShotExample[] | null = null;

export function fewShotCorpus(): FewShotExample[] {
  cache ??= ENTRIES.map(load);
  return cache;
}

/**
 * Deterministic ordering: the closest match goes last.
 *
 * Few-shot examples are read in order and the final one sits directly above the
 * question, so it is the one that carries most. Sorting the best match to the
 * end costs nothing and is stable, which matters because a reordered prompt is
 * a different prompt and would change the mock's seed.
 */
export function orderFewShot(examples: FewShotExample[], request: PlanRequest): FewShotExample[] {
  const score = (e: FewShotExample): number =>
    (e.params.styleProfile === request.styleProfile ? 2 : 0) +
    (e.params.language === request.language ? 1 : 0);

  return [...examples].sort((a, b) => score(a) - score(b) || (a.id < b.id ? -1 : 1));
}
