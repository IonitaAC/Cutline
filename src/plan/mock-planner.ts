/**
 * Mock planner — no network, no credentials, deterministic.
 *
 * The same discipline as `src/adapters/mock.ts`, for the same reason (HANDOFF
 * §5): **the mock lies deterministically.** The seed comes from the request and
 * its constraints, so one brief always produces one draft, always fails in the
 * same way, and always recovers on the same attempt. A planner that varied run
 * to run would make Phase 6 golden frames impossible to build on top of, because
 * every re-run would plan a different edit before a single frame was rendered.
 *
 * What it lies about, on purpose:
 *
 *   - **It emits an invalid draft on a seeded fraction of first attempts**
 *     (`INVALID_RATE`). A retry loop that has never fired is not a retry loop,
 *     it is untested code that happens to compile. The defect is chosen from the
 *     failures that a real model actually produces — a malformed scene id, a
 *     headline written as a sentence, a talking-head with no avatar, a first
 *     scene that is not the hook, params quietly rewritten in `meta`.
 *   - **It takes time.** `MOCK_LATENCY=realistic` gives 5 to 25 seconds, which
 *     is what a structured-output call on a prompt this size costs. The default
 *     is near-zero so the eval set runs in a few seconds.
 *
 * What it does *not* do is fail twice on the same brief. Once a correction turn
 * is in the bundle it always returns the clean draft, which models a provider
 * that reads the error it was handed. That is a deliberate simplification and it
 * is the one place this mock is kinder than reality: a real model sometimes
 * fails the retry too. The orchestrator's attempt ceiling exists for that case
 * and is exercised by `llmPlanner` throwing, not by this file.
 */
import type { TemplateId } from '../schema/storyboard.js';
import type { BeatId } from '../beats/library.js';
import { BEATS } from '../beats/library.js';
import type { InformationDensity } from '../schema/edl.js';
import {
  PLANNING_WORDS_PER_SEC,
  MAX_LOCKED_VO_SHARE,
  MIN_SHOT_SEC,
  VO_PAD_ESTIMATE_SEC,
  beatSpeechBudgetSec,
} from './constraints.js';
import { canonicalJson, distinctRequests, sha256 } from '../adapters/cache.js';
import { makeRng, type Rng } from '../util/rng.js';
import { defaultPromptKey, estimateTokens } from './prompts/assemble.js';
import * as copy from './copy.js';
import type {
  PlanCandidate,
  PlanConstraints,
  PlanCost,
  PlanRequest,
  Planner,
  PromptBundle,
  TemplateConstraint,
} from './types.js';

const VERSION = '1';

/** Share of first attempts that come back invalid. Seeded, not random. */
const INVALID_RATE = 0.4;

/** Below this average shot length a profile has no room for a talking head. */
const TALKING_HEAD_MIN_AVERAGE_SEC = 3.0;

/** Shortest voice-over frame in the bank. Below this, no VO scene is planned. */
const MIN_VO_WORDS = 7;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function latencyMs(rng: Rng): number {
  return process.env['MOCK_LATENCY'] === 'realistic'
    ? rng.range(5_000, 25_000)
    : rng.range(20, 120);
}

/* ─────────────── draft shape ─────────────── */

interface MockRequest {
  kind: 'avatar' | 'voice' | 'footage';
  [key: string]: unknown;
}

interface MockScene {
  id: string;
  intent: string;
  weight: string;
  emphasis: string;
  vo: string | null;
  note?: string;
  template: TemplateId;
  slots: Record<string, unknown>;
  generate: MockRequest[];
}

interface MockDraft {
  schemaVersion: number;
  meta: Record<string, unknown>;
  scenes: MockScene[];
}

/* ─────────────── seeding ─────────────── */

/**
 * Attempt-independent seed.
 *
 * Deliberately not `promptKey`: that one hashes the messages, which grow a
 * correction turn on every retry, so it changes between attempts. The defect has
 * to be a property of the *brief*, not of the attempt, or "same prompt, same
 * failure" would not hold across a retry.
 */
function briefSeed(bundle: PromptBundle): string {
  return sha256(canonicalJson({ request: bundle.request, constraints: bundle.constraints }));
}

/* ─────────────── scene planning ─────────────── */

const constraintFor = (c: PlanConstraints, id: TemplateId): TemplateConstraint =>
  c.templates.find(t => t.id === id)!;

const slotCap = (t: TemplateConstraint, slot: string): number => t.slots[slot]?.maxChars ?? 40;

/**
 * One planned shot: which beat it belongs to and what it is made of.
 *
 * The beat comes first and the template second, which is the whole inversion
 * workbook item 12 asks for. Previously the template sequence *was* the plan —
 * `['title-card', ...broll, 'outro-cta']` with a stat-punch on a fixed stride —
 * so every render had the same skeleton and, as the workbook puts it, "whoever's
 * watching them will spot it inside a week".
 */
/* MAX_LOCKED_VO_SHARE and VO_PAD_ESTIMATE_SEC now live in constraints.ts, so
   the planner and `beat.speech-within-budget` grade against one number. */

/**
 * Words a text-bearing shot typically carries, for pricing it before copy exists.
 *
 * Five: a stat headline plus a short support line, or a title without a
 * subtitle. Template caps allow more, but pricing against the cap would refuse
 * text shots the piece can comfortably afford. Under-estimating is the safer
 * error here — `fitTextBudget` trims copy afterwards, so a shot that comes in
 * wordier than five still lands inside the runtime the budget reserved.
 */
const TYPICAL_TEXT_WORDS = 5;

/*
 * `MIN_SHOT_SEC` is **gone**. It was a second 1.08 beside
 * `MIN_SHOT_SEC` in `constraints.ts`, which is the value
 * `beat.speech-within-budget` grades with — the exact drift
 * `beatSpeechBudgetSec`'s own comment warns about, sitting one import away from
 * the thing it warns about. Same number, so collapsing them changes nothing
 * today; it stops the two from diverging on the day somebody retunes one.
 */

/**
 * Share of the runtime the sum of shot floors may claim.
 *
 * Not 1.0: floors are what a shot *cannot go below*, so a piece whose floors
 * exactly equal its runtime has no slack anywhere — every boundary is frozen,
 * quantisation cannot move a cut onto the grid, and `repair` can fund nothing.
 * Leaving a tenth back is what keeps those three able to work.
 */
const RUNTIME_FLOOR_HEADROOM = 0.90;

/*
 * `VO_MEASUREMENT_MARGIN` is gone, and the measurement that removed it is worth
 * keeping.
 *
 * It was introduced as 1.3 — "how much longer measured speech runs than a word
 * count predicts" — and it did fix a ~13% overshoot across every tier. But once
 * real speech existed on disk it turned out to be pointing the wrong way.
 * Measured over the 13 baked Piper clips and the mock's own output:
 *
 *   Piper   2.92–3.46 words/sec  →  0.70–0.82× the duration predicted at 2.4 wps
 *   mock    2.70 words/sec       →  0.89×
 *
 * Both providers speak *faster* than `PLANNING_WORDS_PER_SEC` assumes, so
 * measured speech is consistently **shorter** than the estimate, not longer.
 * A margin that inflates the estimate by 30% was never compensating for
 * measurement error.
 *
 * What it actually did was make each speech shot cost more against the budget,
 * so fewer were admitted. That is a reduction in the VO share wearing the label
 * of a measurement correction — the kind of constant that looks principled and
 * is not, and exactly what Gate 2 flagged.
 *
 * So the two knobs collapse into one that means what it says: 0.35 ÷ 1.3 ≈ 0.27,
 * the same effective budget, one number, honestly named. `PLANNING_WORDS_PER_SEC`
 * stays at 2.4 — over-predicting duration is the safe direction, since the cost
 * of reserving too much is a little less speech and the cost of reserving too
 * little is the target duration, which §8 says loses.
 */

/**
 * A shot averaging this or less carries no readable prose.
 *
 * Not a taste call — it is what `legibilityFloorSec` already enforces from the
 * other side. Every profile's `type.minOnScreenSec` charges a floor plus a
 * per-word rate, so putting four words on a 1.2s proof shot raises that shot's
 * legal minimum above its own band, and the retime pass then has to grow it. The
 * result was a 45s brief running 68s. A fast shot with nothing to read is the
 * intended output here, not a degraded one — the workbook's proof blocks are
 * 0.6–1.2s precisely because they are images, and the numbers live on the
 * `stat-punch` shots between them.
 */
const ATMOSPHERIC_CEILING_SEC = 1.5;

const isVoDriven = (c: PlanConstraints, template: TemplateId): boolean =>
  constraintFor(c, template).durationPolicy === 'vo_driven';

export interface PlannedShot {
  beatId: BeatId;
  beatKey: string;
  shotIndexInBeat: number;
  template: TemplateId;
  informationDensity: InformationDensity;
}

/**
 * Which templates a beat may draw from, narrowed to what this profile can pay
 * for, then chosen by a seeded draw.
 *
 * `talking-head` and `split-focus` are gated on there being room for real
 * speech, exactly as before — they are the scarce shots, each costing an avatar
 * generation and locking time the retime pass cannot negotiate. What changed is
 * that the beat decides *whether such a shot belongs there at all*, rather than
 * a fixed 15%/60% position in the body.
 */
function templatesFor(beatId: BeatId, c: PlanConstraints): TemplateId[] {
  const allowed = BEATS[beatId].allowedTemplates;
  return allowed.filter(id => {
    if (id !== 'talking-head' && id !== 'split-focus') return true;
    const constraint = constraintFor(c, id);
    if (constraint.maxVoWords < MIN_VO_WORDS) return false;
    return id !== 'talking-head' || c.averageShotSec >= TALKING_HEAD_MIN_AVERAGE_SEC;
  });
}

/**
 * Information density from the beat, per the workbook's own pairing of the two
 * tables: a hook or an escalation shot is atmospheric, a reveal shows the
 * product, a proof shot carries a readable number, a breath is a held frame.
 */
function densityFor(beatId: BeatId, template: TemplateId): InformationDensity {
  // These three exist to put words on screen; their whole shot is the text.
  if (template === 'stat-punch' || template === 'title-card' || template === 'outro-cta') return 'text';
  if (beatId === 'reveal') return 'product-hero';
  if (beatId === 'breath') return 'atmospheric';

  /*
   * Derived from the beat's own band rather than listed by name.
   *
   * Workbook item 7 ties shot length to information density, and the density
   * table ties each beat to a length. Read together they decide this: a beat
   * whose shots average at most 1.5s (hook, proof, escalation) cannot hold a
   * readable sentence, so its b-roll is atmospheric by construction. Listing the
   * beats by hand would let the two tables drift the first time one is edited.
   */
  return BEATS[beatId].shots.avgMaxSec <= ATMOSPHERIC_CEILING_SEC ? 'atmospheric' : 'subject';
}

/**
 * Turn the allocation into a shot list.
 *
 * The allocator already decided how many shots each beat carries and how long
 * they run; this only chooses what goes in them. Two constraints shape the
 * choice, and both are the reason the output stops looking identical:
 *
 *  - **no immediate repeat inside a beat**, so a four-shot proof block is not
 *    four b-rolls;
 *  - **`maxConsecutiveSameTemplate` across the whole piece**, enforced by the
 *    existing `repairRuns`, which is kept because it already encodes what
 *    `structure.template-repeat` measures.
 */
function planShots(c: PlanConstraints, rng: Rng): PlannedShot[] {
  const shots: PlannedShot[] = [];

  /*
   * A budget on locked speech, and the reason it has to exist.
   *
   * `talking-head` and `split-focus` are `vo_driven`: their length is whatever
   * the measured voice-over turns out to be, and retime treats that as a fact it
   * cannot negotiate (§8, "VO wins"). The allocator, meanwhile, sized every shot
   * from the density table — a proof shot is 0.6–1.2s. Those two statements are
   * compatible only while vo_driven shots are rare.
   *
   * Without this budget they were not rare: every beat whose palette allowed
   * split-focus drew it freely, and a 45s brief planned 46.5s of locked speech
   * alone, so flexible scenes collapsed to their minimums and the piece ran
   * 96.00s against a 44.5s target — measured, not hypothetical.
   *
   * So speech gets a share of the runtime and the draw stops offering vo_driven
   * templates once it is spent. The share is deliberately under half: the beats
   * that carry most of a piece are proof and escalation, and both want shots far
   * shorter than any sentence.
   */
  /*
   * The budget is **per beat**, not per piece.
   *
   * It used to be `allocation.totalSec * MAX_LOCKED_VO_SHARE` with a single
   * running total, and the loop below walks beats in order — so the first beat
   * whose palette contains a `vo_driven` template spent the whole piece's
   * allowance. Measured across the eval set: every piece put *all* its locked
   * speech in one beat, `tension#1`, and 6 of 86 beats then demanded more
   * runtime than the allocator had given them.
   *
   * `applyAllocation` computes `share = max(0, budget - lockedSec) / flexible`,
   * which is exactly 0 in an overflowing beat, so every flexible shot in it
   * clamps to its floor and `VARIANCE_CYCLE` — workbook item 8 — silently stops
   * applying in the one beat holding the talking head. `fitToTarget` then takes
   * the overrun out of the rest of the piece, which is why the total always came
   * out exact and nothing ever looked wrong.
   */
  /** Piece total, kept for the report. The binding budget is per beat, below. */
  let voSpentSec = 0;

  const voCostSec = (template: TemplateId): number =>
    constraintFor(c, template).maxVoWords / PLANNING_WORDS_PER_SEC + VO_PAD_ESTIMATE_SEC;

  /*
   * The runtime budget, and why speech is not the only thing that needs one.
   *
   * A shot carrying words cannot be shorter than `floor + perWord × words`,
   * whatever the beat allocated it — `legibilityFloorSec` enforces that and
   * retime obeys it. So a text-bearing template costs roughly twice what a
   * captionless b-roll costs, in runtime the piece does not have.
   *
   * Without this budget the palette drew text templates freely, and on a 120s
   * brief that produced 26 stat-punch + 5 title-card + 3 outro-cta out of 67
   * shots. Their floors summed to 126.88s against a 120s target, 60 of 67 shots
   * sat pinned on their floor, and the piece came out 8.79s long with nothing
   * anywhere able to give the time back. That is not something retime or repair
   * can fix — both conserve or reduce, and there was nothing left to take.
   *
   * So every shot is priced at the floor it will impose, and the running total
   * is held under the runtime the allocator is working to. When the budget runs
   * out the draw falls back to captionless b-roll, which is the cheapest shot
   * the pipeline has and, per item 7, exactly what a fast beat wants anyway.
   */
  const floorCostSec = (template: TemplateId, density: InformationDensity): number => {
    // Speech is the most expensive thing a shot can carry and it is the one
    // thing retime cannot compress, so it is priced at what it will actually
    // lock — not at the template's nominal minimum, which is an order of
    // magnitude out. Leaving it at the minimum was why the first version of this
    // budget barely moved the total: three vo_driven shots priced at ~1.2s each
    // were really locking 24.58s between them.
    if (isVoDriven(c, template)) return voCostSec(template);
    const base = Math.max(MIN_SHOT_SEC, constraintFor(c, template).durationRangeSec.min);
    if (density !== 'text') return base;
    return Math.max(base, c.minOnScreenSec.floor + c.minOnScreenSec.perWord * TYPICAL_TEXT_WORDS);
  };

  const runtimeBudgetSec = c.allocation.totalSec * RUNTIME_FLOOR_HEADROOM;
  let floorSpentSec = 0;
  const shotsRemaining = () => c.allocation.totalShots - shots.length;

  for (const beat of c.allocation.beats) {
    const palette = templatesFor(beat.id, c);
    let previous: TemplateId | null = null;

    /*
     * What this beat may lock, from what the allocator actually gave it.
     *
     * Enabled 28 Aug 2026. `beat.speech-within-budget` goes from 8 beats over
     * budget across the eval set to 0. The cost was known and accepted: every
     * draft moves, so the goldens were re-approved and the eval baseline
     * re-cut in the same change.
     */
    let beatVoSpentSec = 0;

    beat.shots.forEach((_shot, i) => {
      // Drop speech templates that no longer fit the budget, before anything
      // else narrows the pool — an exhausted budget is a hard constraint, and
      // "prefer something different" is only a preference.
      const affordable = palette.filter(t => {
        /*
         * Speech may not take so much of this beat that the shots still to come
         * in it cannot clear their floors — that is the `share = 0` case.
         *
         * **This counts only the shots still to come, and that is deliberate as
         * of 28 Aug 2026.** `RELEASE-READINESS.md` recorded the remaining 6
         * over-budget beats as "the planner reserves only for shots after the
         * current one, so floors already spent earlier in a beat go uncounted —
         * an allocator change, not a cap". Counting them as well was tried, and
         * it is measured in `SESSION-LOG-2026-08-28.md` §24: the arithmetic
         * becomes correct and **five of the ten eval pieces lose their
         * voice-over entirely** (`voSegments` 3 -> 0, 2 -> 0, 1 -> 0), because
         * a beat that has already spent most of itself genuinely cannot afford
         * a talking head anywhere in it.
         *
         * So the honest reading is stronger than the note in the gate: the 6
         * are not a counting bug, they are beats the allocator sized too small
         * to hold the speech the piece needs. Fixing them means sizing a
         * speech-bearing beat for its speech, upstream in `allocateSequence` —
         * not tightening this check, which only converts an overflow into
         * silence. §7's verdict stands: a promo with no voice-over is worse
         * than the overflow it was fixing.
         */
        const othersLeftInBeat = beat.shots.length - i - 1;
        const beatVoBudgetSec = beatSpeechBudgetSec(beat.durationSec, othersLeftInBeat, MIN_SHOT_SEC);
        if (isVoDriven(c, t) && beatVoSpentSec + voCostSec(t) > beatVoBudgetSec) return false;
        // Every shot still to come needs at least the cheapest shot's worth of
        // runtime. Spending it here would make the rest of the piece impossible.
        const cost = floorCostSec(t, densityFor(beat.id, t));
        const reserve = Math.max(0, shotsRemaining() - 1) * MIN_SHOT_SEC;
        return floorSpentSec + cost + reserve <= runtimeBudgetSec;
      });
      const usable = affordable.length > 0
        ? affordable
        : palette.filter(t => !isVoDriven(c, t) && densityFor(beat.id, t) !== 'text');
      if (usable.length === 0) usable.push('broll-caption');

      // Prefer something other than the last one used, so a beat reads as a
      // sequence of shots rather than one long take chopped up.
      const fresh = usable.filter(t => t !== previous);
      const pool = fresh.length > 0 ? fresh : usable;
      const template = pool[Math.floor(rng.next() * pool.length) % pool.length]!;
      previous = template;
      if (isVoDriven(c, template)) {
        beatVoSpentSec += voCostSec(template);
        voSpentSec += voCostSec(template);
      }
      floorSpentSec += floorCostSec(template, densityFor(beat.id, template));

      shots.push({
        beatId: beat.id,
        beatKey: beat.key,
        shotIndexInBeat: i,
        template,
        informationDensity: densityFor(beat.id, template),
      });
    });
  }

  /*
   * `structure.hook-first` and `structure.has-cta` are still errors, and they
   * are about templates, not beats. The hook beat's first shot opens the piece
   * and the CTA beat's only shot closes it, so pin those two rather than hope
   * the draw produced them.
   */
  if (shots.length > 0) {
    shots[0]!.template = 'title-card';
    shots[0]!.informationDensity = 'text';
    shots[shots.length - 1]!.template = 'outro-cta';
    shots[shots.length - 1]!.informationDensity = 'text';
  }

  const repaired = repairRuns(shots.map(s => s.template), c.maxConsecutiveSameTemplate);
  return shots.map((shot, i) => ({ ...shot, template: repaired[i]! }));
}

/** Break any run longer than the profile allows. First and last never move. */
function repairRuns(scenes: TemplateId[], limit: number): TemplateId[] {
  const out = [...scenes];
  let run = 1;

  for (let i = 1; i < out.length - 1; i++) {
    if (out[i] !== out[i - 1]) {
      run = 1;
      continue;
    }
    run += 1;
    if (run <= limit) continue;

    const replacement: TemplateId = out[i] === 'stat-punch' ? 'broll-caption' : 'stat-punch';
    out[i] = replacement;
    run = 1;
  }
  return out;
}

const INTENT_CYCLE = ['claim', 'context', 'proof'] as const;

function intentFor(template: TemplateId, index: number, last: number): string {
  if (index === 0) return 'hook';
  if (index === last) return 'cta';
  if (template === 'stat-punch') return 'emphasis';
  if (template === 'talking-head') return 'context';
  if (template === 'split-focus') return 'proof';
  return INTENT_CYCLE[index % INTENT_CYCLE.length]!;
}

function weightFor(template: TemplateId, rng: Rng): string {
  switch (template) {
    case 'title-card':
    case 'stat-punch':
      return 'short';
    case 'outro-cta':
      return 'medium';
    case 'talking-head':
    case 'split-focus':
      return 'medium';
    default:
      // Varied on purpose. A uniform weight is what `rhythm.monotony` reports.
      return (['short', 'medium', 'medium', 'long'] as const)[Math.floor(rng.next() * 4) % 4]!;
  }
}

function emphasisFor(template: TemplateId, index: number, last: number, rng: Rng): string {
  if (index === 0 || index === last || template === 'stat-punch') return 'high';
  if (template === 'broll-caption') return rng.chance(0.25) ? 'low' : 'medium';
  return 'medium';
}

const NOTES: Record<string, Record<string, string>> = {
  ro: {
    hook: 'Deschidere tăcută. Două elemente de text, nu trei.',
    stat: 'Instrument de ritm. Rupe seria de b-roll fără să coste un clip generat.',
    vo: 'Scenă vo_driven: durata vine din vocea măsurată, nu din curba de ritm.',
    cta: 'Închidere de brand, fixă.',
  },
  en: {
    hook: 'Silent open. Two text elements, not three.',
    stat: 'Pacing instrument. Breaks the b-roll run without costing a generated clip.',
    vo: 'vo_driven scene: the duration comes from the measured voice, not the pacing curve.',
    cta: 'Fixed brand close.',
  },
};

/* ─────────────── draft assembly ─────────────── */

function footageRequest(
  deck: copy.CopyDeck,
  rng: Rng,
  index: number,
  aspect: string,
  seconds: number,
): MockRequest {
  const motion = (['slow', 'slow', 'dynamic', 'static'] as const)[Math.floor(rng.next() * 4) % 4]!;
  return {
    kind: 'footage',
    prompt: deck.footagePrompt(index),
    options: {
      requestedDurationSec: Math.min(10, Math.max(2, Math.round(seconds))),
      motion,
      aspect,
    },
    assetId: null,
    jobId: null,
  };
}

function avatarRequest(script: string, language: string, rng: Rng): MockRequest {
  const tone = (['professional', 'energetic', 'warm'] as const)[Math.floor(rng.next() * 3) % 3]!;
  return {
    kind: 'avatar',
    script,
    options: { voiceId: 'default', language, tone },
    assetId: null,
    jobId: null,
  };
}

function buildDraft(request: PlanRequest, c: PlanConstraints, rng: Rng): MockDraft {
  const brief = copy.readBrief(request.prompt, request.language);
  const deck = new copy.CopyDeck(brief, rng);
  const notes = NOTES[request.language]!;
  const planned = planShots(c, rng);
  const last = planned.length - 1;
  const scenes: MockScene[] = [];

  planned.forEach((shot, index) => {
    const template = shot.template;
    const t = constraintFor(c, template);
    const id = `s${index + 1}`;
    const base = {
      id,
      intent: intentFor(template, index, last),
      weight: weightFor(template, rng),
      emphasis: emphasisFor(template, index, last, rng),
      // The beat model. `burst` stays false: workbook item 6 is explicit that
      // the flash-frame exemption "only applies if a client puts the prompt
      // input of creating the video says it", and nothing here asks.
      beatId: shot.beatId,
      informationDensity: shot.informationDensity,
      burst: false,
    };

    switch (template) {
      case 'title-card':
        scenes.push({
          ...base,
          vo: null,
          note: notes['hook']!,
          template,
          // Kicker plus title is two on-screen elements, which is the cap in
          // every shipped profile. A subtitle here would be a third.
          slots: {
            kicker: deck.kicker(slotCap(t, 'kicker')),
            title: deck.title(slotCap(t, 'title')),
          },
          generate: [],
        });
        break;

      case 'stat-punch': {
        const pair = deck.stat(slotCap(t, 'headline'), slotCap(t, 'support'), t.maxTextWords);
        scenes.push({
          ...base,
          vo: null,
          note: notes['stat']!,
          template,
          slots: pair.support === undefined
            ? { headline: pair.headline }
            : { headline: pair.headline, support: pair.support },
          generate: [],
        });
        break;
      }

      case 'talking-head': {
        const vo = deck.voiceOver(index, t.maxVoWords)!;
        scenes.push({
          ...base,
          vo,
          note: notes['vo']!,
          template,
          // No lower third. A planner that has not been given a name and a role
          // has no business inventing a person for a video that goes out under
          // someone's brand.
          slots: { showCaptions: true },
          generate: [avatarRequest(vo, request.language, rng)],
        });
        break;
      }

      case 'split-focus': {
        const vo = deck.voiceOver(index, t.maxVoWords)!;
        scenes.push({
          ...base,
          vo,
          note: notes['vo']!,
          template,
          slots: {
            caption: deck.caption(index, slotCap(t, 'caption')),
            layout: '60-40',
            avatarSide: rng.chance(0.5) ? 'left' : 'right',
          },
          generate: [
            avatarRequest(vo, request.language, rng),
            footageRequest(deck, rng, index, request.aspect, t.durationRangeSec.max),
          ],
        });
        break;
      }

      case 'outro-cta':
        scenes.push({
          ...base,
          vo: null,
          note: notes['cta']!,
          template,
          slots: {
            tagline: deck.tagline(slotCap(t, 'tagline')),
            cta: deck.cta(slotCap(t, 'cta')),
          },
          generate: [],
        });
        break;

      default: {
        /*
         * An atmospheric shot carries no caption.
         *
         * `caption` is optional in the slot schema, and omitting it is what lets
         * a proof or escalation shot actually run at the 0.6–1.2s the density
         * table asks for: `legibilityFloorSec` charges floor + per-word against
         * every filled text slot, so a caption here would raise this shot's legal
         * minimum above its own band and force retime to grow it.
         */
        const atmospheric = shot.informationDensity === 'atmospheric';
        scenes.push({
          ...base,
          vo: null,
          template,
          slots: atmospheric
            ? { captionPosition: 'lower-third' }
            : {
                caption: deck.caption(index, slotCap(t, 'caption')),
                // A fast profile puts the caption in the middle of frame, where
                // it is read at a glance; a slower one uses the lower third.
                captionPosition: c.averageShotSec < 2.6 ? 'center' : 'lower-third',
              },
          generate: [
            footageRequest(deck, rng, index, request.aspect, t.durationRangeSec.max),
          ],
        });
        break;
      }
    }
  });

  for (const scene of scenes) {
    fitTextBudget(scene, constraintFor(c, scene.template), c.maxTextSlotsPerScene);
  }
  enforceClipCeiling(scenes, c, deck);
  /*
   * After the ceiling, deliberately. `enforceClipCeiling` *creates* stat-punches
   * by downgrading b-roll, and those need backgrounds too — running first would
   * leave exactly the shots it just made bare. Running second is safe because
   * borrowing adds no distinct cache key, which is the thing the ceiling counts.
   */
  assignBorrowedBackgrounds(scenes, c);

  return {
    schemaVersion: 1,
    meta: {
      title: request.title ?? deck.title(120),
      targetDurationSec: request.targetDurationSec,
      language: request.language,
      aspect: request.aspect,
      styleProfile: request.styleProfile,
      musicBedId: request.musicBedId,
    },
    scenes,
  };
}

/**
 * The order optional slots are given up in when a scene is over its word budget.
 *
 * The last entry of each list is the slot the template exists to show, so it is
 * shortened rather than dropped. Everything before it is decoration that a
 * reviewer would cut first anyway: a stat-punch is the number, not the sentence
 * under it.
 */
const SLOT_SACRIFICE_ORDER: Record<TemplateId, string[]> = {
  'title-card': ['subtitle', 'kicker', 'title'],
  'talking-head': ['lowerThirdRole', 'lowerThirdName'],
  'broll-caption': ['caption'],
  'split-focus': ['caption'],
  'stat-punch': ['support', 'headline'],
  'outro-cta': ['tagline', 'cta'],
};

/**
 * Bring a scene's on-screen text inside what the profile can actually show.
 *
 * Two caps, and both map to *post-retime* errors — `text.min-on-screen` and
 * `text.simultaneous` — which means they fire after generation has been paid
 * for. No pre-generation rule catches either, because before retime nobody
 * knows how long the shot will be. So the planner carries the responsibility:
 * copy that cannot be held on screen long enough to read, or crowded onto a
 * frame that cannot hold it, is copy that should never have been written.
 */
function fitTextBudget(scene: MockScene, t: TemplateConstraint, maxSlots: number): void {
  const words = (value: unknown): number =>
    typeof value === 'string' ? copy.wordCount(value) : 0;

  const filled = (): string[] =>
    Object.keys(t.slots).filter(slot => words(scene.slots[slot]) > 0);

  const total = (): number =>
    filled().reduce((sum, slot) => sum + words(scene.slots[slot]), 0);

  const order = SLOT_SACRIFICE_ORDER[scene.template];
  for (let i = 0; i < order.length - 1; i++) {
    if (total() <= t.maxTextWords && filled().length <= maxSlots) break;
    delete scene.slots[order[i]!];
  }

  // Still over budget: shorten what is left, which is the slot the template is
  // about and therefore the one thing that cannot be dropped.
  const survivor = order[order.length - 1]!;
  const text = scene.slots[survivor];
  if (total() > t.maxTextWords && typeof text === 'string') {
    scene.slots[survivor] = text.split(/\s+/).slice(0, Math.max(1, t.maxTextWords)).join(' ');
  }
}

/**
 * `gen.cost-ceiling` is an error-severity rule, so overshooting it stops the run
 * before anything is generated. Converting the trailing b-roll scenes to
 * stat-punch is the cheapest way down: a stat-punch needs no generated asset and
 * keeps the scene count, so the retime pass still lands on the target duration.
 */
/**
 * Give a text-only shot something to stand on, without generating anything.
 *
 * ## The problem this closes
 *
 * `stat-punch` and `title-card` declare footage as `optional` in their manifests
 * and were handed none, so across the ten eval cases **124 of 311 scenes were
 * type on a flat plate** — 36-56% of every piece, in runs of up to three. The
 * workbook's item 4 named this from the other end ("big number showcase … there
 * shouldn't be a rigid template that every video looks identical"); Stage 1
 * answered the timing half of it and this is the visual half.
 *
 * ## Why borrowing rather than generating
 *
 * A purpose-made clip per shot measures +77% requests and +47% spend, and it
 * removes `enforceClipCeiling`'s only lever — `event-recap` already sits exactly
 * on `rapid-trailer`'s 24-clip ceiling. Borrowing is free instead: the runner
 * collapses identical cache keys into one job with several claims, so the whole
 * group costs one generation. And a stat card over a continuation of the shot
 * beside it is an editorial choice rather than a compromise — it reads as one
 * piece, which is the complaint this is answering.
 *
 * ## Eligibility is data, not a list of template names
 *
 * A scene may borrow exactly when its manifest says it accepts optional footage.
 * `outro-cta` declares `optional: []` and so excludes itself without being named
 * here — which matters, because its own header calls it deliberately asset-free.
 * `TemplateConstraint.optional` has been carried since the constraints were
 * written and read by nothing; this is its first reader.
 *
 * ## The group shares one request, at the longest duration in it
 *
 * The donor's request is not copied. `footageRequest` clamps
 * `requestedDurationSec` to the *template's* ceiling, so a 2s b-roll request
 * pasted onto a 3s stat-punch would ask for a clip shorter than the shot — and
 * `renderMedia` holds the last frame past the source's end, so the tail would
 * freeze. Instead the donor and all its borrowers are rewritten to one request
 * carrying the maximum duration across the group: still one cache key, and long
 * enough for every claimant.
 */
function assignBorrowedBackgrounds(scenes: MockScene[], c: PlanConstraints): void {
  if (c.backgroundPolicy !== 'reuse') return;

  const takesOptionalFootage = (scene: MockScene): boolean =>
    constraintFor(c, scene.template).optional.some(o => o.kind === 'footage' && o.count > 0);

  const footageOf = (scene: MockScene): MockRequest | null =>
    scene.generate.find(g => g.kind === 'footage') ?? null;

  const wants = (i: number): boolean =>
    takesOptionalFootage(scenes[i]!) && footageOf(scenes[i]!) === null;

  /** Nearest scene already carrying footage. Backward first, then forward. */
  const donorFor = (i: number): number => {
    for (let j = i - 1; j >= 0; j--) if (footageOf(scenes[j]!)) return j;
    for (let j = i + 1; j < scenes.length; j++) if (footageOf(scenes[j]!)) return j;
    return -1;
  };

  // Borrowers per donor, so each group can be settled on one shared request.
  const groups = new Map<number, number[]>();
  for (let i = 0; i < scenes.length; i++) {
    if (!wants(i)) continue;
    const donor = donorFor(i);
    // No footage anywhere in the piece. Measured across the eval set this never
    // happens — every one of the 124 shots has a neighbour on one side or the
    // other — but a brief that plans to nothing but text would land here, and a
    // flat plate is the correct answer then rather than a crash.
    if (donor < 0) continue;
    groups.set(donor, [...(groups.get(donor) ?? []), i]);
  }

  for (const [donor, borrowers] of groups) {
    const source = footageOf(scenes[donor]!)!;
    const seconds = Math.max(
      Number((source.options as { requestedDurationSec: number }).requestedDurationSec),
      ...borrowers.map(i => constraintFor(c, scenes[i]!.template).durationRangeSec.max),
    );
    const shared: MockRequest = {
      ...source,
      options: {
        ...(source.options as Record<string, unknown>),
        requestedDurationSec: Math.min(10, Math.max(2, Math.round(seconds))),
      },
    };

    // The donor is rewritten too. If it kept its own shorter request the group
    // would hold two cache keys and pay for two clips.
    scenes[donor]!.generate = scenes[donor]!.generate.map(g => (g.kind === 'footage' ? shared : g));
    for (const i of borrowers) scenes[i]!.generate = [shared, ...scenes[i]!.generate];
  }
}

function enforceClipCeiling(scenes: MockScene[], c: PlanConstraints, deck: copy.CopyDeck): void {
  if (c.maxGenerativeClips === null) return;

  // Distinct requests, not raw ones — the same meter `gen.cost-ceiling` uses, and
  // for the same reason: two scenes asking for the identical clip are one job.
  const count = (): number => distinctRequests(scenes);
  const stat = constraintFor(c, 'stat-punch');

  for (let i = scenes.length - 2; i >= 1 && count() > c.maxGenerativeClips; i--) {
    const scene = scenes[i]!;
    if (scene.template !== 'broll-caption') continue;
    const pair = deck.stat(slotCap(stat, 'headline'), slotCap(stat, 'support'), stat.maxTextWords);
    scene.template = 'stat-punch';
    scene.intent = 'emphasis';
    scene.weight = 'short';
    scene.emphasis = 'high';
    scene.slots = pair.support === undefined
      ? { headline: pair.headline }
      : { headline: pair.headline, support: pair.support };
    scene.generate = [];
  }
}

/* ─────────────── seeded defects ─────────────── */

interface Defect {
  id: string;
  /** What a reviewer would call it, recorded on the candidate for the report. */
  describe: string;
  applies(draft: MockDraft): boolean;
  inject(draft: MockDraft): void;
}

const DEFECTS: Defect[] = [
  {
    id: 'scene-id-format',
    describe: 'scene id written as "scene-3" instead of "s3" (schema)',
    applies: d => d.scenes.length >= 3,
    inject: d => {
      d.scenes[2]!.id = 'scene-3';
    },
  },
  {
    id: 'stat-headline-sentence',
    describe: 'stat-punch headline written as a sentence, over 16 chars (schema)',
    applies: d => d.scenes.some(s => s.template === 'stat-punch'),
    inject: d => {
      const scene = d.scenes.find(s => s.template === 'stat-punch')!;
      scene.slots['headline'] = 'Peste trei milioane de avatare';
    },
  },
  {
    id: 'talking-head-without-avatar',
    describe: 'talking-head carrying a voice request instead of an avatar (schema)',
    applies: d => d.scenes.some(s => s.template === 'talking-head'),
    inject: d => {
      const scene = d.scenes.find(s => s.template === 'talking-head')!;
      const avatar = scene.generate[0]!;
      scene.generate = [
        {
          kind: 'voice',
          text: String(avatar['script'] ?? scene.vo ?? '...'),
          options: { voiceId: 'default', language: 'ro', speed: 1 },
          assetId: null,
          jobId: null,
        },
      ];
    },
  },
  {
    id: 'first-scene-not-hook',
    describe: 'opening scene given intent "context" (lint: structure.hook-first)',
    applies: d => d.scenes.length > 0,
    inject: d => {
      d.scenes[0]!.intent = 'context';
    },
  },
  {
    id: 'trailing-scene-after-cta',
    describe: 'an extra b-roll scene appended after the outro (lint: structure.has-cta)',
    applies: d => d.scenes.length >= 2,
    inject: d => {
      const template = d.scenes.find(s => s.template === 'broll-caption');
      if (!template) return;
      d.scenes.push({
        ...structuredClone(template),
        id: `s${d.scenes.length + 1}`,
        intent: 'claim',
      });
    },
  },
  {
    id: 'meta-duration-drift',
    describe: 'meta.targetDurationSec rewritten away from the run parameter (contract)',
    applies: d => typeof d.meta['targetDurationSec'] === 'number',
    inject: d => {
      d.meta['targetDurationSec'] = (d.meta['targetDurationSec'] as number) + 5;
    },
  },
];

/** Ids a caller can force through `MOCK_PLANNER_DEFECT`. */
export const DEFECT_IDS: string[] = DEFECTS.map(d => d.id);

/**
 * The defect this brief is fated to produce, or null. Stable across attempts.
 *
 * `MOCK_PLANNER_DEFECT` overrides the draw, in the same spirit as `MOCK_LATENCY`
 * in the adapter mocks: which defect a given brief happens to draw is a property
 * of its hash, and "the gate that catches a lint-level defect is exercised"
 * should not depend on that. `none` suppresses defects entirely.
 */
function plannedDefect(seed: string, draft: MockDraft): Defect | null {
  const forced = process.env['MOCK_PLANNER_DEFECT'];
  if (forced === 'none') return null;
  if (forced) {
    const defect = DEFECTS.find(d => d.id === forced);
    if (!defect) {
      throw new Error(`MOCK_PLANNER_DEFECT="${forced}" is not a known defect. One of: ${DEFECT_IDS.join(', ')}`);
    }
    return defect.applies(draft) ? defect : null;
  }

  const rng = makeRng(`${seed}:defect`);
  if (!rng.chance(INVALID_RATE)) return null;

  const applicable = DEFECTS.filter(d => d.applies(draft));
  if (applicable.length === 0) return null;
  return applicable[Math.floor(rng.next() * applicable.length) % applicable.length]!;
}

/* ─────────────── the planner ─────────────── */

export const mockPlanner: Planner = {
  id: 'mock-planner',
  version: VERSION,

  promptKey: bundle => defaultPromptKey('mock-planner', VERSION, bundle),

  estimateCost: (bundle): PlanCost => ({
    // Input plus a storyboard-sized completion. Zero dollars: nothing is called.
    tokens: estimateTokens(bundle) + 2_000,
    usd: 0,
  }),

  async plan(bundle: PromptBundle): Promise<PlanCandidate> {
    const startedAt = Date.now();
    const seed = briefSeed(bundle);

    await sleep(latencyMs(makeRng(`${seed}:${bundle.attempt}:latency`)));

    const draft = buildDraft(bundle.request, bundle.constraints, makeRng(`${seed}:content`));
    const notes: string[] = [];

    // Corrections present means this is a retry, and a retry always returns the
    // clean draft. See the header: this is the mock's one deliberate kindness.
    const defect = bundle.corrections.length === 0 ? plannedDefect(seed, draft) : null;
    if (defect) {
      defect.inject(draft);
      notes.push(`seeded defect injected: ${defect.describe}`);
    } else if (bundle.corrections.length > 0) {
      notes.push(`corrected after ${bundle.corrections.length} rejected attempt(s)`);
    }

    return {
      raw: draft,
      plannerId: mockPlanner.id,
      plannerVersion: VERSION,
      attempt: bundle.attempt,
      latencyMs: Date.now() - startedAt,
      notes,
    };
  },
};
