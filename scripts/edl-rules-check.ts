/**
 * Every `edl` rule, forced to fire once.
 *
 *   npx tsx scripts/edl-rules-check.ts
 *
 * ## Why this exists
 *
 * Twelve rules were written in one sitting and six of them had never been
 * observed firing. `report.edl.json` shows which ones a real run happens to
 * trigger, and a real run does not trigger the interesting half: nothing in the
 * eval set has a hook that overruns 4s, a caption over 42 characters, or a
 * directional transition between disagreeing motion, because the planner is
 * built not to produce those. So the rules that guard against the worst output
 * are exactly the ones with no evidence they work.
 *
 * `src/plan/mock-planner.ts` makes the argument for this file: "A retry loop
 * that has never fired is not a retry loop, it is untested code that happens to
 * compile." Same for a validator. `examples/broken.storyboard.json` does this
 * job for the pre-generation phase; the `edl` phase had no equivalent because
 * its rules read *durations*, which a draft does not have — so the defect has to
 * be built at the resolved layer, which is what this does.
 *
 * ## What a pass means
 *
 * Only that the rule fires on a storyboard exhibiting the defect it names, and
 * stays quiet on one that does not. That is a smoke test for wiring and
 * predicates, not a judgement about whether the threshold is right — the
 * thresholds are §14's business and live in the profile.
 *
 * Exit 1 if any rule cannot be triggered, or fires on the clean baseline.
 */
import { EDL_RULES } from '../src/lint/rules.edl.js';
import type { LintContext } from '../src/lint/types.js';
import type { SceneResolved, StoryboardResolved } from '../src/schema/storyboard.js';
import { loadStyleProfile } from '../src/style/loader.js';
import { loadMusicBed } from '../src/music/loader.js';
import type { MusicBed } from '../src/schema/music.js';

const style = loadStyleProfile('hype-trailer');
let music: MusicBed | null = null;
try {
  music = loadMusicBed('bed-hype-01');
} catch {
  music = null;
}

/* ─────────────── a clean baseline to mutate ─────────────── */

let counter = 0;
function shot(over: Partial<SceneResolved> = {}): SceneResolved {
  counter += 1;
  return {
    id: `s${counter}`,
    template: 'broll-caption',
    intent: 'proof',
    emphasis: 'medium',
    slots: { captionPosition: 'lower-third' },
    vo: null,
    startSec: 0,
    durationSec: 1.6,
    durationPolicy: 'asset_driven',
    transitionIn: { type: 'cut', durationSec: 0 },
    assets: [],
    captions: [],
    beatId: 'proof',
    beatKey: 'proof#1',
    shotIndexInBeat: 0,
    sourceInSec: 0,
    sourceOutSec: 1.6,
    onBeatOffsetFrames: null,
    informationDensity: 'subject',
    burst: false,
    scrim: { targetContrast: 4.5, shape: 'radial' },
    ...over,
  } as SceneResolved;
}

/** Lay scenes end to end and rebuild the beat spans from their `beatKey` runs. */
function assemble(scenes: SceneResolved[]): StoryboardResolved {
  let cursor = 0;
  for (const s of scenes) {
    s.startSec = Math.round(cursor * 1000) / 1000;
    cursor += s.durationSec;
  }
  const beats: StoryboardResolved['beats'] = [];
  for (const s of scenes) {
    const last = beats[beats.length - 1];
    if (last && last.key === s.beatKey) {
      last.durationSec = Math.round((s.startSec + s.durationSec - last.startSec) * 1000) / 1000;
      last.sceneIds.push(s.id);
      continue;
    }
    beats.push({
      key: s.beatKey, beatId: s.beatId, startSec: s.startSec,
      durationSec: s.durationSec, sceneIds: [s.id], snappedToSection: false,
    });
  }
  return {
    schemaVersion: 1, runId: 'edl-rules-check', version: 1,
    meta: {
      title: 'check', targetDurationSec: 30, language: 'en', aspect: '16:9',
      styleProfile: style.id, musicBedId: music ? music.id : null,
    },
    totalDurationSec: Math.round(cursor * 1000) / 1000,
    music: music ? { bedId: music.id, path: music.path, gainDb: -18, duckUnderVo: true } : null,
    scenes, tier: 'B', beats, audioEvents: [],
  } as StoryboardResolved;
}

/**
 * A structurally sound 30s piece: hook by 4s, a CTA at 10% of runtime, a breath,
 * a re-hook inside the gap ceiling, shots inside their bands and varying by more
 * than the neighbour rule wants. Every case below is this, with one thing broken.
 */
function baseline(): SceneResolved[] {
  counter = 0;
  const s: SceneResolved[] = [
    shot({ beatId: 'hook', beatKey: 'hook#1', durationSec: 1.4, informationDensity: 'atmospheric', shotIndexInBeat: 0 }),
    shot({ beatId: 'hook', beatKey: 'hook#1', durationSec: 1.1, informationDensity: 'atmospheric', shotIndexInBeat: 1 }),
    shot({ beatId: 'tension', beatKey: 'tension#1', durationSec: 2.4, shotIndexInBeat: 0 }),
    shot({ beatId: 'tension', beatKey: 'tension#1', durationSec: 1.7, shotIndexInBeat: 1 }),
    shot({ beatId: 'reveal', beatKey: 'reveal#1', durationSec: 3.6, informationDensity: 'product-hero', shotIndexInBeat: 0 }),
    shot({ beatId: 'proof', beatKey: 'proof#1', durationSec: 1.5, informationDensity: 'atmospheric', shotIndexInBeat: 0 }),
    shot({ beatId: 'proof', beatKey: 'proof#1', durationSec: 1.15, informationDensity: 'atmospheric', shotIndexInBeat: 1 }),
    shot({ beatId: 'breath', beatKey: 'breath#1', durationSec: 4.2, informationDensity: 'atmospheric', shotIndexInBeat: 0 }),
    // 1.45 then 1.15: a re-hook shot has to stay inside its own 0.8-1.5s row
    // *and* differ from its neighbour by more than 10%. Satisfying one by
    // stretching it broke the other, twice, which is the tension item 6 and
    // item 8 create between them and is worth the baseline demonstrating.
    shot({ beatId: 're-hook', beatKey: 're-hook#1', durationSec: 1.45, informationDensity: 'atmospheric', shotIndexInBeat: 0 }),
    shot({ beatId: 'proof', beatKey: 'proof#2', durationSec: 1.15, informationDensity: 'atmospheric', shotIndexInBeat: 0 }),
    shot({ beatId: 'proof', beatKey: 'proof#2', durationSec: 1.5, informationDensity: 'atmospheric', shotIndexInBeat: 1 }),
    shot({ beatId: 'escalation', beatKey: 'escalation#1', durationSec: 1.25, informationDensity: 'atmospheric', shotIndexInBeat: 0 }),
    shot({ beatId: 'escalation', beatKey: 'escalation#1', durationSec: 1.6, informationDensity: 'atmospheric', shotIndexInBeat: 1 }),
    shot({
      beatId: 'cta', beatKey: 'cta#1', template: 'outro-cta', durationSec: 3.0,
      informationDensity: 'text', durationPolicy: 'fixed_range',
      slots: { cta: 'Start now' }, shotIndexInBeat: 0,
    }),
  ];
  return s;
}

/* ─────────────── the cases ─────────────── */

interface Case { ruleId: string; why: string; build(): SceneResolved[] }

const CASES: Case[] = [
  {
    ruleId: 'beat.hook-by-4s',
    why: 'hook runs to 6.5s; the deadline is 4.0s absolute at every runtime',
    build: () => { const s = baseline(); s[0]!.durationSec = 3.4; s[1]!.durationSec = 3.1; return s; },
  },
  {
    ruleId: 'beat.cta-share',
    why: 'CTA is 0.9s, under both 8% of runtime and the 2.5s absolute floor',
    build: () => { const s = baseline(); s[s.length - 1]!.durationSec = 0.9; return s; },
  },
  {
    ruleId: 'shot.count-sanity',
    why: 'four shots across ~30s, far under the 15-per-30s floor',
    build: () => { const s = baseline(); return [s[0]!, s[4]!, s[7]!, s[s.length - 1]!]; },
  },
  {
    ruleId: 'shot.neighbour-variance',
    why: 'two adjacent shots within 10% of each other',
    build: () => { const s = baseline(); s[5]!.durationSec = 1.50; s[6]!.durationSec = 1.52; return s; },
  },
  {
    ruleId: 'shot.density-vs-content',
    why: 'an atmospheric shot held for 5.5s, well past its band',
    build: () => { const s = baseline(); s[5]!.durationSec = 5.5; return s; },
  },
  {
    ruleId: 'text.read-time',
    why: 'a caption of 96 characters, over the 42-per-line x 2-line cap',
    build: () => {
      const s = baseline();
      s[2]!.slots = {
        caption: 'A caption written far past any reasonable reading speed cap, which is exactly the point here.',
        captionPosition: 'lower-third',
      };
      s[2]!.informationDensity = 'text';
      return s;
    },
  },
  {
    ruleId: 'transition.motion-match',
    why: 'push-left between shots whose motion tags disagree',
    build: () => {
      const s = baseline();
      s[2]!.assets = [asset('dynamic')];
      s[3]!.assets = [asset('static')];
      s[3]!.transitionIn = { type: 'push-left', durationSec: 0.4 };
      return s;
    },
  },
  {
    ruleId: 'transition.duration-consistency',
    why: 'the same fade runs 0.20s in one place and 0.90s in another',
    build: () => {
      const s = baseline();
      s[3]!.transitionIn = { type: 'fade', durationSec: 0.20 };
      s[6]!.transitionIn = { type: 'fade', durationSec: 0.90 };
      return s;
    },
  },
  {
    ruleId: 'beat.max-share',
    why: 'one beat swallows over 20% of the runtime',
    build: () => { const s = baseline(); s[7]!.durationSec = 12.0; return s; },
  },
  {
    ruleId: 'beat.rehook-gap',
    why: 'over 20s of tension between two re-engagement beats',
    // `tension`, not `reveal`: reveal has reEngages: true, so stretching it just
    // moves an anchor and the gap never opens. Cost an attempt to notice.
    build: () => { const s = baseline(); s[2]!.durationSec = 26.0; return s; },
  },
  {
    ruleId: 'beat.breath-cadence',
    why: 'a 90s runtime with a single breath beat',
    build: () => { const s = baseline(); s[4]!.durationSec = 62.0; return s; },
  },
  {
    ruleId: 'rhythm.act-boundary-nudge',
    why: 'the cut into a re-hook sits 9 frames off the grid',
    build: () => { const s = baseline(); s[8]!.onBeatOffsetFrames = 9; return s; },
  },
];

function asset(motion: string) {
  return {
    assetId: `a-${motion}`, kind: 'footage' as const, path: 'x.mp4',
    durationSec: 6, width: 1920, height: 1080, hasAudio: false, motion,
  } as never;
}

function fired(ruleId: string, scenes: SceneResolved[]): boolean {
  const ctx: LintContext = { phase: 'edl', style, resolved: assemble(scenes), music };
  const rule = EDL_RULES.find(r => r.id === ruleId);
  if (!rule) throw new Error(`No rule "${ruleId}" in EDL_RULES`);
  return rule.check(ctx).length > 0;
}

/* ─────────────── run ─────────────── */

// The harness reports tier B. Tier A exempts `beat.max-share` by design, so a
// tier-A baseline can never exercise it — that was a fault in this file, not in
// the rule.
const covered = new Set(CASES.map(c => c.ruleId));
const missing = EDL_RULES.filter(r => !covered.has(r.id)).map(r => r.id);

let failures = 0;
console.log(`${EDL_RULES.length} edl rule(s), ${CASES.length} case(s)\n`);

for (const c of CASES) {
  const triggered = fired(c.ruleId, c.build());
  const quiet = !fired(c.ruleId, baseline());
  const ok = triggered && quiet;
  if (!ok) failures += 1;
  const detail = !triggered ? 'DID NOT FIRE on its own defect'
    : !quiet ? 'fires on the clean baseline too'
    : c.why;
  console.log(`  ${ok ? '✓' : '✗'} ${c.ruleId.padEnd(34)} ${detail}`);
}

if (missing.length > 0) {
  console.log(`\n${missing.length} rule(s) with no case, so still unverified:`);
  for (const id of missing) console.log(`  · ${id}`);
  failures += missing.length;
}

console.log('');
if (failures > 0) {
  console.log(`${failures} rule(s) unverified. A validator nobody has seen fire is not a validator.`);
  process.exit(1);
}
console.log('every edl rule fires on its own defect and stays quiet on a clean timeline');
