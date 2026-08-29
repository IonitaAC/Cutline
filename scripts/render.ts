/**
 * Final render CLI: resolved storyboard + composition -> graded MP4 with sound.
 *
 *   npm run build-video
 *   npm run build-video -- --run trailer-ro --quality high
 *   npm run build-video -- --run trailer-ro --force        # render a known mismatch
 *   npm run build-video -- --run trailer-ro --skip-gates   # render without checking the composition
 *   npm run build-video -- --run trailer-ro --allow-mock   # render media the mock adapters made
 *
 * Expects `npm run compose` to have run first — this reads the storyboard it
 * wrote, so picture and sound are built from the same resolved timings rather
 * than from two independent passes that could drift apart.
 *
 * "The same" was an assumption until Phase 5, and Phase 5 broke it. A run now
 * holds many versions while the composition HyperFrames renders is the single
 * project-root `index.html`, so the two halves are chosen by different rules:
 * sound by "highest version in the run", picture by "whoever composed last,
 * possibly for another run entirely". The render's duration guard cannot see the
 * difference, because an edit to caption text does not change the total length.
 *
 * So the version binding is checked here, before the two minutes of headless
 * Chrome rather than after: `runs/<runId>/composed.json` must name the version
 * whose audio is about to be built, and `index.html` must still hash to what that
 * file recorded. `--force` renders anyway and says so.
 *
 * ## Phase 6: the three HyperFrames gates, in the same place and for the same reason
 *
 * Plan §13 requires `lint`, `validate` and `inspect` to run before any render.
 * They live here, immediately after the version binding, because the argument is
 * identical: on this machine the picture alone is ~82s, and a composition with a
 * contrast failure or off-frame caption is not worth 82s of Chrome to discover.
 * The gate itself costs ~9s warm. See `src/qa/gates.ts` for why that is one
 * `hyperframes check` rather than three separate commands.
 *
 * Order matters. The version binding runs first: there is no point gating a
 * composition that turns out to be the wrong one.
 *
 * ## Why `--skip-gates` and not `--force`
 *
 * `--force` already means one specific thing: "the picture on disk is a different
 * version from the sound, render it anyway". Folding the gates into it would mean
 * that anyone overriding a version mismatch *also* silently switches off the
 * composition checks, and the second override would never appear in the command
 * they typed. Two independent decisions, two flags, both visible in the shell
 * history.
 *
 * `--skip-gates` genuinely does not run them — the point of the flag is the ~9s,
 * and pretending otherwise would be a slower flag with a truthful name. What it
 * does not do is hide: it prints a banner, and it writes
 * `runs/<runId>/report.gates.json` recording that this render was ungated, so a
 * run directory can always answer "was this checked?" without a scrollback.
 *
 * There is deliberately no flag for "run the gates and ignore the errors". A
 * composition with a `validate` error is not a deliverable, and the honest way to
 * ship one anyway is to say you did not check.
 *
 * ## The mock banner, and where it gets its facts
 *
 * Stage 1 made this a hard refusal, because plan §8 was "local models only" and
 * `DEFAULT_ADAPTERS` was `fixture-ltx`: the mocks were neither what you got by
 * accident nor what you could ship by accident.
 *
 * At ship both halves invert. The recipient has no `assets/fixtures/`, so `mock`
 * is the default again and is the **only** path they have — refusing it would
 * refuse the tool. What survives is the part that was always right: provenance
 * is printed loudly on every render, so a colour-card MP4 is never mistaken for
 * evidence later. The hard refusal is kept for `--quality high` alone, the one
 * setting whose output is meant to be a deliverable; `--allow-mock` overrides
 * that and, like `--skip-gates`, says so on the terminal.
 *
 * The awkward part is that this script has no adapter set. It is handed a
 * resolved storyboard, and `compose` ran in a different process possibly days
 * ago; `composed.json` records the version and the hash but not which provider
 * generated the media. So the provenance is read where it was actually written:
 * each `ResolvedAsset.assetId` is a cache key, and `assets/cache/<assetId>.json`
 * records the `adapterId` that produced those bytes (`src/adapters/cache.ts`).
 *
 * That is a better source than a flag would be. It describes the files on disk
 * rather than an intention recorded at compose time, so it still answers
 * correctly for a mixed set (`fixture-selftest` is real footage over mock
 * speech), for a run whose draft was edited between composes, and for a
 * hand-assembled storyboard that never saw `--adapters` at all.
 *
 * A sidecar that is missing or unreadable is reported as **unknown**, never as
 * clean. Unknown does not block — a swept cache is not a reason to refuse to
 * render a storyboard whose media is still on disk — but it is printed, because
 * "nothing was checked" must not read as "everything passed". That is the same
 * rule `scripts/golden.ts` exit code 2 exists for.
 */
import fs from 'node:fs';
import path from 'node:path';
import { StoryboardResolved, type ResolvedAsset } from '../src/schema/storyboard.js';
import { CacheSidecar, cacheFilePath } from '../src/adapters/cache.js';
import { isMockAdapterId } from '../src/adapters/registry.js';
import { loadStyleProfile } from '../src/style/loader.js';
import { loadMusicBed } from '../src/music/loader.js';
import { renderFinal, type Quality } from '../src/render/render.js';
import { verifyComposition } from '../src/compose/manifest.js';
import {
  runHyperframesGates,
  writeGateReport,
  summariseGates,
  formatGateFindings,
} from '../src/qa/gates.js';
import { measureContrast, formatContrastSample, WCAG_AA_LARGE } from '../src/qa/contrast.js';
import { HYPERFRAMES_VERSION } from '../src/render/hyperframes-cli.js';
import { ffprobeAvailable } from '../src/media/probe.js';
import { fromRoot } from '../src/util/paths.js';
import { parseOrThrow } from '../src/util/zod.js';

interface Args {
  run: string | null;
  quality: Quality;
  /**
   * Render even when the composition on disk is not the version being built.
   *
   * Same meaning as `compose --force`: the gate still runs and still prints
   * everything it found, and only the refusal is downgraded to a warning.
   */
  force: boolean;
  /**
   * Do not run the three HyperFrames gates.
   *
   * Deliberately separate from `--force`; see the header for why. Recorded in
   * `report.gates.json` so the skip outlives the terminal.
   */
  skipGates: boolean;
  /**
   * Render even though some of this run's media came from `src/adapters/mock.ts`.
   *
   * A third independent decision, so a third flag — the same argument that keeps
   * `--skip-gates` out of `--force`. Overriding "this is a colour card, not
   * footage" has to be visible in the command somebody typed.
   */
  allowMock: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { run: null, quality: 'standard', force: false, skipGates: false, allowMock: false };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--run': {
        const value = argv[++i];
        if (!value) throw new Error('--run needs a run id');
        args.run = value;
        break;
      }
      case '--force':
        args.force = true;
        break;
      case '--skip-gates':
        args.skipGates = true;
        break;
      case '--allow-mock':
        args.allowMock = true;
        break;
      case '--quality': {
        const value = argv[++i];
        if (value !== 'draft' && value !== 'standard' && value !== 'high') {
          throw new Error('--quality must be draft, standard or high');
        }
        args.quality = value;
        break;
      }
      default:
        throw new Error(`Unknown argument "${argv[i]}"`);
    }
  }
  return args;
}

function listRuns(): string[] {
  const dir = fromRoot('runs');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
}

/** Highest-numbered storyboard version in a run. Edits bump the version (§7). */
function latestStoryboard(runId: string): string {
  const dir = fromRoot('runs', runId);
  if (!fs.existsSync(dir)) {
    throw new Error(`Run "${runId}" not found. Available: ${listRuns().join(', ') || '(none — run npm run compose first)'}`);
  }
  const versions = fs
    .readdirSync(dir)
    .filter(f => /^storyboard\.v\d+\.json$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]));

  const latest = versions[versions.length - 1];
  if (!latest) throw new Error(`Run "${runId}" holds no storyboard.v*.json`);
  return path.join(dir, latest);
}

/* ─────────────── asset provenance (plan §8) ─────────────── */

interface Provenance {
  /** Adapter id → how many of this run's assets it produced. Sorted by id. */
  byAdapter: Map<string, number>;
  /** `kind` of every asset whose bytes a mock adapter wrote. */
  mockKinds: string[];
  /** Assets whose sidecar is missing or unparseable. Reported, never blocking. */
  unknown: number;
  total: number;
}

/**
 * What produced the media this storyboard references, read off the cache
 * sidecars rather than trusted from a flag. See the header.
 *
 * Deduplicated on `assetId`: two scenes asking for the same footage prompt share
 * one cache entry (`src/adapters/cache.ts`), and counting it twice would make
 * the summary line disagree with `assets/cache/` for no reason.
 */
function provenanceOf(scenes: { assets: ResolvedAsset[] }[]): Provenance {
  const seen = new Map<string, ResolvedAsset>();
  for (const scene of scenes) {
    for (const asset of scene.assets) if (!seen.has(asset.assetId)) seen.set(asset.assetId, asset);
  }

  const byAdapter = new Map<string, number>();
  const mockKinds = new Set<string>();
  let unknown = 0;

  for (const asset of seen.values()) {
    // `cacheFilePath` rather than a hand-built path: the cache directory is
    // `src/adapters/cache.ts`'s to name, and a second spelling of it here would
    // silently report "unknown" for every asset the day it moves.
    const sidecarFile = cacheFilePath(asset.assetId, '.json');
    let adapterId: string | null = null;
    try {
      const parsed = CacheSidecar.safeParse(JSON.parse(fs.readFileSync(sidecarFile, 'utf-8')));
      if (parsed.success) adapterId = parsed.data.adapterId;
    } catch {
      // Missing, truncated, or not JSON. All three mean the same thing here.
    }

    if (adapterId === null) {
      unknown++;
      continue;
    }
    byAdapter.set(adapterId, (byAdapter.get(adapterId) ?? 0) + 1);
    if (isMockAdapterId(adapterId)) mockKinds.add(asset.kind);
  }

  return {
    byAdapter: new Map([...byAdapter].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    mockKinds: [...mockKinds].sort(),
    unknown,
    total: seen.size,
  };
}

/** One line for the run header: what the pixels and the speech are actually made of. */
function describeProvenance(p: Provenance): string {
  if (p.total === 0) return 'none — this storyboard references no generated assets';
  const parts = [...p.byAdapter].map(([id, count]) => `${count}x ${id}`);
  if (p.unknown > 0) parts.push(`${p.unknown} unknown (no cache sidecar)`);
  return parts.join(' · ');
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));

  if (!ffprobeAvailable()) {
    throw new Error('ffprobe is not on PATH. It ships with FFmpeg and the audio graph cannot be built without it.');
  }

  const runs = listRuns();
  const runId = args.run ?? runs[runs.length - 1];
  if (!runId) throw new Error('No runs found. Run `npm run compose` first.');

  const storyboardPath = latestStoryboard(runId);
  const sb = parseOrThrow(
    StoryboardResolved,
    JSON.parse(fs.readFileSync(storyboardPath, 'utf-8')),
    path.basename(storyboardPath),
  );

  const style = loadStyleProfile(sb.meta.styleProfile);
  const music = sb.music ? loadMusicBed(sb.music.bedId) : null;

  /* ── is any of this made of mock media? (plan §8) ── */

  // First of the three refusals, because it is the cheapest — a handful of small
  // JSON reads — and because it is the one whose fix is furthest upstream:
  // recomposing against a different provider invalidates the version binding and
  // the gates below anyway, so failing them first would only be answering
  // questions about a run that has to be rebuilt regardless.
  const provenance = provenanceOf(sb.scenes);
  if (provenance.mockKinds.length > 0) {
    const mockCount = [...provenance.byAdapter]
      .filter(([id]) => isMockAdapterId(id))
      .reduce((total, [, count]) => total + count, 0);

    const summary =
      `${runId} v${sb.version} is mock-sourced: ${mockCount} of ${provenance.total} asset(s) ` +
      `came from src/adapters/mock.ts (${provenance.mockKinds.join(', ')}).\n` +
      `  assets     ${describeProvenance(provenance)}\n` +
      'Mock media is a flat colour card with FOOTAGE burned in at ~90px, and a gated sine wave\n' +
      'standing in for speech. Every contrast, legibility and grading number measured off it is a\n' +
      'measurement of the harness, not of the edit.\n';

    // Blocking only where the output is a deliverable. `--quality high` is the
    // encoder setting nobody reaches for to test a renderer, so it is the one
    // place "you are about to publish colour cards" is the real failure. Draft
    // and standard are how the tool is exercised on a clone with no fixtures,
    // which is the shipping default — refusing there would refuse the only path
    // the recipient has.
    if (args.quality === 'high' && !args.allowMock) {
      throw new Error(
        `${summary}\n` +
        '--quality high is the publish setting, and publishing mock media is almost never what\n' +
        'was meant. Recompose against real media, then build again:\n' +
        `  npm run compose -- --draft runs/${runId}/storyboard.draft.v${sb.version}.json ` +
        `--run ${runId} --version ${sb.version} --adapters fixture-ltx\n` +
        `  npm run build-video -- --run ${runId} --quality high\n\n` +
        'Or say you meant it:\n' +
        `  npm run build-video -- --run ${runId} --quality high --allow-mock\n\n` +
        'Nothing was rendered and nothing was overwritten.\n',
      );
    }

    // Not a refusal, but never silent. The whole point of reading provenance off
    // the cache sidecars is that the answer describes the bytes on disk; saying
    // it out loud on every render is what stops a colour-card MP4 being mistaken
    // for evidence three weeks later.
    process.stdout.write(`\n⚠ ${summary}\n`);
  }

  /* ── does index.html hold this version's picture? ── */

  const sync = verifyComposition({
    runId,
    version: sb.version,
    storyboardPath: path.relative(fromRoot('.'), storyboardPath).split(path.sep).join('/'),
  });

  // Before ffprobe, before Chrome: on this machine the picture alone is ~90s for a
  // 30s draft, and a refusal is only useful if it arrives before that.
  if (!sync.ok && !args.force) {
    throw new Error(`${sync.message!}\n\nNothing was rendered and nothing was overwritten.\n`);
  }

  console.log(`run        ${runId} v${sb.version}`);
  console.log(`style      ${style.label} (${style.id})`);
  console.log(`music      ${music ? `${music.id} · ${music.bpm} BPM` : 'none'}`);
  console.log(`quality    ${args.quality}`);
  console.log(`duration   ${sb.totalDurationSec.toFixed(2)}s`);
  console.log(`assets     ${describeProvenance(provenance)}`);
  if (provenance.mockKinds.length > 0) {
    console.log(
      `           ⚠ MOCK MEDIA (${provenance.mockKinds.join(', ')}) — rendering anyway because ` +
      '--allow-mock was passed.\n' +
      '           Contrast, legibility and grading figures from this render measure the harness.',
    );
  }
  if (provenance.unknown > 0) {
    console.log(
      `           ${provenance.unknown} asset(s) have no cache sidecar, so their provenance was not ` +
      'checked — not\n           that it passed. Usually a swept assets/cache/.',
    );
  }
  console.log(
    `picture    index.html · ` +
    (sync.ok
      ? `v${sync.manifest!.version} · sha256 ${sync.actualSha256!.slice(0, 12)}… · in sync`
      : `OUT OF SYNC (${sync.problem}) — rendering anyway because --force was passed`),
  );
  if (!sync.ok) {
    console.log('');
    console.log(sync.message);
    console.log('');
    console.log('--force was passed, so this renders anyway: the output is an A/V mismatch, not a deliverable.');
  } else if (sync.manifest!.lint.errors > 0) {
    console.log(
      `           ⚠ composed with ${sync.manifest!.lint.errors} post-retime lint error(s); ` +
      'compose said this should not be rendered',
    );
  }

  /* ── the three HyperFrames gates (§13) ── */

  // Second, and still before Chrome. The local linter in `compose` reads the
  // storyboard; these read the rendered DOM, which is the only place a contrast
  // failure or an off-frame caption exists at all.
  if (args.skipGates) {
    writeGateReport(runId, sb.version, {
      ok: true,
      skipped: true,
      reason: '--skip-gates was passed on the command line',
      durationMs: 0,
      hyperframesVersion: HYPERFRAMES_VERSION,
    });
    console.log(
      'gates      SKIPPED — lint, validate and inspect did not run.\n' +
      '           Nothing has checked this composition for contrast failures, overlapping\n' +
      '           tracks, off-frame text or runtime errors. Recorded in report.gates.json.',
    );
  } else {
    // Throws if HyperFrames cannot run at all. A gate that did not run is never a
    // pass — same reasoning as src/plan/llm-planner.ts refusing to fall back.
    const gates = runHyperframesGates();
    writeGateReport(runId, sb.version, gates);
    console.log(summariseGates(gates));

    if (gates.findings.length > 0) {
      for (const line of formatGateFindings(gates)) console.log(line);
    }

    if (!gates.ok) {
      throw new Error(
        `The composition failed ${gates.errors} HyperFrames gate check(s) listed above.\n\n` +
        `Nothing was rendered and nothing was overwritten. The findings are in\n` +
        `  runs/${runId}/report.gates.json\n\n` +
        `Errors block and warnings do not, the same contract as the local linter.\n\n` +
        `Fix the composition and recompose, or render without checking it:\n` +
        `  npm run build-video -- --run ${runId} --skip-gates\n`,
      );
    }
    /*
     * The fourth gate, and the only one that looks at pixels.
     *
     * `hyperframes validate` audits contrast against the DOM, where a caption's
     * background is a `<video>` element whose pixels it cannot sample. Measured
     * 5 August: it reported `contrastPassed=7/7` across the eval set while
     * captions sat unreadable on blown highlights. See `src/qa/contrast.ts`.
     *
     * **Reported, not blocking.** §10 classes `text.contrast` as an error, and
     * this will eventually be one — but the threshold it would block on is
     * `canvas.scrimRadial`'s centre alpha, which §14 has not calibrated and
     * which currently fails every scene over real footage. Promoting it now
     * would make `--skip-gates` mandatory for exactly the runs worth checking,
     * and a gate everyone routes around measures nothing. It blocks when the
     * profile has a number somebody stands behind.
     */
    const contrast = measureContrast(sb.scenes, style);
    const scored = contrast.filter(s => s.assetPath !== null);
    const unreadable = scored.filter(s => !s.passes);
    if (scored.length > 0) {
      console.log(
        `contrast   ${scored.length - unreadable.length}/${scored.length} caption(s) clear ` +
        `${WCAG_AA_LARGE}:1 against their own background pixels` +
        (unreadable.length > 0 ? '  (reported, does not block — see src/qa/contrast.ts)' : ''),
      );
      for (const sample of unreadable.slice(0, 6)) {
        console.log(`           ⚠ ${formatContrastSample(sample)}`);
      }
      if (unreadable.length > 6) {
        console.log(`           … and ${unreadable.length - 6} more; npx tsx scripts/contrast-check.ts --run ${runId}`);
      }
    }

    if (gates.warnings > 0) {
      console.log(
        `           ${gates.warnings} warning(s) above do not block, but nothing else will look at them.`,
      );
    }
  }

  console.log('');
  console.log('rendering picture, building audio, muxing …');

  const result = renderFinal({ sb, style, music, runId, quality: args.quality });

  console.log('');
  console.log(`picture    ${(result.timings.videoMs / 1000).toFixed(1)}s`);
  console.log(`audio      ${(result.timings.audioMs / 1000).toFixed(1)}s · ${result.voSegments.length} VO segment(s)`);
  console.log(`mux+grade  ${(result.timings.muxMs / 1000).toFixed(1)}s · grade ${result.graded ? 'applied' : 'skipped'}`);
  console.log('');
  console.log(`output     ${path.relative(fromRoot('.'), result.outPath)}`);
  console.log(
    `           ${result.probe.width}x${result.probe.height} · ${result.probe.durationSec.toFixed(3)}s · ` +
    `${result.probe.videoCodec}${result.probe.hasAudio ? ` + ${result.probe.audioCodec}` : ' (SILENT)'}`,
  );
  if (result.loudness) {
    const delta = result.loudness.lufs - style.audio.targetLufs;
    const ceiling = result.loudness.truePeak >= -1.7;
    console.log(
      `           ${result.loudness.lufs.toFixed(1)} LUFS (target ${style.audio.targetLufs}, ` +
      `${delta >= 0 ? '+' : ''}${delta.toFixed(1)}) · ${result.loudness.truePeak.toFixed(1)} dBTP` +
      (ceiling && delta < -0.5 ? ' — held back by the true-peak ceiling, which is correct' : ''),
    );
  }

  if (result.warnings.length > 0) {
    console.log('');
    console.log(`${result.warnings.length} warning(s):`);
    for (const warning of result.warnings) console.log(`  · ${warning}`);
  }
  console.log('');
}

try {
  main();
} catch (error) {
  console.error(`\n${(error as Error).message}\n`);
  process.exit(1);
}
