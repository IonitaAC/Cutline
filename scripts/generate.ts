/**
 * Pipeline entry point: storyboard JSON in, HyperFrames composition out.
 *
 *   npm run compose                                  # generate assets, retime, compose
 *   npm run compose -- --draft examples/trailer-en.storyboard.json
 *   npm run compose -- --prompt "30s launch trailer"                   # PLAN, then the rest
 *   npm run compose -- --style corporate-clean
 *   npm run compose -- --no-generate                 # skip adapters, placeholder plates
 *   npm run compose -- --final                       # omit the preview grade
 *   npm run compose -- --draft runs/x/storyboard.draft.v2.json --run x --version 2
 *
 * Every step of §2 except the edit loop. `--prompt` runs step [1], the Phase 4
 * orchestrator, and writes the draft to `runs/<runId>/storyboard.draft.json`
 * before anything downstream touches it — the draft is a reviewable artefact
 * even when the whole pipeline is run in one command. Without `--prompt` this
 * script behaves exactly as it did in Phase 3: a hand-written draft in, a
 * composition out, no planner involved.
 *
 * Phase 5 added three strictly additive things, all in service of the edit loop:
 *
 *   `--run`      overrides the run id, so an edited draft composes back into the
 *                run directory it came from instead of one named after its file.
 *   `--version`  the version number retime stamps and the output files carry.
 *   a snapshot of the **draft** as `storyboard.draft.v{N}.json` on every compose,
 *                not only under `--prompt`. The resolved storyboard is a build
 *                output that retime regenerates, so it is not editable; the pair
 *                `(storyboard.draft.vN, storyboard.vN)` is what makes an edit
 *                loop possible at all. The write never overwrites: versions are
 *                append-only, which is what makes undo free.
 *
 * And two things the version history then forced, both additive:
 *
 *   `composed.json`  records which (runId, version) the project-root `index.html`
 *                    was written for, and the SHA-256 of those bytes, so
 *                    `build-video` can refuse to mux v10's sound over v1's
 *                    picture. See src/compose/manifest.ts.
 *   versioned lint   `report.<phase>.v{N}.json` alongside the unversioned name,
 *                    which a recompose used to overwrite.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StoryboardDraft, AspectRatio, Language, type ResolvedAsset } from '../src/schema/storyboard.js';
import { planStoryboard } from '../src/plan/orchestrator.js';
import { mockPlanner } from '../src/plan/mock-planner.js';
import { llmPlanner } from '../src/plan/llm-planner.js';
import type { Planner } from '../src/plan/types.js';
import { loadStyleProfile, listStyleProfiles } from '../src/style/loader.js';
import { loadMusicBed } from '../src/music/loader.js';
import { generateAssets, emptyStats } from '../src/adapters/runner.js';
import type { GenerateStats } from '../src/adapters/runner.js';
import {
  DEFAULT_ADAPTERS,
  adapterSetNames,
  describeAdapterSet,
  resolveAdapterSet,
} from '../src/adapters/registry.js';
import { retime } from '../src/retime/retime.js';
import { solveScrims, PLAUSIBLE_ALPHA_RANGE } from '../src/render/scrim.js';
import { compose } from '../src/compose/composer.js';
import { runLint, formatFindings, summarise, writeFindingsReport } from '../src/lint/runner.js';
import { writeComposedManifest } from '../src/compose/manifest.js';
import { ffprobeAvailable } from '../src/media/probe.js';
import { fromRoot } from '../src/util/paths.js';
import { parseOrThrow } from '../src/util/zod.js';

interface Args {
  draft: string;
  style: string | null;
  final: boolean;
  generate: boolean;
  force: boolean;
  fix: boolean;
  /** Non-null runs the Phase 4 planner instead of reading `draft` from disk. */
  prompt: string | null;
  planner: string;
  duration: number;
  language: string;
  aspect: string;
  music: string | null;
  /** Overrides the run id derived from the draft filename. Phase 5. */
  runId: string | null;
  /** Version stamped on the resolved storyboard and its filenames. Phase 5. */
  version: number;
  /** Which adapter set generates assets. See src/adapters/registry.ts. */
  adapters: string;
  /**
   * Planner-only flags the caller actually typed.
   *
   * `duration`, `language`, `aspect` and `music` all carry defaults, so their
   * value cannot say whether anyone asked for it. On the `--draft` path they
   * describe a decision the draft has already made and are ignored — which is
   * right, and was silent, which was not. See the refusal in `main`.
   */
  explicitPlannerFlags: string[];
}

const PLANNERS: Record<string, Planner> = { mock: mockPlanner, llm: llmPlanner };

function parseArgs(argv: string[]): Args {
  const args: Args = {
    draft: 'examples/demo-en.storyboard.json',
    style: null,
    final: false,
    generate: true,
    force: false,
    fix: true,
    prompt: null,
    planner: 'mock',
    duration: 30,
    language: 'en',
    aspect: '16:9',
    music: 'bed-hype-01',
    runId: null,
    version: 1,
    adapters: DEFAULT_ADAPTERS,
    explicitPlannerFlags: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case '--draft': {
        const value = argv[++i];
        if (!value) throw new Error('--draft needs a path');
        args.draft = value;
        break;
      }
      case '--style': {
        const value = argv[++i];
        if (!value) throw new Error(`--style needs a profile id. Available: ${listStyleProfiles().join(', ')}`);
        args.style = value;
        break;
      }
      case '--final':
        args.final = true;
        break;
      case '--no-generate':
        args.generate = false;
        break;
      case '--force':
        args.force = true;
        break;
      case '--no-fix':
        args.fix = false;
        break;
      case '--prompt': {
        const value = argv[++i];
        if (!value) throw new Error('--prompt needs a brief');
        args.prompt = value;
        break;
      }
      case '--planner': {
        const value = argv[++i];
        if (!value) throw new Error(`--planner needs one of: ${Object.keys(PLANNERS).join(', ')}`);
        args.planner = value;
        break;
      }
      case '--adapters': {
        const value = argv[++i];
        if (!value) throw new Error(`--adapters needs one of: ${adapterSetNames()}`);
        args.adapters = value;
        break;
      }
      case '--duration': {
        args.explicitPlannerFlags.push('--duration');
        const value = argv[++i];
        if (!value) throw new Error('--duration needs a number of seconds');
        args.duration = Number(value);
        break;
      }
      case '--language': {
        args.explicitPlannerFlags.push('--language');
        const value = argv[++i];
        if (!value) throw new Error('--language needs ro or en');
        args.language = value;
        break;
      }
      case '--aspect': {
        args.explicitPlannerFlags.push('--aspect');
        const value = argv[++i];
        if (!value) throw new Error('--aspect needs 16:9, 9:16 or 1:1');
        args.aspect = value;
        break;
      }
      case '--music': {
        args.explicitPlannerFlags.push('--music');
        const value = argv[++i];
        if (!value) throw new Error('--music needs a bed id, or null');
        args.music = value === 'null' || value === 'none' ? null : value;
        break;
      }
      case '--run': {
        const value = argv[++i];
        if (!value) throw new Error('--run needs a run id');
        args.runId = value;
        break;
      }
      case '--version': {
        const value = argv[++i];
        if (!value) throw new Error('--version needs a positive integer');
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error(`--version must be a positive integer, got "${value}"`);
        }
        args.version = parsed;
        break;
      }
      default:
        throw new Error(`Unknown argument "${flag}"`);
    }
  }
  return args;
}

/**
 * The lowest version number this run has no draft snapshot for.
 *
 * Only used to suggest a version in the refusal above, so it deliberately reads
 * the snapshots rather than the resolved storyboards: the snapshots are the
 * append-only history, and a resolved file can be regenerated or deleted.
 */
function nextFreeVersion(runDir: string): number {
  if (!fs.existsSync(runDir)) return 1;
  let highest = 0;
  for (const name of fs.readdirSync(runDir)) {
    const match = /^storyboard\.draft\.v(\d+)\.json$/.exec(name);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return highest + 1;
}

/**
 * §2 step [1]. Returns the accepted draft and the run id it was filed under.
 *
 * Kept in this file rather than folded into the pipeline below, because the
 * boundary matters: PLAN ends when a validated `StoryboardDraft` exists on disk.
 * Everything after it reads that file and does not know or care that a planner
 * wrote it.
 */
async function plan(args: Args): Promise<{ draft: StoryboardDraft; runId: string }> {
  const planner = PLANNERS[args.planner];
  if (!planner) {
    throw new Error(`Unknown planner "${args.planner}". Available: ${Object.keys(PLANNERS).join(', ')}`);
  }
  if (!args.style) {
    throw new Error('--prompt needs an explicit --style: there is no storyboard to read the profile from.');
  }

  const style = loadStyleProfile(args.style);
  const runId = args.runId ?? `plan-${args.style}`;

  const result = await planStoryboard(
    {
      prompt: args.prompt!,
      targetDurationSec: args.duration,
      styleProfile: args.style,
      language: Language.parse(args.language),
      aspect: AspectRatio.parse(args.aspect),
      musicBedId: args.music,
    },
    { planner, style, runId },
  );

  const runDir = fromRoot('runs', runId);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(
    path.join(runDir, 'storyboard.draft.json'),
    `${JSON.stringify(result.draft, null, 2)}\n`,
    'utf-8',
  );

  console.log(`planner    ${result.plannerId}@${result.plannerVersion}`);
  console.log(`plan       accepted on attempt ${result.acceptedOnAttempt} of ${result.attempts.length} made`);
  for (const attempt of result.attempts.filter(a => !a.accepted)) {
    console.log(`  ✗ attempt ${attempt.attempt} rejected at the ${attempt.stage} gate: ${attempt.errors[0] ?? ''}`);
  }
  console.log(`draft      runs/${runId}/storyboard.draft.json`);
  console.log('');

  return { draft: result.draft, runId };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  let draft: StoryboardDraft;
  let runId: string;

  if (args.prompt !== null) {
    ({ draft, runId } = await plan(args));
  } else {
    const draftPath = path.isAbsolute(args.draft) ? args.draft : fromRoot(args.draft);
    if (!fs.existsSync(draftPath)) throw new Error(`Storyboard draft not found: ${draftPath}`);

    draft = parseOrThrow(
      StoryboardDraft,
      JSON.parse(fs.readFileSync(draftPath, 'utf-8')),
      path.basename(draftPath),
    );
    // Deterministic: derived from the filename, never from the clock. `--run`
    // overrides it, which is how an edited draft composes back into the run
    // directory it came from rather than into one named `storyboard.draft.v2`.
    runId = args.runId ?? path.basename(draftPath).replace(/\.storyboard\.json$|\.json$/, '');

    /*
     * A planner flag on the draft path is a question the draft has already
     * answered, and until now it was dropped without a word.
     *
     * `npm run compose -- --draft examples/demo-en.storyboard.json --aspect 9:16`
     * composed 16:9 and said nothing: the draft carries `meta.aspect` and that
     * is what governs. The draft winning is correct - it is a reviewable
     * artefact, and letting a flag reshape it would make the draft on disk and
     * the composition disagree about what was built, which is the exact drift
     * `--version` exists to prevent. Accepting the flag and ignoring it is what
     * was wrong.
     *
     * `--style` is deliberately not in this list: it is honoured on both paths
     * (`args.style ?? draft.meta.styleProfile`) because a style profile is a
     * rendering choice applied to a draft, not a fact recorded in it.
     */
    if (args.explicitPlannerFlags.length > 0) {
      const flags = args.explicitPlannerFlags.join(', ');
      throw new Error(
        `${flags} ${args.explicitPlannerFlags.length === 1 ? 'only applies' : 'only apply'} when a draft is being planned, and this run is composing one that already ` +
        `exists (${args.draft}).

` +
        `That draft records its own duration, language, aspect and music bed, and they are what compose ` +
        `uses. Silently ignoring the flag would leave you looking at output that does not match what you ` +
        `asked for.

` +
        `Plan a new draft with those choices:
` +
        `  npm run compose -- --prompt "…" ${flags.replace(/,/g, '')} …

` +
        `Or edit meta in the draft itself and compose it again:
` +
        `  ${args.draft}`,
      );
    }
  }

  const styleId = args.style ?? draft.meta.styleProfile;
  const style = loadStyleProfile(styleId);
  const music = draft.meta.musicBedId ? loadMusicBed(draft.meta.musicBedId) : null;

  /* ── lint, pre-generation ── */

  // Cheap structural and craft checks, before a single credit is spent (§3).
  const pre = runLint(
    { phase: 'pre-generation', style, draft, music },
    { runId, autofix: args.fix, version: args.version },
  );
  if (pre.report.findings.length > 0) {
    console.log(summarise('pre-generation', pre.report));
    for (const line of formatFindings(pre.report)) console.log(line);
    console.log('');
  }
  if (pre.blocked && !args.force) {
    throw new Error(
      `Pre-generation lint found ${pre.report.counts.error} error(s). Nothing was generated, so nothing was spent.\n` +
      `Fix the storyboard, or re-run with --force to render anyway.`,
    );
  }

  /* ── snapshot the draft, as it will be generated from ── */

  // Written here, after the lint gate and before generation, because this file has
  // to be the draft that produced `storyboard.v{N}.json` — including any autofix the
  // linter applied, since the pipeline downstream is holding the fixed object. The
  // planner's own unfixed output, when there is a planner, is still in
  // `storyboard.draft.json` alongside it, and `report.pre-generation.json` records
  // the diff between them.
  //
  // Never overwrites. Versions are append-only, and undo is only free because an
  // older snapshot is still on disk.
  const draftSnapshotDir = fromRoot('runs', runId);
  fs.mkdirSync(draftSnapshotDir, { recursive: true });
  const draftSnapshot = path.join(draftSnapshotDir, `storyboard.draft.v${args.version}.json`);
  const draftSnapshotExisted = fs.existsSync(draftSnapshot);
  const draftSerialised = `${JSON.stringify(draft, null, 2)}\n`;

  // Not overwriting is only half the guarantee. Recomposing a version that already
  // has a snapshot, from a *different* draft, left the append-only file untouched
  // and then built `storyboard.v{N}.json` from the draft held in memory — so the
  // pair disagreed and nothing said so. Every downstream check still passed, because
  // each is internally consistent: `composed.json` describes the picture it just
  // wrote, the picture matches the resolved storyboard, and the resolved storyboard
  // matches the in-memory draft. Only the snapshot, which nobody re-read, dissented.
  //
  // That is the same failure class as the picture/sound desync in `manifest.ts`: two
  // artefacts chosen by different rules, with no recorded binding between them. The
  // binding here is that version N names one draft, for the life of the run.
  //
  // Compared as the serialised object rather than as source bytes, so reformatting a
  // draft file or composing the same content from a different path is not a conflict.
  // Both sides go through this serialiser, so the comparison is about content.
  if (draftSnapshotExisted) {
    const snapshotOnDisk = fs.readFileSync(draftSnapshot, 'utf-8');
    if (snapshotOnDisk !== draftSerialised && !args.force) {
      const relSnapshot = `runs/${runId}/storyboard.draft.v${args.version}.json`;
      const next = nextFreeVersion(draftSnapshotDir);
      throw new Error(
        `${runId} v${args.version} already names a different draft.\n\n` +
        `  on disk      ${relSnapshot} (${snapshotOnDisk.length} bytes)\n` +
        `  composing    ${args.prompt !== null ? 'a freshly planned draft' : args.draft} (${draftSerialised.length} bytes)\n\n` +
        'Versions are append-only so the snapshot was not overwritten — but the resolved\n' +
        `storyboard.v${args.version}.json would have been rebuilt from the draft above, leaving the\n` +
        'pair disagreeing about what v' + args.version + ' is. Nothing downstream can detect that:\n' +
        'picture, sound and manifest would all agree with each other and all be wrong.\n\n' +
        'Compose it as a new version instead:\n' +
        `  npm run compose -- --draft ${args.draft} --run ${runId} --version ${next}\n\n` +
        `Or rebuild v${args.version} from the draft it actually names:\n` +
        `  npm run compose -- --draft ${relSnapshot} --run ${runId} --version ${args.version}\n\n` +
        `Or overwrite the resolved output deliberately with --force.`,
      );
    }
  } else {
    fs.writeFileSync(draftSnapshot, draftSerialised, 'utf-8');
  }

  /* ── generate ── */

  let assets = new Map<string, ResolvedAsset[]>();
  const generateWarnings: string[] = [];
  let stats: GenerateStats = emptyStats();

  if (args.generate) {
    if (!ffprobeAvailable()) {
      throw new Error(
        'ffprobe is not on PATH. It ships with FFmpeg and every asset duration is measured with it.\n' +
        'Run with --no-generate to compose against placeholder plates instead.',
      );
    }
    const result = await generateAssets(draft, runId, resolveAdapterSet(args.adapters));
    assets = result.assets;
    stats = result.stats;
    generateWarnings.push(...result.warnings);
  }

  /* ── retime + compose ── */

  const {
    storyboard: retimed,
    warnings: retimeWarnings,
    edlFindings,
    repairs,
  } = retime(draft, assets, style, music, { runId, version: args.version });

  /*
   * ── solve the scrims ──
   *
   * The one step between retime and compose that is allowed to read pixels, and
   * it has to be here for a reason that is easy to lose: retime must stay a pure
   * function of its inputs, and the composer promises in its header that it
   * never touches the filesystem. Both stay true because this measures the
   * background assets once and writes the answer onto the storyboard, exactly as
   * `ResolvedAsset.durationSec` has always been an ffprobe reading taken outside
   * and stored. Downstream — lint, compose, the report, `contrast-check` — all
   * read a field.
   */
  const scrimPass = solveScrims(retimed, style);
  const storyboard = scrimPass.storyboard;
  retimeWarnings.push(...scrimPass.warnings);

  /*
   * `validate(edl)` findings, written down.
   *
   * They are produced inside `repair()` rather than by `runLint`, so nothing had
   * been persisting them — twelve rules whose output existed only as a stdout
   * warning during the run that produced it. §10 is unambiguous that every
   * finding belongs in a report with its rule id, scene id and triggering
   * values, and a rule whose output nobody can read afterwards cannot be
   * trusted or argued with.
   */
  const edlReport = writeFindingsReport('edl', edlFindings, {
    runId,
    ...(args.version !== undefined ? { version: args.version } : {}),
    fixes: repairs.map(
      r => `${r.ruleId}: ${r.sceneId} ${r.fromSec.toFixed(2)}s -> ${r.toSec.toFixed(2)}s ` +
           `(pass ${r.pass}, funded by ${r.donors.map(d => d.sceneId).join(', ') || 'nobody'})`,
    ),
  });

  /* ── lint, post-retime ── */

  const post = runLint(
    { phase: 'post-retime', style, resolved: storyboard, music },
    { runId, autofix: args.fix, version: storyboard.version },
  );

  const { html, fragments, warnings: composeWarnings } = compose(storyboard, style, {
    gradePreview: !args.final,
  });

  /* ── write ── */

  const compositionPath = fromRoot('index.html');
  fs.writeFileSync(compositionPath, html, 'utf-8');

  const runDir = fromRoot('runs', runId);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(
    path.join(runDir, `storyboard.v${storyboard.version}.json`),
    `${JSON.stringify(storyboard, null, 2)}\n`,
    'utf-8',
  );

  // The binding between the one shared composition and the many storyboard
  // versions in this run. Written whether or not the post-retime lint blocks
  // below, because it is a record of what is on disk, and index.html is on disk
  // by this point either way. See src/compose/manifest.ts for why this is a
  // sidecar rather than a per-run index.html.
  const manifest = writeComposedManifest({
    runId,
    version: storyboard.version,
    compositionPath,
    totalDurationSec: storyboard.totalDurationSec,
    sceneCount: storyboard.scenes.length,
    styleProfile: style.id,
    grade: args.final ? 'final' : 'preview',
    lint: { errors: post.report.counts.error, warnings: post.report.counts.warn },
    // The draft actually composed, which under `--force` is not the one the
    // append-only snapshot names. See `draftSha256` in manifest.ts.
    draftSha256: createHash('sha256').update(draftSerialised, 'utf-8').digest('hex'),
  });

  const fragmentsDir = path.join(runDir, 'fragments');
  fs.mkdirSync(fragmentsDir, { recursive: true });
  for (const [sceneId, fragment] of Object.entries(fragments)) {
    fs.writeFileSync(path.join(fragmentsDir, `${sceneId}.html`), `${fragment}\n`, 'utf-8');
  }

  /* ── report ── */

  const warnings = [...generateWarnings, ...retimeWarnings, ...composeWarnings];
  // Measured cuts only: breath, reveal and the held CTA are excluded from the
  // denominator by the beat library, so counting them here would disagree with
  // every rule and with the rubric.
  const measuredCuts = storyboard.scenes.filter((s, i) => i > 0 && s.onBeatOffsetFrames !== null);
  const { early, late } = style.lint.onBeat.toleranceFrames;
  const onBeat = measuredCuts.filter(s => {
    const off = s.onBeatOffsetFrames!;
    return off >= early && off <= late;
  }).length;
  const internal = Math.max(1, measuredCuts.length);

  console.log(`style      ${style.label} (${style.id})`);
  console.log(`draft      ${args.prompt !== null ? `runs/${runId}/storyboard.draft.json (planned)` : args.draft}`);
  console.log(
    `snapshot   runs/${runId}/storyboard.draft.v${args.version}.json` +
    (draftSnapshotExisted ? ' (already on disk; versions are append-only)' : ''),
  );
  console.log(`run        ${runId} v${storyboard.version}`);
  console.log(`composed   index.html · sha256 ${manifest.sha256.slice(0, 12)}… · runs/${runId}/composed.json`);
  console.log(`music      ${music ? `${music.id} · ${music.bpm} BPM · grid ${style.pacing.quantizeTo}` : 'none'}`);
  console.log(`grade      ${args.final ? 'final (previewApprox omitted)' : 'preview (previewApprox applied)'}`);
  console.log(
    `assets     ${stats.requested} requested · ${stats.cacheHits} cached · ${stats.generated} generated · ${stats.failed} failed`,
  );
  /*
   * Credits, said out loud rather than only counted.
   *
   * `runAdapters` has tracked `estimatedCredits` and `spentCredits` since Phase 2
   * and enforces a ceiling with them, but nothing ever printed the number — so
   * the one figure that will matter most on the day Kling keys arrive was
   * visible only to the code that refused to exceed it. Zero today on mock and
   * on fixtures, which is exactly why it is worth showing now: a reader learns
   * where the number lives while it is still boring.
   */
  /*
   * The provider's own figure, beside ours, when any provider gave one.
   *
   * `spent` and `estimated` are both our arithmetic over `estimateCost`, which
   * is a documented price for exactly one provider and a PLACEHOLDER for the
   * rest. `reported` is the only real number in the line, so it says how many
   * jobs it covers rather than implying it covers the run.
   */
  const reported = stats.reportedBy > 0
    ? ` · provider reported ${stats.reportedCredits}` +
      (stats.reportedUsd > 0 ? ` / $${stats.reportedUsd.toFixed(2)}` : '') +
      ` across ${stats.reportedBy} of ${stats.generated} job(s)`
    : '';
  console.log(`credits    ${stats.spentCredits} spent · ${stats.estimatedCredits} estimated${reported}`);
  // Which media this composition is made of. Said out loud because a run against
  // real footage and a run against mock colour cards otherwise look identical in
  // this report, and every legibility number below means something different
  // depending on which one it was.
  console.log(
    `adapters   ${args.generate
      ? describeAdapterSet(args.adapters)
      : 'none (--no-generate: placeholder plates)'}`,
  );
  console.log(
    `duration   ${storyboard.totalDurationSec.toFixed(2)}s (target ${draft.meta.targetDurationSec}s, ${storyboard.scenes.length} scenes)`,
  );
  console.log(`on beat    ${onBeat}/${internal} cuts (${((onBeat / internal) * 100).toFixed(0)}%)`);

  /*
   * The scrim line reports the *distribution*, not a mean.
   *
   * Only two things here are problems, and they are asymmetric. An alpha above
   * the plausible band — or worse, pinned at the ceiling — means the plate is
   * too bright for this type and a person has to choose. An alpha *below* it
   * usually means nothing at all: a shot whose background is genuinely dark
   * needs no scrim, and reporting that as "outside the band" would train the
   * reader to ignore the line. So the low end is stated and the high end is
   * flagged.
   */
  if (scrimPass.solved.length > 0) {
    const alphas = scrimPass.solved.map(s => s.solve.alpha).sort((a, b) => a - b);
    const median = alphas[Math.floor(alphas.length / 2)]!;
    const tooBright = scrimPass.solved.filter(s => s.solve.alpha > PLAUSIBLE_ALPHA_RANGE.max).length;
    const ceiling = scrimPass.solved.filter(s => s.solve.overCeiling).length;
    const impossible = scrimPass.solved.filter(s => s.solve.impossible).length;
    const none = alphas.filter(a => a === 0).length;

    console.log(
      `scrim      ${scrimPass.solved.length} solved · ` +
      `alpha ${alphas[0]!.toFixed(2)}–${alphas[alphas.length - 1]!.toFixed(2)} ` +
      `(median ${median.toFixed(2)})` +
      (none > 0 ? ` · ${none} needed none (dark plate)` : '') +
      (tooBright > 0 ? ` · ${tooBright} over ${PLAUSIBLE_ALPHA_RANGE.max}` : '') +
      (ceiling > 0 ? ` · ⚠ ${ceiling} at the ${'ceiling'}` : '') +
      (impossible > 0 ? ` · ⚠ ${impossible} unfixable by darkening` : ''),
    );
  }
  console.log('');

  for (const scene of storyboard.scenes) {
    const t = scene.transitionIn;
    const transition = t.type === 'cut' ? 'cut' : `${t.type} ${t.durationSec.toFixed(2)}s`;
    // ♪ in the window, ± outside it, blank when the cut is not measured at all.
    const off = scene.onBeatOffsetFrames;
    const beat = off === null ? ' ' : (off >= early && off <= late) ? '♪' : '±';
    const assetCount = scene.assets.length > 0 ? `${scene.assets.length}a` : '  ';
    console.log(
      `  ${beat} ${scene.id.padEnd(4)} ${scene.template.padEnd(14)} ` +
      `${scene.startSec.toFixed(2).padStart(6)}s +${scene.durationSec.toFixed(2).padStart(5)}s  ` +
      `${assetCount} ${scene.durationPolicy.padEnd(13)} ${transition}`,
    );
  }
  console.log('');

  if (warnings.length > 0) {
    console.log(`${warnings.length} pipeline warning(s):`);
    for (const warning of warnings) console.log(`  · ${warning}`);
    console.log('');
  }

  console.log(summarise('post-retime', post.report));
  for (const line of formatFindings(post.report)) console.log(line);
  if (post.report.fixes.length > 0) {
    console.log(`  ${post.report.fixes.length} autofix(es) applied:`);
    for (const fix of post.report.fixes) console.log(`    ${fix}`);
  }
  console.log('');

  console.log(
    `wrote index.html and runs/${runId}/ ` +
    `(composed.json, storyboard.v${storyboard.version}.json, report.*.v${storyboard.version}.json)`,
  );

  if (post.blocked && !args.force) {
    throw new Error(
      `Post-retime lint found ${post.report.counts.error} error(s). index.html was written so you can look at it, ` +
      `but this should not be rendered. Fix the storyboard or the profile, or re-run with --force.`,
    );
  }

  console.log('next: npm run check   then   npm run build-video');
}

main().catch((error: unknown) => {
  console.error(`\n${(error as Error).message}\n`);
  process.exit(1);
});
