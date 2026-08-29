/**
 * Which adapter set generates assets, selected by name.
 *
 * The same shape as `PLANNERS` in `scripts/plan.ts` and `PARSERS` in
 * `scripts/edit.ts`, deliberately: all three are the same seam — a swappable
 * provider behind a stable interface — and a reader who has met one should
 * recognise the next two.
 *
 * It lives in `src/` rather than in a script because three scripts need it
 * (`generate.ts`, `eval-run.ts`, `edit.ts`) and three copies of a provider table
 * is exactly how a run composes against one set and reports its cost against
 * another.
 *
 * ## What is here, and what is not
 *
 * **`mock` is the default, and the reason is the handoff.** Stage 1 made
 * `fixture-ltx` the default so that locally generated video, not a colour card,
 * was what the §14 calibration numbers got measured against. That was right
 * while this repo was a rig being driven by the person who baked the fixtures.
 * It is wrong the moment the repo is handed over: `assets/fixtures/` is 626 MB
 * of gitignored media that does not travel with a clone, and the fixture adapter
 * reads real files, so a default of `fixture-ltx` means **every default command
 * throws at `loadLibrary` on a fresh checkout**. The first thing the recipient
 * would see is a stack trace about a directory nobody told them to create.
 *
 * So the default is the set that needs nothing: `mock` synthesises its colour
 * cards and tones with ffmpeg, needs no GPU, no baked media and no
 * `assets/fixtures/` at all.
 *
 * **`fixture-ltx` stays, and stays first-class.** It is how anything about how
 * the output *looks* gets judged — legibility, contrast, grading and the scrim
 * solve are all meaningless over a flat plate with `FOOTAGE` burned in at ~90px.
 * `--adapters fixture-ltx` must keep working forever on a machine that has the
 * media; what changed is that it is no longer what you get by accident on a
 * machine that does not.
 *
 * **Nothing here privileges the local path.** The fixture sets are ordinary
 * providers: same `submit` / `poll` / `fetch` job semantics, same
 * content-addressed cache, `estimateCost` still 0 credits (`src/adapters/fixture.ts`).
 * The whole point of Stage 1's local-models detour is that it gets scrapped —
 * when Kling/Seedance credentials arrive the swap must be one more entry in the
 * record below and nothing else. If a change would make it more than that, the
 * change is wrong.
 *
 * The `fixture-*` sets serve real media from `assets/fixtures/<id>/`. They are
 * constructed eagerly here but load nothing until asked to generate, so naming a
 * library that has not been baked costs nothing and breaks nothing.
 *
 * There is deliberately **no** entry that calls a model at runtime. See the
 * header of `src/adapters/fixture.ts` for why: goldens need a pure function of
 * the request, and the locally-hosted models are a testing convenience that is
 * not part of the handoff.
 *
 * // PLACEHOLDER: swap for Kling / Seedance / ElevenLabs. Plan §15 Phase 8 —
 * // add the real adapters here as `kling`, `seedance`, `elevenlabs`, keep the
 * // key stable, and nothing above this layer changes. A per-kind mix is legal
 * // too, because AdapterSet is a plain record:
 * //   { ...MOCK_ADAPTERS, footage: klingFootage }
 */
import type { Adapter, AdapterSet } from './types.js';
import type { AssetKind } from '../schema/storyboard.js';
import { MOCK_ADAPTERS } from './mock.js';
import { makeFixtureAdapters, describeFixtureProvider } from './fixture.js';
import { elevenLabsVoiceAdapter } from './elevenlabs.js';
import { runwayFootageAdapter } from './runway.js';
import { lumaFootageAdapter } from './luma.js';
import { klingFootageAdapter } from './kling.js';
import { heygenAvatarAdapter } from './heygen.js';
import { seedanceFootageAdapter } from './seedance.js';
import { veoFootageAdapter } from './veo.js';

/**
 * The set a command uses when nobody says otherwise.
 *
 * `'mock'` → `'fixture-ltx'` at Stage 1 (plan §8, local models only), and back to
 * `'mock'` at ship. See the module header: the default has to be the set that
 * runs on a clone with no `assets/fixtures/`, because that is what gets handed
 * over. Validation on a machine that *has* the media is an explicit
 * `--adapters fixture-ltx`, which is the right way round — the person typing it
 * knows the media is there.
 *
 * Read by `generate.ts`, `edit.ts`, `eval-run.ts`, `render-review.ts` and
 * `golden.ts` — golden.ts held its own hardcoded `'mock'` default until Stage 1,
 * which meant the regression suite kept measuring a provider we had stopped
 * shipping while every other entry point had moved. It reads this constant now,
 * so the two cannot drift apart again in either direction.
 */
export const DEFAULT_ADAPTERS = 'mock';

/**
 * True when this set has a mock adapter behind any kind.
 *
 * Deliberately asked of the adapters rather than of the set's *name*: the mixed
 * sets below serve some kinds from a fixture library and some from the mocks, so
 * "is this mock" has no answer at the granularity of a name. `fixture-selftest`
 * is the live example — real footage, mock speech — and a render off it is
 * partly synthetic whatever the set is called.
 *
 * `scripts/render.ts` cannot use this: by the time it runs there is no adapter
 * set, only a resolved storyboard. It reads the same fact back off the cache
 * sidecars, which record `adapterId` per asset. This is the pre-generation half
 * of the same question, and both sides agree on the `mock-` prefix that
 * `src/adapters/mock.ts` gives its three adapter ids.
 */
export function mockSourcedKinds(name: string): string[] {
  const set = resolveAdapterSet(name);
  return Object.entries(set)
    .filter(([, adapter]) => isMockAdapterId(adapter.id))
    .map(([kind]) => kind)
    .sort();
}

/** The prefix `src/adapters/mock.ts` gives `mock-footage`, `mock-avatar`, `mock-voice`. */
export function isMockAdapterId(adapterId: string): boolean {
  return adapterId.startsWith('mock-');
}

export const ADAPTER_SETS: Record<string, AdapterSet> = {
  mock: MOCK_ADAPTERS,

  /**
   * Synthetic-but-hostile picture, mock speech. Baked by
   * `tools/local-gen/bake-selftest.mjs` from FFmpeg sources — no GPU, no
   * downloads, byte-reproducible.
   *
   * A **mixed** set, and the first use of the fact that `AdapterSet` is a plain
   * record. Footage comes from the fixture library so text finally gets composed
   * over mandelbrot detail and blown highlights instead of a flat colour card;
   * speech stays on the mocks, because this library contains none and speech is
   * matched exactly rather than substituted (`src/schema/fixtures.ts`).
   *
   * That split is the point rather than a shortcut: it isolates the picture
   * change, so a legibility finding here is attributable to the background and
   * not to anything that moved in the audio graph.
   */
  'fixture-selftest': {
    ...MOCK_ADAPTERS,
    footage: makeFixtureAdapters('fixture-selftest').footage,
  },

  /*
   * `fixture-stock` was registered here and had no `assets/fixtures/fixture-stock/`
   * behind it, so it was a name that passed `resolveAdapterSet` and then threw
   * from `loadLibrary` on the first generate — after planning, linting and the
   * pre-generation gate had already run. Removed in Stage 1 (plan §8): the
   * refusal now arrives from `resolveAdapterSet` naming every set that does
   * exist. Re-add it the day a library is baked, not before.
   */

  /**
   * Locally generated stills, given motion with an FFmpeg pan/zoom.
   *
   * **Mixed, as of 25 Aug 2026: speech comes from the mocks.** This library
   * declares zero `voice` entries — `bake-voice.py` merged its speech into the
   * *avatar* clips, which is what the `+voice1` in a version string means — and
   * `selectEntry` matches speech by exact `contentKey` and throws on a miss. So
   * a registered `voice` adapter here was one that refused every request it
   * could ever receive: any draft with a `VoiceRequest` on `broll-caption` or
   * `split-focus` died mid-generate, after footage had already been fetched.
   *
   * Falling back to the mock is not the substitution `selectEntry` refuses.
   * That refusal exists so a *different real sentence* is never served in place
   * of the right one, which would corrupt every VO-driven duration downstream.
   * A mock voice is a labelled placeholder of the correct length, and
   * `mockSourcedKinds` reports it, so `render-review` still warns `⚠ MOCK
   * voice`. `fixture-selftest` above has done exactly this since it was added,
   * and for exactly this reason.
   */
  'fixture-kenburns': {
    ...MOCK_ADAPTERS,
    footage: makeFixtureAdapters('fixture-kenburns').footage,
    avatar: makeFixtureAdapters('fixture-kenburns').avatar,
  },
  /**
   * Locally generated video. The closest thing on this machine to what Kling
   * will hand back — real artifacts, real 2B-model softness after upscaling.
   *
   * The default set as of Stage 1.
   *
   * **Stands alone as of 7 August.** It used to borrow speech from
   * `fixture-kenburns` because LTX makes no audio and this library had no Piper
   * clips; the note here set out the order for removing that borrow, and it has
   * now been followed:
   *
   *   python tools/local-gen/bake-voice.py --provider fixture-ltx --plan ...
   *   npx tsx scripts/fixture-check.ts --provider fixture-ltx    # 0 gaps
   *
   * Leaving the borrow in place after baking is not harmless, which is how it
   * was found: `eval-run --adapters fixture-ltx` failed with *"Fixture library
   * **fixture-kenburns** has no avatar for contentKey 7b77…"*. Speech is matched
   * exactly and never substituted, so every avatar request was being asked of a
   * library that had never been baked against this corpus — while the correct
   * clips sat unused in this one.
   *
   * What the borrow was also buying — a like-for-like comparison against
   * `fixture-kenburns` where only the picture differs — is still available by
   * baking both from the same plan, which is what `scripts/fixture-plan.ts`
   * exists to make reproducible.
   *
   * **Mixed, as of 25 Aug 2026: speech comes from the mocks.** This library
   * declares zero `voice` entries — `bake-voice.py` merged its speech into the
   * *avatar* clips, which is what the `+voice1` in a version string means — and
   * `selectEntry` matches speech by exact `contentKey` and throws on a miss. So
   * a registered `voice` adapter here was one that refused every request it
   * could ever receive: any draft with a `VoiceRequest` on `broll-caption` or
   * `split-focus` died mid-generate, after footage had already been fetched.
   *
   * Falling back to the mock is not the substitution `selectEntry` refuses.
   * That refusal exists so a *different real sentence* is never served in place
   * of the right one, which would corrupt every VO-driven duration downstream.
   * A mock voice is a labelled placeholder of the correct length, and
   * `mockSourcedKinds` reports it, so `render-review` still warns `⚠ MOCK
   * voice`. `fixture-selftest` above has done exactly this since it was added,
   * and for exactly this reason.
   */
  'fixture-ltx': {
    ...MOCK_ADAPTERS,
    footage: makeFixtureAdapters('fixture-ltx').footage,
    avatar: makeFixtureAdapters('fixture-ltx').avatar,
  },

  /**
   * ElevenLabs speech, mock picture — the first set that can spend real money.
   *
   * Mixed for the same reason every set above is mixed: `AdapterSet` is a plain
   * record, so a real provider can be dropped onto one kind without waiting for
   * the other two. Footage and avatar stay on the mocks until their own
   * adapters are written against a contract somebody has actually read.
   *
   * It is a **separate set rather than a change to `mock`**, so that nothing
   * which runs unattended can reach a paid endpoint by accident: `mock` is still
   * `DEFAULT_ADAPTERS`, `golden` and `eval-run` still resolve to it, and getting
   * here takes an explicit `--adapters elevenlabs`.
   *
   * Needs a key (Settings tab, or `ELEVENLABS_API_KEY`) and a voice id
   * (`ELEVENLABS_VOICE_ID`). Both are checked at submit, before anything is
   * spent, and refuse with instructions rather than a stack trace.
   */
  elevenlabs: {
    ...MOCK_ADAPTERS,
    voice: elevenLabsVoiceAdapter as Adapter,
  },

  /** Runway picture, mock speech. Needs `RUNWAY_API_KEY` or a key in Settings. */
  runway: {
    ...MOCK_ADAPTERS,
    footage: runwayFootageAdapter as Adapter,
  },

  /** Luma picture, mock speech. Needs `LUMA_API_KEY` or a key in Settings. */
  luma: {
    ...MOCK_ADAPTERS,
    footage: lumaFootageAdapter as Adapter,
  },

  /**
   * Kling picture, mock speech. Needs `KLING_API_KEY` or a key in Settings.
   *
   * The only footage provider here that offers 1:1 and names 1080p
   * unambiguously, so a square brief or a native-resolution deliverable comes
   * here rather than to Runway or Luma.
   */
  kling: {
    ...MOCK_ADAPTERS,
    footage: klingFootageAdapter as Adapter,
  },

  /**
   * HeyGen talking head, mock picture. Needs `HEYGEN_API_KEY` or a key in
   * Settings, plus `HEYGEN_AVATAR_ID` and a `HEYGEN_VOICE_ID` that speaks the
   * storyboard's language.
   *
   * The first set that puts a real face in a shot: `talking-head` and the
   * avatar half of `split-focus` come from here rather than from a colour card.
   */
  heygen: {
    ...MOCK_ADAPTERS,
    avatar: heygenAvatarAdapter as Adapter,
  },

  /**
   * Seedance picture, mock speech. Needs `SEEDANCE_API_KEY` (a BytePlus
   * ModelArk key) or a key in Settings.
   *
   * The only footage provider that prices itself in real money, and the most
   * expensive of them — read the header of `src/adapters/seedance.ts` before
   * pointing a long brief at it.
   */
  seedance: {
    ...MOCK_ADAPTERS,
    footage: seedanceFootageAdapter as Adapter,
  },

  /**
   * Veo picture, mock speech. Needs a **Gemini** key — `GEMINI_API_KEY` or one
   * in Settings — because Veo is served through the Gemini API rather than
   * having an endpoint of its own.
   */
  veo: {
    ...MOCK_ADAPTERS,
    footage: veoFootageAdapter as Adapter,
  },
};

/* ─────────────── per-kind selection ─────────────── */

/**
 * Which provider can serve each kind, on its own.
 *
 * `ADAPTER_SETS` above names whole combinations, which was the right shape
 * while there were four of them. It stops working the moment people bring their
 * own keys: one person has Runway + ElevenLabs, the next has Kling + Cartesia,
 * and naming every useful pairing is a combinatorial explosion of set names
 * nobody can maintain.
 *
 * So a kind can also be chosen individually — `footage=fixture-ltx,voice=elevenlabs`.
 * The named sets stay, unchanged and still resolvable, because they are what
 * `DEFAULT_ADAPTERS`, the goldens and every existing run record already say.
 *
 * The factories are lazy for the reason the module header gives: naming a
 * library that has not been baked must cost nothing until something asks it to
 * generate.
 */
export const KIND_PROVIDERS: Record<AssetKind, Record<string, () => Adapter>> = {
  footage: {
    mock: () => MOCK_ADAPTERS.footage,
    runway: () => runwayFootageAdapter as Adapter,
    luma: () => lumaFootageAdapter as Adapter,
    kling: () => klingFootageAdapter as Adapter,
    seedance: () => seedanceFootageAdapter as Adapter,
    veo: () => veoFootageAdapter as Adapter,
    'fixture-selftest': () => makeFixtureAdapters('fixture-selftest').footage,
    'fixture-kenburns': () => makeFixtureAdapters('fixture-kenburns').footage,
    'fixture-ltx': () => makeFixtureAdapters('fixture-ltx').footage,
  },
  avatar: {
    mock: () => MOCK_ADAPTERS.avatar,
    heygen: () => heygenAvatarAdapter as Adapter,
    // `fixture-selftest` is deliberately absent: its library has no avatar
    // entries, which is why the set above takes avatar from the mocks.
    'fixture-kenburns': () => makeFixtureAdapters('fixture-kenburns').avatar,
    'fixture-ltx': () => makeFixtureAdapters('fixture-ltx').avatar,
  },
  voice: {
    mock: () => MOCK_ADAPTERS.voice,
    // No fixture library declares voice entries — `bake-voice.py` merged their
    // speech into the avatar clips. See the set comments above.
    elevenlabs: () => elevenLabsVoiceAdapter as Adapter,
  },
};

/** Sorted, so a spec has one canonical spelling whatever order it was typed in. */
const KIND_ORDER: AssetKind[] = ['avatar', 'footage', 'voice'];

/** Providers offered for one kind, for a form control or an error message. */
export function providersForKind(kind: AssetKind): string[] {
  return Object.keys(KIND_PROVIDERS[kind]);
}

/**
 * Reads `footage=fixture-ltx,voice=elevenlabs` into a provider per kind.
 *
 * Returns null for anything without an `=`, which is how a named set is told
 * apart from a spec without a second syntax to learn. Kinds left out fall back
 * to `mock` — the same labelled-placeholder behaviour every mixed set already
 * has, and `mockSourcedKinds` still reports them so `render-review` warns.
 *
 * Throws rather than guessing on anything malformed. A typo that silently
 * resolved to mock would be a run that quietly cost nothing and produced colour
 * cards, which is the expensive kind of wrong.
 */
export function parseAdapterSpec(spec: string): Record<AssetKind, string> | null {
  if (!spec.includes('=')) return null;

  const chosen: Partial<Record<AssetKind, string>> = {};
  for (const part of spec.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;

    const eq = trimmed.indexOf('=');
    const kind = trimmed.slice(0, eq).trim() as AssetKind;
    const provider = trimmed.slice(eq + 1).trim();

    if (!KIND_ORDER.includes(kind)) {
      throw new Error(`"${kind}" is not an asset kind. Expected one of: ${KIND_ORDER.join(', ')}.`);
    }
    if (!provider) {
      throw new Error(`"${kind}=" names no provider. Available for ${kind}: ${providersForKind(kind).join(', ')}.`);
    }
    if (!Object.prototype.hasOwnProperty.call(KIND_PROVIDERS[kind], provider)) {
      throw new Error(
        `No ${kind} provider called "${provider}". Available for ${kind}: ${providersForKind(kind).join(', ')}.`,
      );
    }
    if (chosen[kind]) {
      throw new Error(`${kind} is named twice in "${spec}". Pick one provider per kind.`);
    }
    chosen[kind] = provider;
  }

  return {
    avatar: chosen.avatar ?? 'mock',
    footage: chosen.footage ?? 'mock',
    voice: chosen.voice ?? 'mock',
  };
}

/**
 * One spelling per selection, so two ways of typing the same thing produce the
 * same job record, the same report line and the same golden fingerprint.
 *
 * A **named set keeps its name**. Expanding `mock` to
 * `avatar=mock,footage=mock,voice=mock` would be tidier and would also move
 * `environment.rendering.adapters` on every approved golden, which is a
 * re-approval bought for nothing.
 *
 * Every kind is written out rather than only the non-default ones. This string
 * ends up in a fingerprint, and a short form whose meaning depends on what the
 * default happened to be on the day is not a fingerprint.
 */
export function canonicalAdapterSpec(spec: string): string {
  const parsed = parseAdapterSpec(spec);
  if (!parsed) return spec;
  return KIND_ORDER.map(kind => `${kind}=${parsed[kind]}`).join(',');
}

/**
 * The adapters for a named set or a per-kind spec.
 *
 * `hasOwnProperty`, not `ADAPTER_SETS[name]`. A bare lookup answers for every
 * `Object.prototype` key, so `--adapters constructor` used to return the Object
 * constructor — truthy, so the `if (!set)` guard passed it straight through, and
 * the run died later on `set.footage` being undefined. `scripts/adapter-check.ts`
 * had already been bitten by this and guarded its own copy; the guard belongs
 * here, where every caller gets it.
 */
export function resolveAdapterSet(name: string): AdapterSet {
  if (Object.prototype.hasOwnProperty.call(ADAPTER_SETS, name)) return ADAPTER_SETS[name] as AdapterSet;

  const parsed = parseAdapterSpec(name);
  if (parsed) {
    return {
      avatar: KIND_PROVIDERS.avatar[parsed.avatar]!(),
      footage: KIND_PROVIDERS.footage[parsed.footage]!(),
      voice: KIND_PROVIDERS.voice[parsed.voice]!(),
    };
  }

  throw new Error(
    `Unknown adapter set "${name}". Available: ${Object.keys(ADAPTER_SETS).join(', ')} — ` +
    'or choose per kind, e.g. "footage=fixture-ltx,voice=elevenlabs".',
  );
}

export function adapterSetNames(): string {
  return Object.keys(ADAPTER_SETS).join(', ');
}

/**
 * One line naming what the assets in this run are actually made of.
 *
 * Worth printing on every run: a composition over real footage and one over mock
 * colour cards are indistinguishable in the rest of the report, and every
 * legibility and contrast number means something different depending on which it
 * was.
 */
export function describeAdapterSet(name: string): string {
  if (name === 'mock') return 'mock (synthetic colour cards + gated sine)';
  if (name.startsWith('fixture-')) return describeFixtureProvider(name);

  /*
   * A credentialed provider set describes itself from its adapters.
   *
   * This used to fall through to `describeFixtureProvider` for anything that
   * was not `mock`, which was true while fixtures were the only other kind of
   * set. `elevenlabs` made it false, and the form offered
   * "elevenlabs - media not on disk" for a provider that has no media on disk
   * by design and never will.
   */
  const set = resolveAdapterSet(name);
  const real = Object.entries(set)
    .filter(([, adapter]) => !isMockAdapterId(adapter.id))
    .map(([kind]) => kind)
    .sort();
  const mocked = mockSourcedKinds(name);
  const needs = credentialsNeededBy(name);

  const head = real.length > 0
    ? `${real.join(' + ')} from ${needs.join(' + ') || name}`
    : name;
  return mocked.length > 0 ? `${head} - mock ${mocked.join(' + ')}` : head;
}

/**
 * The credential ids this set's adapters authenticate with, deduped and sorted.
 *
 * Asked of the adapters rather than of the set's name, for the same reason
 * `mockSourcedKinds` is: a mixed set can draw one kind from a paid provider and
 * the rest from the mocks, and "does this set cost money" has no answer at the
 * granularity of a name.
 */
export function credentialsNeededBy(name: string): string[] {
  const set = resolveAdapterSet(name);
  const ids = new Set<string>();
  for (const adapter of Object.values(set)) {
    if (adapter.requiresCredential) ids.add(adapter.requiresCredential);
  }
  return [...ids].sort();
}
