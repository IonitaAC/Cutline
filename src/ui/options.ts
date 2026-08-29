/**
 * What the new-job form is allowed to offer.
 *
 * Every list here is read from the thing that actually owns it — style profiles
 * from `styles/`, beds from `assets/music/`, adapter sets from the registry — so
 * a form control cannot drift from what the pipeline will accept. A dropdown
 * with a hardcoded option that `generate.ts` rejects is a bug the user
 * experiences as "the tool is broken", and it is exactly the drift
 * `src/plan/constraints.ts` warns about in its own header.
 */
import fs from 'node:fs';
import { fromRoot } from '../util/paths.js';
import { listStyleProfiles, loadStyleProfile } from '../style/loader.js';
import { loadMusicBed } from '../music/loader.js';
import {
  adapterSetNames,
  describeAdapterSet,
  credentialsNeededBy,
  resolveAdapterSet,
  providersForKind,
  mockSourcedKinds,
  DEFAULT_ADAPTERS,
} from '../adapters/registry.js';
import { isConfigured, PROVIDERS } from './credentials.js';
import type { AssetKind } from '../schema/storyboard.js';

/** The order the form lays the three controls out in. */
const FORM_KIND_ORDER: AssetKind[] = ['footage', 'voice', 'avatar'];
import { suggestDuration } from '../plan/constraints.js';
import { promptTokens } from '../plan/copy.js';

export interface FormOptions {
  styleProfiles: { id: string; label: string; blurb: string }[];
  musicBeds: { id: string; label: string }[];
  adapters: {
    id: string;
    label: string;
    available: boolean;
    reason: string | null;
    /** What this preset is made of, so picking it can fill the per-kind controls. */
    composition: Record<AssetKind, string>;
  }[];
  /** One entry per asset kind, in the order the form shows them. */
  kindProviders: {
    kind: AssetKind;
    providers: { id: string; available: boolean; reason: string | null; liveVerified: boolean }[];
  }[];
  defaultAdapters: string;
  durationRange: { min: number; max: number };
}

/** Beds are `<id>.manifest.json` beside their wav in assets/music/. */
function listMusicBeds(): string[] {
  const dir = fromRoot('assets', 'music');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(f => f.endsWith('.manifest.json'))
    .map(f => f.replace(/\.manifest\.json$/, ''))
    .sort();
}

/** A set is offered whenever nothing is missing. See `unavailableReason`. */
function adapterAvailable(name: string): boolean {
  return unavailableReason(name) === null;
}

/**
 * Why this set cannot be picked, or null when it can.
 *
 * An unavailable set is still **offered**, greyed, with the reason beside it.
 * Hiding it would be worse: `assets/fixtures/` is 626 MB that does not travel
 * with a clone, so on a fresh checkout every fixture set is missing, and a form
 * that silently showed only `mock` would leave someone wondering where the real
 * footage option went. Naming it and saying what it needs is the honest answer,
 * and it matches the refusal `resolveAdapterSet` already gives.
 *
 * The form used to say "media not on disk" for everything unavailable, which
 * was the only possible reason while fixtures were the only non-mock sets. A
 * credentialed provider has no media on disk by design, so that sentence sent
 * someone looking for a 626 MB directory when what they needed was a key.
 *
 * Missing credentials are checked first: a set that needs a key *and* fixture
 * media should say so about the key, because that is the one the person can fix
 * without a file transfer.
 */
export function unavailableReason(name: string): string | null {
  if (name === 'mock') return null;

  // `isConfigured`, not `keyFor`: a pair provider with only its Access Key
  // filled in passes a bare key check and then fails at the first request.
  const missing = credentialsNeededBy(name).filter(id => !isConfigured(id));
  if (missing.length > 0) {
    const labels = missing.map(id => PROVIDERS.find(p => p.id === id)?.label ?? id);
    return `needs ${labels.join(' + ')} key${missing.length > 1 ? 's' : ''} - add ${missing.length > 1 ? 'them' : 'it'} in Settings`;
  }

  const missingMedia = fixtureProvidersOf(name)
    .filter(provider => !fs.existsSync(fromRoot('assets', 'fixtures', provider, 'library.json')));
  if (missingMedia.length > 0) {
    return `media not on disk for ${missingMedia.join(' + ')}`;
  }
  return null;
}

/**
 * Which provider backs each kind in a selection.
 *
 * Derived by stripping the `-<kind>` suffix every adapter id carries
 * (`src/adapters/fixture.ts:287` builds them that way, and the mocks and
 * `elevenlabs-voice` follow the same shape), so a preset can be turned back
 * into the three per-kind picks that reproduce it.
 */
function compositionOf(name: string): Record<AssetKind, string> {
  const fallback = { footage: 'mock', voice: 'mock', avatar: 'mock' } as Record<AssetKind, string>;
  let set;
  try {
    set = resolveAdapterSet(name);
  } catch {
    return fallback;
  }
  const out = { ...fallback };
  for (const kind of FORM_KIND_ORDER) {
    const adapter = set[kind];
    if (!adapter) continue;
    const suffix = `-${kind}`;
    out[kind] = adapter.id.endsWith(suffix) ? adapter.id.slice(0, -suffix.length) : adapter.id;
  }
  return out;
}

/**
 * The fixture libraries a selection actually draws on.
 *
 * Read off the resolved adapters, not the name, because a per-kind selection
 * like `avatar=fixture-ltx,footage=fixture-kenburns` names two libraries and is
 * itself the name of neither.
 */
function fixtureProvidersOf(name: string): string[] {
  let set;
  try {
    set = resolveAdapterSet(name);
  } catch {
    return [];
  }
  const out = new Set<string>();
  for (const [kind, adapter] of Object.entries(set)) {
    const suffix = `-${kind}`;
    if (adapter.id.startsWith('fixture-') && adapter.id.endsWith(suffix)) {
      out.add(adapter.id.slice(0, -suffix.length));
    }
  }
  return [...out].sort();
}

/**
 * True when this set can only speak what it was baked for.
 *
 * Read from the registry rather than from the set's name, so a mixed set is
 * judged on what actually backs each kind: `fixture-selftest` takes all its
 * speech from the mocks and can say anything, while `fixture-ltx` keeps
 * fixture avatars and cannot.
 *
 * **Asked of the fixture adapters specifically, not of "everything that is not
 * a mock".** That older rule read `!mockSourcedKinds(name).has(kind)`, which
 * was equivalent while fixtures were the only non-mock adapters and became
 * exactly backwards with `elevenlabs`: a real speech provider will say whatever
 * the brief asks, and the form was labelling it "baked corpus only". It is the
 * baked library that is corpus-bound — not the mock, and not a paid provider.
 */
function corpusOnly(name: string): boolean {
  if (name === 'mock') return false;
  try {
    const set = resolveAdapterSet(name);
    return ['avatar', 'voice'].some(kind => {
      const adapter = set[kind as 'avatar' | 'voice'];
      return adapter ? adapter.id.startsWith('fixture-') : false;
    });
  } catch {
    return false;
  }
}

export function formOptions(): FormOptions {
  return {
    /*
     * The label the JSON has carried all along.
     *
     * `listStyleProfiles` reads filenames and never opens the files, so this map
     * used to set `label: id` and the dropdown said "corporate-clean" while
     * `styles/corporate-clean.json` had "Corporate Clean" sitting in it unused.
     * The blurb comes from the same read, which is what lets the form say what a
     * profile is for rather than only what it is called.
     */
    styleProfiles: listStyleProfiles().map(id => {
      try {
        const profile = loadStyleProfile(id);
        return { id, label: profile.label, blurb: profile.selector.blurb };
      } catch {
        // A profile that will not parse is still offered, under its filename, so
        // the form does not silently shrink; `validateChoices` refuses it later.
        return { id, label: id, blurb: '' };
      }
    }),
    musicBeds: listMusicBeds().map(id => ({ id, label: id })),
    /*
     * `available` means "nothing it needs is missing" - media for a fixture set,
     * a key for a paid one - which is not the same as "this can make your
     * video", and the label used to imply it was. A fixture library is baked
     * against a fixed corpus and matches speech exactly, so a set with a
     * fixture-backed avatar or voice adapter serves the ten eval briefs and
     * refuses anything else. Saying so here turns a refusal someone reads after
     * submitting into a caveat they read before.
     */
    adapters: adapterSetNames().split(', ').map(id => ({
      id,
      label: corpusOnly(id) ? `${describeAdapterSet(id)} - baked corpus only` : describeAdapterSet(id),
      available: adapterAvailable(id),
      reason: unavailableReason(id),
      composition: compositionOf(id),
    })),
    /*
     * Each kind's providers, each already answered for on its own.
     *
     * Availability is asked as a one-kind spec - `voice=elevenlabs` - so the
     * question goes through exactly the same `unavailableReason` the whole
     * selection will face. Asking it a second way here is how a form and a
     * pipeline drift into disagreeing about what is offerable.
     */
    kindProviders: FORM_KIND_ORDER.map(kind => ({
      kind,
      providers: providersForKind(kind).map(id => {
        const reason = unavailableReason(`${kind}=${id}`);
        /*
         * `liveVerified` is a property of a *paid provider's* integration. The
         * mocks and the fixture sets have no credential and reach no server, so
         * there is nothing to verify and nothing to warn about — they report
         * true rather than dragging a warning onto the default path.
         */
        const spec = PROVIDERS.find(provider => provider.id === id);
        return { id, available: reason === null, reason, liveVerified: spec ? spec.liveVerified : true };
      }),
    })),
    defaultAdapters: DEFAULT_ADAPTERS,
    // The schema's own bounds; workbook item 11 is where they come from.
    durationRange: { min: 30, max: 120 },
  };
}

/**
 * The duration this brief actually supports, or null if it supports none.
 *
 * `PHASE-7-SPEC.md` §4.1: duration is a suggestion the user overrides, not a
 * free slider. The allocator throws `ContentTooThin` rather than padding two
 * ideas across two minutes, so offering the number up front turns a refusal
 * after planning into a hint before it.
 */
export function suggestFor(prompt: string): { suggested: number | null } {
  return { suggested: suggestDuration(prompt) };
}

export interface StyleSuggestion {
  suggested: string | null;
  /** Why, in one sentence. Shown beside the pick. */
  why: string;
  /** Which bed fits that profile, or null for none. */
  musicBedId: string | null;
}

/**
 * Which profile this brief is asking for, and which bed goes under it.
 *
 * ## Where the signal comes from
 *
 * The profile's own `selector.keywords`, matched against the prompt's words. The
 * curated list lives in `styles/*.json` because which words mean "rapid-trailer"
 * is taste, and `src/schema/style.ts` is explicit that taste is a knob and not a
 * branch — a fifth profile becomes selectable by adding a fifth file.
 *
 * The first version filtered the prompt through `BRIEF_VOCABULARY`, the set
 * `readBrief` discards, on the theory that "which profile does this brief want"
 * is answered by exactly the words copy must ignore. Tidy, and wrong: that set
 * holds 25 words for one narrow job and contains no "report", no "audit", no
 * "explainer", so briefs that plainly named their own form matched nothing.
 * Measured before it was fixed: three of six test briefs. Widening the set was
 * the wrong repair — it decides what every caption in every video may say. See
 * `promptTokens`.
 *
 * ## Why it refuses rather than guesses
 *
 * A brief with no deliverable words in it has said nothing about how it wants to
 * look, and the honest answer is to leave the dropdown alone. Same discipline as
 * `src/edit/intent.ts`: *"refuses what it cannot parse … a wrong guess produces a
 * diff that looks deliberate."* A silently wrong profile is worse than no
 * suggestion, because the user has no reason to look at it.
 *
 * ## The bed follows the profile, not the prompt
 *
 * A bed and a profile have to agree *structurally* or retime fights the grid:
 * `audio.music-tail` compares the bed's `endBehavior` against the profile's
 * `musicEndsWith`, and a bed's BPM decides whether whole-beat quantisation is
 * even sane. Those are constraints, not taste, so the bed is derived from the
 * chosen profile rather than matched against the prompt — which also needs no
 * new metadata on the four manifests.
 */
export function suggestStyle(
  prompt: string,
  language: string,
  /**
   * The profile actually selected, when the user has overridden the suggestion.
   *
   * Only the bed depends on it. A bed has to agree with the profile that will
   * *run*, not the one this function would have chosen — otherwise overriding
   * the style to `rapid-trailer` left the calm 90 BPM bed that was picked for
   * `corporate-clean` sitting under it, which is precisely the structural
   * mismatch `audio.music-tail` exists to catch.
   */
  effectiveStyle?: string | null,
): StyleSuggestion {
  const lang = language === 'ro' ? 'ro' : 'en';
  const words = new Set(promptTokens(prompt));

  let best: { id: string; label: string; hits: string[] } | null = null;
  for (const id of listStyleProfiles()) {
    let profile;
    try {
      profile = loadStyleProfile(id);
    } catch {
      continue;   // a malformed profile must not break the form
    }
    const hits = profile.selector.keywords[lang].filter(k => words.has(k));
    // Strictly greater, so the first profile in alphabetical order does not win
    // a tie by accident. A tie means the brief did not distinguish them.
    if (hits.length > 0 && (best === null || hits.length > best.hits.length)) {
      best = { id, label: profile.label, hits };
    }
  }

  if (!best) {
    return {
      suggested: null,
      why: 'Nothing in this brief says how it should look, so the style is left as you set it. '
        + 'Words like "launch", "explainer", "report" or "fast" are what this reads.',
      musicBedId: effectiveStyle ? suggestBed(effectiveStyle) : null,
    };
  }

  return {
    suggested: best.id,
    why: `${best.label} — because the brief says ${best.hits.map(h => `"${h}"`).join(', ')}.`,
    musicBedId: suggestBed(effectiveStyle ?? best.id),
  };
}

/**
 * The bed that fits a profile, or null when none does.
 *
 * Scored rather than mapped, so adding a bed or a profile needs no table edit.
 * `endBehavior` agreement is worth more than tempo because the linter checks it
 * and tempo is a preference; a bed that resolves under a profile that fades is a
 * warning every time.
 */
export function suggestBed(styleProfileId: string): string | null {
  let style;
  try {
    style = loadStyleProfile(styleProfileId);
  } catch {
    return null;
  }

  let best: { id: string; score: number } | null = null;
  for (const id of listMusicBeds()) {
    let bed;
    try {
      bed = loadMusicBed(id);
    } catch {
      continue;
    }
    let score = 0;
    if (bed.endBehavior === style.audio.musicEndsWith) score += 2;
    // Whole beats get twitchy above ~120 BPM, so a beat-quantised profile wants
    // a slower bed and a half-bar one can take a faster.
    const wantsFast = style.pacing.baseShotSec <= 2.0;
    if (wantsFast === bed.bpm >= 110) score += 1;
    if (best === null || score > best.score) best = { id, score };
  }
  return best && best.score > 0 ? best.id : null;
}

/**
 * Refuse a choice that does not exist, at submit rather than mid-pipeline.
 *
 * The schema only says these are non-empty strings, so an unknown style profile
 * was accepted, queued, started, and failed two minutes later inside
 * `loadStyleProfile`. The message it eventually produced was perfectly good —
 * but this project's whole discipline is gates in order of cost, and the cheapest
 * possible gate for "is that a real profile" is the list this module already
 * builds for the form.
 *
 * An unavailable adapter set is refused too, and for a sharper reason: on a clone
 * with no `assets/fixtures/`, choosing one is a two-minute wait for a stack trace
 * about a directory nobody mentioned.
 */
export function validateChoices(request: {
  prompt: string;
  durationSec: number;
  styleProfile: string;
  musicBedId: string | null;
  adapters: string;
  quality: string;
}): string | null {
  /*
   * Ask the allocator whether the script carries the duration, before queueing.
   *
   * `ContentTooThin` is thrown rather than warned — workbook step 6, "the honest
   * output is *your script supports 45 seconds*" — and that refusal is right. But
   * arriving two minutes later as a failed job with a stack trace turns a
   * content problem the writer can fix in ten seconds into something that reads
   * like the tool broke.
   *
   * `suggestDuration` is the same computation the allocator will do, and it is
   * free. Asking it here means the answer arrives while the prompt is still in
   * front of the person who can act on it.
   */
  const supported = suggestDuration(request.prompt);
  if (supported === null) {
    return (
      'This script does not carry enough distinct claims for even the 30s minimum. ' +
      'Add material to the brief — a shorter video is not the fix, because the ' +
      'allocator refuses to stretch one idea across a piece rather than pad it.'
    );
  }
  if (request.durationSec > supported) {
    return (
      `This script supports about ${supported}s, not ${request.durationSec}s. ` +
      `Either shorten the target or add another distinct claim: the allocator ` +
      `will refuse to pad it, which is deliberate.`
    );
  }

  const options = formOptions();

  if (!options.styleProfiles.some(s => s.id === request.styleProfile)) {
    return `Unknown style profile "${request.styleProfile}". Available: ${options.styleProfiles.map(s => s.id).join(', ')}.`;
  }
  if (request.musicBedId !== null && !options.musicBeds.some(m => m.id === request.musicBedId)) {
    return `Unknown music bed "${request.musicBedId}". Available: ${options.musicBeds.map(m => m.id).join(', ')}, or none.`;
  }
  /*
   * Asked of the registry, not of the preset list.
   *
   * This used to be `options.adapters.find(a => a.id === request.adapters)`,
   * which could only ever recognise a *named* set and refused every per-kind
   * selection the form now sends. `resolveAdapterSet` accepts both and owns the
   * message naming what is available.
   */
  try {
    resolveAdapterSet(request.adapters);
  } catch (error) {
    return (error as Error).message;
  }

  /*
   * And the reason comes from `unavailableReason` rather than being written out
   * again here. The sentence this replaced said "has no media on disk" and
   * pointed at `assets/fixtures/<name>/` whatever was actually missing, so a
   * selection that only wanted an API key sent people looking for 626 MB of
   * video.
   */
  const why = unavailableReason(request.adapters);
  if (why) {
    return `"${request.adapters}" cannot be used yet: ${why}.`;
  }

  /*
   * `--quality high` over mock media cannot succeed, so it is refused here
   * rather than ninety seconds into one.
   *
   * `scripts/render.ts` throws on that combination unless `--allow-mock` is
   * passed, and the runner deliberately never passes it: the flag exists so a
   * person can say out loud that they meant to publish colour cards, and a
   * button that says it on their behalf is not that person saying it. So the
   * pair is unrenderable by construction — and left ungated it costs a full
   * compose before the refusal, which is the same shape as the unknown-style
   * defect above and wants the same answer.
   */
  // Every kind mocked, not the literal string "mock": `avatar=mock,footage=mock,
  // voice=elevenlabs` still puts colour cards in a deliverable, and an equality
  // test against one spelling could not see it.
  if (request.quality === 'high' && mockSourcedKinds(request.adapters).length === 3) {
    return (
      'High quality is the publish setting, and the pipeline refuses to publish mock media — it ' +
      'would be flat colour cards in a deliverable. Render at draft or standard to judge the cut, ' +
      'or pick real media for a deliverable.'
    );
  }
  return null;
}
