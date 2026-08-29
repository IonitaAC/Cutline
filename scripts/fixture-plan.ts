/**
 * What a fixture library has to contain — the contract between this repo and the
 * bake scripts in `tools/local-gen/`.
 *
 *   npx tsx scripts/fixture-plan.ts                       # the ten eval prompts
 *   npx tsx scripts/fixture-plan.ts --adapters fixture-ltx
 *   npx tsx scripts/fixture-plan.ts --draft examples/trailer-en.storyboard.json
 *   npx tsx scripts/fixture-plan.ts --out plan.json
 *
 * ## Why this exists rather than the bake scripts working it out
 *
 * Speech fixtures are matched **exactly**, on `contentKey` — see the two-lookup-
 * modes note in `src/schema/fixtures.ts`. So a bake script has to produce
 * precisely the same key that `src/adapters/fixture.ts` will later look up, from
 * Python, for every sentence in the corpus.
 *
 * Two implementations of that hash would be two implementations of it, and they
 * would drift. When they drifted the symptom would not be an error: it would be
 * `selectEntry` throwing "no voice for contentKey …" on some subset of scenes,
 * days later, with nothing obviously wrong in either file. So the key is
 * computed once, here, by importing the same function the adapter uses, and the
 * bake scripts read the answer.
 *
 * This is the same reasoning that put `composeCase` in `scripts/golden.ts`
 * behind a subprocess call to `generate.ts` rather than a second in-process
 * pipeline: one definition, consulted, not re-derived.
 *
 * ## What it emits
 *
 * Every generation request the corpus will make, deduplicated by content key,
 * with the text or prompt spelled out. Voice and avatar entries are mandatory:
 * one per key, or the run fails.
 *
 * Footage entries used to be purely advisory — footage is picked from a
 * tag-filtered pool, so a library only needs *enough* clips, not one per prompt.
 * As of Stage 1 they are also the bake list: `bake-footage-ltx.py` generates one
 * clip per footage key so that `selectEntry`'s exact-match branch fires and a
 * scene gets footage its own prompt asked for (workbook item 5), instead of
 * whatever the pool handed it. The pool path still works and is still what a
 * library of stock clips uses.
 *
 * ## The item-22 prompt lock (plan §9, amendment A7)
 *
 * Item 22 asks for a locked focal length, time of day and colour palette in the
 * shot prompt, so the models drift less between shots. That lock lives in
 * `src/plan/prompts/shot-prompt.ts` and is **imported** here, never re-declared:
 * placed in a bake script it would evaporate the day Kling keys arrive, which is
 * the one event this architecture exists to survive. It is the same rule as the
 * content key itself — one definition, consulted, not re-derived.
 *
 * What this file must never do is *change a prompt before hashing it*. The key
 * has to be the key `src/adapters/fixture.ts` will compute from the live request
 * at generation time, or the bake produces clips nothing ever matches — a silent
 * miss that degrades to pool selection and looks like nothing at all. So
 * `contentKey` is taken from the request exactly as planned, and the locked text
 * is emitted **alongside** it as `bakePrompt`, with `lockAlreadyApplied` saying
 * whether the planner had already applied it upstream. When the planner does,
 * the two are equal and the lock is genuinely inside the key. When it does not,
 * `bakePrompt` still steers the bake and the report says so out loud, because
 * "locked footage keyed on an unlocked prompt" is a thing a reader has to be
 * able to see.
 */
import fs from 'node:fs';
import path from 'node:path';
import { EVAL_PROMPTS } from '../src/plan/evalset.js';
import { planStoryboard } from '../src/plan/orchestrator.js';
import { mockPlanner } from '../src/plan/mock-planner.js';
import { loadStyleProfile } from '../src/style/loader.js';
import { StoryboardDraft, type GenerationRequest } from '../src/schema/storyboard.js';
import { contentKey } from '../src/schema/fixtures.js';
import {
  shotPromptLockFor,
  lockShotPrompt,
  type ShotPromptLock,
} from '../src/plan/prompts/shot-prompt.js';
import { DEFAULT_ADAPTERS, adapterSetNames } from '../src/adapters/registry.js';
import { fromRoot } from '../src/util/paths.js';
import { parseOrThrow } from '../src/util/zod.js';

interface Args {
  draft: string | null;
  out: string | null;
  /**
   * Which library this plan is being generated for.
   *
   * It changes no content key — those are a function of the request alone
   * (`src/schema/fixtures.ts`), which is exactly why one plan can serve several
   * libraries. It is recorded and printed so the bake commands this script
   * suggests name the right provider, and so a `runs/fixture-plan.json` sitting
   * on disk says who asked for it.
   *
   * Spelled `--adapters` because that is what `src/adapters/fixture.ts` tells
   * you to run when a speech lookup misses. `--provider` is accepted as well:
   * `scripts/fixture-check.ts` uses that spelling and being refused over a
   * synonym after a failed generate is a poor use of anyone's afternoon.
   */
  adapters: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { draft: null, out: null, adapters: DEFAULT_ADAPTERS };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--draft': {
        const value = argv[++i];
        if (!value) throw new Error('--draft needs a path');
        args.draft = value;
        break;
      }
      case '--out': {
        const value = argv[++i];
        if (!value) throw new Error('--out needs a path');
        args.out = value;
        break;
      }
      case '--adapters':
      case '--provider': {
        const value = argv[++i];
        if (!value) throw new Error(`${argv[i - 1]} needs one of: ${adapterSetNames()}`);
        args.adapters = value;
        break;
      }
      default:
        throw new Error(`Unknown argument "${argv[i]}"`);
    }
  }
  return args;
}

interface PlannedRequest {
  contentKey: string;
  kind: GenerationRequest['kind'];
  /**
   * The spoken text, or the footage prompt, **exactly as planned**.
   *
   * This is what `contentKey` was computed from, and the two must not drift
   * apart. A bake reads `bakePrompt` when it wants the locked wording.
   */
  source: string;
  language: string | null;
  /** Only for footage: what the request asks for, so a bake can honour the tag. */
  motion: string | null;
  aspect: string | null;
  requestedDurationSec: number | null;
  /** Footage only: `source` with the item-22 lock applied. What a bake feeds the model. */
  bakePrompt?: string;
  /** Footage only: the lock the style profile declares. Recorded so the bake is auditable. */
  lock?: ShotPromptLock;
  /**
   * Footage only. True when the planner had already locked this prompt, i.e. the
   * lock is inside `contentKey` and the bake is keyed on the wording it used.
   * False means the bake is still steered but the key is not — see the header.
   */
  lockAlreadyApplied?: boolean;
  /** Which style profile's lock was read. Footage only. */
  styleProfile?: string;
  /** Which cases and scenes asked for this. Diagnostic, not used by the bake. */
  usedBy: string[];
}

function describe(request: GenerationRequest): { source: string; language: string | null } {
  if (request.kind === 'footage') return { source: request.prompt, language: null };
  if (request.kind === 'avatar') return { source: request.script, language: request.options.language };
  return { source: request.text, language: request.options.language };
}

interface Collected {
  found: Map<string, PlannedRequest>;
  /**
   * Footage keys reached from two style profiles whose locks disagree.
   *
   * The first wins, because the key is already fixed by then and only one clip
   * can be baked for it. Counted rather than swallowed: it means two cases share
   * a footage prompt and want different looks from it, and the second one will
   * not get what it asked for.
   */
  lockConflicts: number;
}

async function collect(args: Args): Promise<Collected> {
  const found = new Map<string, PlannedRequest>();
  let lockConflicts = 0;

  const add = (request: GenerationRequest, usedBy: string, styleProfile: string): void => {
    // From the request exactly as planned. Never from a locally rewritten
    // prompt — see the header on why that would produce clips nothing matches.
    const key = contentKey(request);
    const existing = found.get(key);

    if (existing) {
      existing.usedBy.push(usedBy);
      if (
        existing.kind === 'footage' &&
        existing.styleProfile !== undefined &&
        existing.styleProfile !== styleProfile &&
        existing.bakePrompt !== lockShotPrompt(existing.source, shotPromptLockFor(styleProfile))
      ) {
        lockConflicts++;
      }
      return;
    }

    const { source, language } = describe(request);
    const entry: PlannedRequest = {
      contentKey: key,
      kind: request.kind,
      source,
      language,
      motion: request.kind === 'footage' ? request.options.motion : null,
      aspect: request.kind === 'footage' ? request.options.aspect : null,
      requestedDurationSec: request.kind === 'footage' ? request.options.requestedDurationSec : null,
      usedBy: [usedBy],
    };

    if (request.kind === 'footage') {
      const lock = shotPromptLockFor(styleProfile);
      const locked = lockShotPrompt(source, lock);
      entry.bakePrompt = locked;
      entry.lock = lock;
      entry.lockAlreadyApplied = locked === source;
      entry.styleProfile = styleProfile;
    }

    found.set(key, entry);
  };

  const walk = (draft: StoryboardDraft, label: string): void => {
    for (const scene of draft.scenes) {
      for (const request of scene.generate) {
        add(request as GenerationRequest, `${label}:${scene.id}`, draft.meta.styleProfile);
      }
    }
  };

  if (args.draft) {
    const file = path.resolve(args.draft);
    const draft = parseOrThrow(StoryboardDraft, JSON.parse(fs.readFileSync(file, 'utf-8')), args.draft);
    walk(draft, path.basename(args.draft, '.json'));
    return { found, lockConflicts };
  }

  // The eval set, planned exactly as eval-run and golden plan it. The mock
  // planner is seeded, so this is reproducible and never leaves the machine.
  for (const evalCase of EVAL_PROMPTS) {
    const style = loadStyleProfile(evalCase.request.styleProfile);
    const planned = await planStoryboard(evalCase.request, {
      planner: mockPlanner,
      style,
      runId: `fixture-plan-${evalCase.id}`,
    });
    walk(planned.draft, evalCase.id);
  }
  return { found, lockConflicts };
}

/**
 * Wall clock a per-prompt LTX bake costs, at the measured ~40s/clip.
 *
 * Printed rather than left to be discovered, because amendment A12 exists: the
 * bake is an unattended GPU hour that has to be *decided* on a number, and the
 * number moved when the eval set and the shot counts did. 40s is the figure from
 * `tools/local-gen/bake-footage-ltx.py` at 40 steps on this machine's 5070 — the
 * encoder pass on top of it is a fixed ~2 minutes and is not in this estimate.
 */
const SEC_PER_FOOTAGE_CLIP = 40;
/** Piper, CPU, per the bake-voice header. */
const SEC_PER_SPEECH_CLIP = 1.5;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const { found, lockConflicts } = await collect(args);
  const requests = [...found.values()].sort((a, b) =>
    a.kind === b.kind ? a.contentKey.localeCompare(b.contentKey) : a.kind.localeCompare(b.kind),
  );

  const byKind = (kind: string): PlannedRequest[] => requests.filter(r => r.kind === kind);
  const footage = byKind('footage');
  const avatar = byKind('avatar');
  const voice = byKind('voice');
  const lockedInKey = footage.filter(r => r.lockAlreadyApplied === true).length;

  const payload = {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    /** Which library this was generated for. Advisory — keys do not depend on it. */
    provider: args.adapters,
    source: args.draft ?? 'src/plan/evalset.ts (all ten prompts, mock planner)',
    note:
      'voice and avatar entries are MANDATORY and matched exactly on contentKey. ' +
      'footage entries are the per-prompt bake list; a pool-baked library ignores them and ' +
      'is selected by tag instead. contentKey is computed from `source`, never from `bakePrompt`.',
    counts: {
      footage: footage.length,
      avatar: avatar.length,
      voice: voice.length,
      /** avatar + voice: the keys a speech bake must cover exactly, or generation throws. */
      speech: avatar.length + voice.length,
      footagePromptsLockedInKey: lockedInKey,
    },
    requests,
  };

  const out = args.out ?? fromRoot('runs', 'fixture-plan.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');

  console.log(`provider   ${payload.provider}`);
  console.log(`source     ${payload.source}`);
  console.log(
    `requests   ${requests.length} unique · ` +
    `${payload.counts.footage} footage · ${payload.counts.avatar} avatar · ${payload.counts.voice} voice`,
  );

  /* ── the two numbers amendment A12 asks for, before any GPU time is spent ── */

  const footageMin = (footage.length * SEC_PER_FOOTAGE_CLIP) / 60;
  const speechMin = (payload.counts.speech * SEC_PER_SPEECH_CLIP) / 60;
  console.log('');
  console.log('bake       one clip per key, at the rates measured on this machine:');
  console.log(
    `  footage  ${String(footage.length).padStart(4)} key(s)  ~${footageMin.toFixed(0)} min ` +
    `(~${SEC_PER_FOOTAGE_CLIP}s/clip, LTX at 40 steps, + ~2 min encoder pass)`,
  );
  console.log(
    `  speech   ${String(payload.counts.speech).padStart(4)} key(s)  ~${speechMin.toFixed(1)} min ` +
    `(Piper, CPU — ${avatar.length} avatar + ${voice.length} voice)`,
  );

  /* ── item-22 lock coverage ── */

  console.log('');
  if (footage.length === 0) {
    console.log('lock       no footage requests, so the item-22 shot-prompt lock was not exercised');
  } else if (lockedInKey === footage.length) {
    console.log(`lock       item-22 applied upstream on all ${footage.length} footage prompt(s) — inside contentKey`);
  } else {
    console.log(
      `lock       ${lockedInKey}/${footage.length} footage prompt(s) carry the item-22 lock already.\n` +
      '           The rest are keyed on their UNLOCKED wording: `bakePrompt` still steers the bake,\n' +
      '           but re-locking upstream later will re-key them and invalidate those clips. Plan §9\n' +
      '           wants the lock applied in src/plan/prompts/shot-prompt.ts at plan time.',
    );
  }
  if (lockConflicts > 0) {
    console.log(
      `           ⚠ ${lockConflicts} footage key(s) are shared by cases whose style profiles lock\n` +
      '           differently. One clip per key, so the first profile seen wins and the others do not\n' +
      '           get the look they asked for.',
    );
  }

  for (const kind of ['avatar', 'voice'] as const) {
    const list = byKind(kind);
    if (list.length === 0) continue;
    console.log('');
    console.log(`${kind} (exact match required):`);
    for (const request of list) {
      const text = request.source.length > 64 ? `${request.source.slice(0, 61)}…` : request.source;
      console.log(`  ${request.contentKey.slice(0, 12)}  ${request.language ?? '  '}  "${text}"`);
    }
  }

  console.log('');
  console.log(`wrote ${path.relative(fromRoot(), out).split(path.sep).join('/')}`);
  console.log('next:');
  console.log(`  python tools/local-gen/bake-voice.py --provider ${args.adapters}`);
  console.log(`  python tools/local-gen/bake-footage-ltx.py --plan ${path.relative(fromRoot(), out).split(path.sep).join('/')}`);
  console.log(`  npx tsx scripts/fixture-check.ts --provider ${args.adapters}`);
  console.log('(see tools/local-gen/README.md — the footage bake is the unattended GPU hour)');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
