/**
 * Does the chosen fixture library actually hold the speech this brief will ask
 * for? — asked at submit, not ninety seconds into a generation.
 *
 * ## Why this exists
 *
 * `src/adapters/fixture.ts` matches `avatar` and `voice` on an exact
 * `contentKey` and **throws on a miss rather than substituting**, deliberately:
 * serving a different real sentence would corrupt every VO-driven duration and
 * every caption split downstream, silently and plausibly. That refusal is right.
 *
 * What was wrong is *when* it arrived. A fixture library is baked against a
 * fixed corpus — the ten briefs in `src/plan/evalset.ts` — so any new brief
 * typed into the form produces speech that has never been baked, and the run
 * died like this, after planning, linting and fetching footage:
 *
 * ```
 * Fixture library fixture-ltx@ltx2 has no avatar for contentKey d6238bf4…
 *   text: "We build the infrastructure that ties brings to the real person behind…"
 * ```
 *
 * `PHASE-7-SPEC.md` §4 is explicit that the form "refuses at submit what the
 * pipeline would refuse two minutes in", and `scripts/fixture-check.ts` was
 * already written to answer exactly this question — its own header says a miss
 * "throws at generation time — after the run has already planned, linted and
 * started spending wall clock. This answers the same question up front, and
 * cheaply." It had simply never been wired to the button.
 *
 * ## Why it is not in `validateChoices`
 *
 * Coverage cannot be known from the request alone. The `contentKey` is a hash of
 * the *written speech*, which does not exist until the planner has run — so this
 * gate has to plan, which makes it async and ~200 ms, while `validateChoices` is
 * synchronous and free. Keeping them apart keeps the cheap gates cheap: an
 * unknown style name still costs nothing to reject.
 *
 * The plan here is the same in-process, no-files, no-spend plan `estimateJob`
 * runs, and the planner is seeded, so the draft this gate checks is the draft
 * the job will produce.
 *
 * ## What it deliberately does not do
 *
 * No fallback, no substitution, no "closest match". The only outcomes are "this
 * library covers the brief" and a refusal naming the lines it cannot serve.
 */
import { planStoryboard } from '../plan/orchestrator.js';
import { mockPlanner } from '../plan/mock-planner.js';
import { loadStyleProfile } from '../style/loader.js';
import { resolveAdapterSet } from '../adapters/registry.js';
import { loadLibrary } from '../adapters/fixture.js';
import { contentKey, entriesOfKind, requiresExactMatch } from '../schema/fixtures.js';
import type { GenerationRequest, SceneDraft, Language, AspectRatio } from '../schema/storyboard.js';
import type { JobRequest } from './job.js';

/** How many missing lines to quote before summarising the rest. */
const QUOTED_MISSES = 3;

const truncate = (text: string, max = 68): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** The speech a request carries, for the refusal message. */
function speechOf(request: GenerationRequest): string {
  if (request.kind === 'avatar') return request.script;
  if (request.kind === 'voice') return request.text;
  return '';
}

/**
 * Kinds this selection draws from a fixture library *and* matches exactly,
 * each paired with the library that actually backs it.
 *
 * Read off the resolved adapters rather than the set's name, so a mixed
 * selection is judged per kind: `fixture-ltx` takes voice from the mocks and is
 * corpus-bound only for avatar, and `avatar=fixture-ltx,voice=elevenlabs` is
 * corpus-bound for avatar against a library whose name appears nowhere in the
 * selection string.
 */
function exactMatchKinds(setName: string): Array<{ kind: 'avatar' | 'voice'; provider: string }> {
  const set = resolveAdapterSet(setName);
  const out: Array<{ kind: 'avatar' | 'voice'; provider: string }> = [];

  for (const kind of ['avatar', 'voice'] as const) {
    if (!requiresExactMatch(kind)) continue;
    const adapter = set[kind];
    if (!adapter) continue;

    /*
     * A *fixture* adapter is corpus-bound. The mocks are not, and neither is a
     * real provider — ElevenLabs will say whatever the brief asks.
     *
     * This used to read `!mockSourcedKinds(setName).has(kind)`, which was the
     * same thing while fixtures were the only non-mock adapters and became
     * wrong with `elevenlabs`: a paid speech provider was classified as
     * corpus-bound, and the next line went looking for a fixture library named
     * after the adapter set to check it against.
     */
    const suffix = `-${kind}`;
    if (!adapter.id.startsWith('fixture-') || !adapter.id.endsWith(suffix)) continue;
    out.push({ kind, provider: adapter.id.slice(0, -suffix.length) });
  }
  return out;
}

/**
 * `null` when the brief is servable, or a refusal naming what is missing.
 *
 * Returns `null` for `mock` and for any set whose speech comes from the mocks
 * without planning at all, so the common path pays nothing.
 */
export async function checkFixtureCoverage(request: JobRequest): Promise<string | null> {
  let backed: Array<{ kind: 'avatar' | 'voice'; provider: string }>;
  try {
    backed = exactMatchKinds(request.adapters);
  } catch {
    // An unknown set is `validateChoices`' refusal to make, not this one's.
    return null;
  }
  if (backed.length === 0) return null;
  const kinds = backed.map(entry => entry.kind);

  /*
   * The library is loaded **per kind, from the adapter backing it**, not once
   * from the set's name.
   *
   * `loadLibrary(request.adapters)` worked only while a set name and a library
   * name were the same string. They are not any more: a per-kind selection like
   * `avatar=fixture-ltx,voice=elevenlabs` is not the name of anything on disk,
   * and nothing stops avatar and voice coming from two different libraries.
   */
  const have = new Map<string, Set<string>>();
  for (const { kind, provider } of backed) {
    let library;
    try {
      library = loadLibrary(provider);
    } catch (error) {
      return `Could not read the ${provider} fixture library: ${(error as Error).message}`;
    }
    // `contentKey` is optional on the entry schema — footage is matched by tag,
    // not by content — so an exact-match kind with an entry missing one simply
    // cannot be matched, and dropping it here is the honest reading.
    const keys = entriesOfKind(library, kind)
      .map(entry => entry.contentKey)
      .filter((key): key is string => typeof key === 'string');
    have.set(kind, new Set(keys));
  }

  let draft;
  try {
    const style = loadStyleProfile(request.styleProfile);
    const planned = await planStoryboard(
      {
        prompt: request.prompt,
        targetDurationSec: request.durationSec,
        styleProfile: request.styleProfile,
        language: request.language as Language,
        aspect: request.aspect as AspectRatio,
        musicBedId: request.musicBedId,
      },
      // `runId` labels a lint report this never writes.
      { planner: mockPlanner, style, runId: 'coverage' },
    );
    draft = planned.draft;
  } catch {
    /*
     * A planner refusal is `validateChoices`' business — it has already asked
     * `suggestDuration` the same question and answered it in the person's own
     * terms. Reporting it again here, in the language of fixtures, would bury
     * the real cause.
     */
    return null;
  }

  const misses: Array<{ kind: string; text: string }> = [];
  const seen = new Set<string>();

  for (const scene of draft.scenes as SceneDraft[]) {
    for (const generation of scene.generate as GenerationRequest[]) {
      const kind = generation.kind;
      if (kind !== 'avatar' && kind !== 'voice') continue;
      const pool = have.get(kind);
      if (!pool) continue;

      const key = contentKey(generation);
      if (pool.has(key) || seen.has(key)) continue;
      seen.add(key);
      misses.push({ kind, text: speechOf(generation) });
    }
  }

  if (misses.length === 0) return null;

  const quoted = misses
    .slice(0, QUOTED_MISSES)
    .map(miss => `  · ${miss.kind}: "${truncate(miss.text)}"`)
    .join('\n');
  const rest = misses.length > QUOTED_MISSES ? `\n  · …and ${misses.length - QUOTED_MISSES} more` : '';

  return (
    `"${request.adapters}" cannot speak this brief. Its ${kinds.join(' and ')} clips are baked ` +
    `against a fixed corpus — the ten briefs in src/plan/evalset.ts — and speech is matched ` +
    `exactly, never substituted, because serving a different sentence would corrupt every ` +
    `voice-driven duration downstream.\n\n` +
    `${misses.length} line(s) this library has never been baked for:\n${quoted}${rest}\n\n` +
    `Use "mock", which speaks anything, to judge the cut. Real picture for a brief of your own ` +
    `needs a re-bake: npx tsx scripts/fixture-plan.ts --adapters ${[...new Set(backed.map(b => b.provider))].join(' ')}`
  );
}
