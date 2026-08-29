/**
 * Golden frames — implementation plan §13, Phase 6.
 *
 *   npm run golden                          # check the default cases against approved PNGs
 *   npm run golden -- --approve             # capture and approve them
 *   npm run golden -- --case open-beta-en   # one case
 *   npm run golden -- --all                 # all ten eval prompts
 *   npm run golden -- --no-compose          # check whatever index.html already holds
 *
 * ## What a run does
 *
 * For each case: compose the eval prompt into `index.html` (deterministically, via
 * `scripts/generate.ts` — the mock planner is seeded and never leaves the machine),
 * capture PNGs at fixed timestamps with `hyperframes snapshot`, and compare them
 * against `test/golden/<caseId>/frames/`.
 *
 * `--approve` is never the default and never implied. It records who approved,
 * when, with what, and the SHA-256 of both the resolved storyboard and the
 * `index.html` the frames came from.
 *
 * ## Exit codes
 *
 *   0  every frame matched
 *   1  drift, or a scene boundary moved across a golden timestamp
 *   2  **not evaluated** — no verdict was reached, for one of two reasons:
 *        · the approved PNGs no longer hash to what the manifest recorded, so
 *          the baseline is not the one that was approved
 *        · the rendering environment is not the one that approved them
 *
 * 2 exists because of the constraint in `src/qa/environment.ts`: the capture runs
 * on the host rather than in a container, so goldens cannot be pinned to an image
 * and are only valid on the Chrome and HyperFrames build that produced them.
 * (Docker is installed as of 30 July 2026; `src/qa/frames.ts` does not yet use
 * it, and availability alone changes no pixels.) Emitting a
 * *failure* when Chrome has merely been updated would send the next session
 * hunting a regression that does not exist. Refusing to answer, loudly, is the
 * honest result — and it is not 0, because "nothing was checked" must never look
 * like "everything passed".
 *
 * A damaged baseline gets the same treatment and the same code for the same
 * reason: a diff against the wrong reference is not a measurement of anything.
 * The two are counted separately in the summary because their fixes differ
 * — restore the files, versus re-approve on this machine — but an exit code
 * encodes what the caller should *do*, and there they are identical.
 *
 * ## What this deliberately does not do
 *
 * No network, no API keys, no vision model. `hyperframes snapshot --describe`
 * would run Gemini analysis by default the moment `GEMINI_API_KEY` exists in the
 * environment; `src/qa/frames.ts` passes `--describe false` on every invocation
 * and explains why at length.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { StoryboardResolved } from '../src/schema/storyboard.js';
import { EVAL_PROMPTS } from '../src/plan/evalset.js';
import { captureFrames } from '../src/qa/frames.js';
import { compareImages, writeDiffImage } from '../src/qa/imagediff.js';
import {
  currentEnvironment,
  compareEnvironments,
  describeEnvironment,
  type GoldenEnvironment,
} from '../src/qa/environment.js';
import {
  loadGoldenConfig,
  readGoldenManifest,
  writeGoldenManifest,
  verifyGoldenIntegrity,
  listApprovedCases,
  setGoldenProvider,
  caseDir,
  framesDir,
  hashFile,
  approver,
  settledWindows,
  chooseSamples,
  sceneAt,
  judge,
  type GoldenConfig,
  type GoldenManifest,
  type GoldenFrame,
} from '../src/qa/golden.js';
import { DEFAULT_ADAPTERS, adapterSetNames } from '../src/adapters/registry.js';
import { fromRoot } from '../src/util/paths.js';
import { parseOrThrow } from '../src/util/zod.js';

/* ─────────────── arguments ─────────────── */

interface Args {
  /**
   * Compose even when post-retime lint reports an error.
   *
   * Off by default and deliberately explicit. Golden's job is pixel regression,
   * not lint gating, but a reference captured from a composition the pipeline
   * says "should not be rendered" is a reference to a broken state - so forcing
   * has to be something a person typed, per case, knowing why.
   *
   * The live reason is `event-recap`: its act boundary lands outside the
   * -3..+1 window, which is the allocator/retime gap (owed item 2), not
   * anything about that case's pixels. START-HERE has recorded the same
   * workaround for it since 25 August.
   */
  force: boolean;
  approve: boolean;
  cases: string[] | null;
  all: boolean;
  /** Skip the compose step and check whatever `index.html` already holds. */
  compose: boolean;
  /**
   * Adapter set the cases compose with. Recorded in `rendering.adapters`, so a
   * set approved against mocks will refuse to report drift against real footage
   * rather than blaming the renderer for it.
   *
   * Defaults to `DEFAULT_ADAPTERS`, deliberately not to a literal. It held its
   * own hardcoded `'mock'` until Stage 1, which is a quiet way for a regression
   * suite to go on measuring a provider the tool has stopped shipping while
   * every other entry point has moved off it.
   */
  adapters: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { approve: false, cases: null, all: false, compose: true, force: false, adapters: DEFAULT_ADAPTERS };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--approve':
        args.approve = true;
        break;
      case '--force':
        args.force = true;
        break;
      case '--all':
        args.all = true;
        break;
      case '--no-compose':
        args.compose = false;
        break;
      case '--adapters': {
        const value = argv[++i];
        if (!value) throw new Error(`--adapters needs one of: ${adapterSetNames()}`);
        args.adapters = value;
        break;
      }
      case '--case': {
        const value = argv[++i];
        if (!value) throw new Error(`--case needs an id. Available: ${EVAL_PROMPTS.map(c => c.id).join(', ')}`);
        (args.cases ??= []).push(...value.split(',').map(s => s.trim()).filter(Boolean));
        break;
      }
      default:
        throw new Error(`Unknown argument "${argv[i]}"`);
    }
  }
  return args;
}

/* ─────────────── compose ─────────────── */

/** Run id a case composes into. Namespaced so golden runs never collide with a real one. */
const runIdFor = (caseId: string): string => `golden-${caseId}`;

/** Set once anything has overwritten the project-root `index.html`. See `warnAboutComposition`. */
let composedSomething = false;

/**
 * Composes an eval case into the project-root `index.html`.
 *
 * Shells out to `scripts/generate.ts` rather than importing the pipeline, on
 * purpose: `generate.ts` is the definition of what composing means, and a second
 * in-process implementation here would drift from it silently — which is the exact
 * bug class (`two artefacts chosen by different rules`) that `composed.json` was
 * written to close.
 */
function composeCase(caseId: string, adapters: string, force = false): { runId: string; storyboardPath: string } {
  const evalCase = EVAL_PROMPTS.find(c => c.id === caseId);
  if (!evalCase) {
    throw new Error(
      `"${caseId}" is not an eval prompt. Available: ${EVAL_PROMPTS.map(c => c.id).join(', ')}\n` +
      'The golden set is defined against src/plan/evalset.ts and nothing else (§13).',
    );
  }

  const runId = runIdFor(caseId);
  const request = evalCase.request;
  const argv = [
    fromRoot('node_modules', 'tsx', 'dist', 'cli.mjs'),
    fromRoot('scripts', 'generate.ts'),
    '--prompt', request.prompt,
    '--style', request.styleProfile,
    '--duration', String(request.targetDurationSec),
    '--language', request.language,
    '--aspect', request.aspect,
    '--music', request.musicBedId ?? 'null',
    '--run', runId,
    '--version', '1',
    '--adapters', adapters,
    // Only when the caller typed --force. See `Args.force`.
    ...(force ? ['--force'] : []),
  ];

  // Set before the call, not after: compose writes `index.html` before it can fail
  // on anything downstream of the write, so a failed compose still dirtied it.
  composedSomething = true;
  const result = spawnSync(process.execPath, argv, {
    encoding: 'utf-8',
    maxBuffer: 1 << 26,
    cwd: fromRoot('.'),
  });
  if (result.error) throw new Error(`Could not run compose for ${caseId}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(
      `compose failed for ${caseId} (exit ${result.status}). Golden frames cannot be captured for a ` +
      `composition that does not exist.\n\n${(result.stdout ?? '').slice(-1500)}\n${(result.stderr ?? '').slice(-1500)}`,
    );
  }

  const storyboardPath = fromRoot('runs', runId, 'storyboard.v1.json');
  if (!fs.existsSync(storyboardPath)) {
    throw new Error(`compose reported success for ${caseId} but wrote no ${path.relative(fromRoot('.'), storyboardPath)}`);
  }
  return { runId, storyboardPath };
}

function readStoryboard(storyboardPath: string): StoryboardResolved {
  return parseOrThrow(
    StoryboardResolved,
    JSON.parse(fs.readFileSync(storyboardPath, 'utf-8')),
    path.basename(storyboardPath),
  );
}

/* ─────────────── approve ─────────────── */

function approveCase(caseId: string, config: GoldenConfig, compose: boolean, adapters: string, force: boolean): void {
  const evalCase = EVAL_PROMPTS.find(c => c.id === caseId)!;
  const runId = runIdFor(caseId);
  const storyboardPath = compose
    ? composeCase(caseId, adapters, force).storyboardPath
    : fromRoot('runs', runId, 'storyboard.v1.json');
  const sb = readStoryboard(storyboardPath);

  const windows = settledWindows(sb, config.capture.headMarginSec, config.capture.tailMarginSec);
  if (windows.length === 0) {
    throw new Error(
      `${caseId}: no scene is long enough to hold a frame clear of its own animation ` +
      `(head ${config.capture.headMarginSec}s + tail ${config.capture.tailMarginSec}s). ` +
      `Shortest scene is ${Math.min(...sb.scenes.map(s => s.durationSec)).toFixed(2)}s.\n` +
      'Either the margins in test/golden/golden.config.json are too wide, or this style ' +
      'genuinely has no still moment — in which case a golden frame would only ever measure ' +
      'the harness, not the composition.',
    );
  }
  const chosen = chooseSamples(windows, config.capture.maxFramesPerCase);

  const captureDir = fromRoot('runs', runId, 'golden-frames');
  const capture = captureFrames({
    timestampsSec: chosen.map(w => w.at),
    outDir: captureDir,
    timeoutMs: config.capture.timeoutMs,
  });

  // Approval replaces the whole set: a stale PNG from a previous timestamp choice
  // would sit in the directory forever with nothing referencing it.
  const frames = framesDir(caseId);
  fs.rmSync(frames, { recursive: true, force: true });
  fs.mkdirSync(frames, { recursive: true });

  const goldenFrames: GoldenFrame[] = capture.frames.map((frame, i) => {
    const window = chosen[i]!;
    const dest = path.join(frames, frame.name);
    fs.copyFileSync(frame.file, dest);
    return {
      index: frame.index,
      timeSec: frame.timeSec,
      file: `frames/${frame.name}`,
      sha256: hashFile(dest),
      scene: {
        id: window.sceneId,
        template: window.template,
        startSec: window.startSec,
        durationSec: window.durationSec,
        offsetSec: Number((frame.timeSec - window.startSec).toFixed(3)),
        windowSec: [Number(window.from.toFixed(3)), Number(window.to.toFixed(3))],
      },
    };
  });

  const manifest: GoldenManifest = {
    manifestVersion: 1,
    caseId,
    approvedAt: new Date().toISOString(),
    approvedBy: approver(),
    approvedWith: 'scripts/golden.ts --approve',
    source: {
      runId,
      version: sb.version,
      prompt: evalCase.request.prompt,
      styleProfile: evalCase.request.styleProfile,
      language: evalCase.request.language,
      targetDurationSec: evalCase.request.targetDurationSec,
      musicBedId: evalCase.request.musicBedId,
      totalDurationSec: sb.totalDurationSec,
      sceneCount: sb.scenes.length,
      storyboardSha256: hashFile(storyboardPath),
      compositionSha256: hashFile(fromRoot('index.html')),
    },
    environment: currentEnvironment(adapters),
    thresholds: config.thresholds,
    frames: goldenFrames,
  };

  writeGoldenManifest(manifest);

  console.log(`  approved ${goldenFrames.length} frame(s) in ${(capture.durationMs / 1000).toFixed(1)}s`);
  console.log(
    `           ${windows.length} of ${sb.scenes.length} scene(s) hold a settled window; ` +
    `${chosen.length} sampled`,
  );
  for (const frame of goldenFrames) {
    console.log(
      `    ${frame.timeSec.toFixed(3)}s  ${frame.scene.id.padEnd(4)} ${frame.scene.template.padEnd(14)} ` +
      `+${frame.scene.offsetSec.toFixed(3)}s into scene · ${frame.sha256.slice(0, 12)}…`,
    );
  }
  console.log(`  manifest test/golden/${caseId}/manifest.json`);
}

/* ─────────────── check ─────────────── */

/**
 * Four outcomes, and two of them mean "no verdict was reached".
 *
 *   pass              every frame matched.
 *   fail              the output moved. This is a result.
 *   env-mismatch      the machine is not the one that approved these goldens.
 *   baseline-invalid  the approved PNGs are no longer the bytes that were approved.
 *
 * The last two are counted and printed separately because the fix is completely
 * different — re-approve deliberately versus restore the files from version
 * control — but they share exit code 2, because an exit code encodes what the
 * *caller* should do, and there the two are identical: stop, do not read this as a
 * pass, and do not go looking for a regression. A third code would imply a third
 * caller behaviour that does not exist.
 *
 * `baseline-invalid` is deliberately not a `fail`. Nothing can be concluded about
 * the renderer or the composition until the reference is trustworthy — the same
 * reasoning that made an environment mismatch refuse to report drift rather than
 * emit a false one.
 */
type CaseStatus = 'pass' | 'fail' | 'env-mismatch' | 'baseline-invalid';

const isUnevaluated = (status: CaseStatus): boolean =>
  status === 'env-mismatch' || status === 'baseline-invalid';

interface CaseOutcome {
  caseId: string;
  status: CaseStatus;
  reason?: string;
  frames: { time: number; status: string; detail: string }[];
  captureMs: number;
}

function checkCase(
  caseId: string,
  config: GoldenConfig,
  compose: boolean,
  env: GoldenEnvironment,
  adapters: string,
  force: boolean,
): CaseOutcome {
  const manifest = readGoldenManifest(caseId);
  if (!manifest) {
    return {
      caseId,
      status: 'fail',
      reason:
        `no approved goldens in test/golden/${caseId}/. ` +
        `Approve them:  npm run golden -- --case ${caseId} --approve`,
      frames: [],
      captureMs: 0,
    };
  }

  /*
   * Is the baseline still the baseline? Before the environment guard, and long
   * before Chrome.
   *
   * First because it is the cheapest of the three checks — six SHA-256 reads over
   * ~1 MB — and because it is logically prior to both of the others: an
   * environment comparison and a pixel diff are both statements *about* the
   * approved frames, and neither means anything if those frames are not the ones
   * that were approved.
   */
  const integrity = verifyGoldenIntegrity(manifest);
  if (!integrity.ok) {
    const lines = integrity.problems.map(p =>
      p.kind === 'missing'
        ? `             ${p.timeSec.toFixed(3)}s  ${p.file} — gone from disk (recorded ${p.recordedSha256.slice(0, 12)}…)`
        : `             ${p.timeSec.toFixed(3)}s  ${p.file} — ${p.recordedSha256.slice(0, 12)}… → ${p.actualSha256!.slice(0, 12)}…`,
    );
    return {
      caseId,
      status: 'baseline-invalid',
      reason:
        `${integrity.problems.length} of ${manifest.frames.length} approved frame(s) no longer hash to ` +
        `what the manifest recorded, so the reference is not\n             the one that was approved and ` +
        `nothing can be concluded about the renderer or the composition:\n` +
        lines.join('\n') +
        (integrity.unreferenced.length > 0
          ? `\n\n             Also present but named by no manifest entry: ${integrity.unreferenced.join(', ')}` +
            `\n             (harmless to the verdict — comparison is driven by the manifest — but the usual ` +
            `cause is an\n             --approve that died between clearing frames/ and writing manifest.json.)`
          : '') +
        '\n\n             Approved PNGs are ordinary files: a partial sync, a bad copy, an interrupted ' +
        '--approve or an\n             image optimiser will all do this. Restore them from version control:\n' +
        `               git checkout -- test/golden/${caseId}/frames\n` +
        '             Or, if the current output is genuinely what should be approved, re-approve it:\n' +
        `               npm run golden -- --case ${caseId} --approve`,
      frames: [],
      captureMs: 0,
    };
  }

  /*
   * The environment guard, still before anything is captured.
   *
   * Capturing costs ~11s and the answer would be discarded anyway; and the message
   * a reader needs here is "your Chrome moved", not a table of SSIM figures
   * underneath it.
   */
  const comparison = compareEnvironments(manifest.environment, env);
  if (!comparison.renderingMatches) {
    return {
      caseId,
      status: 'env-mismatch',
      reason:
        'the rendering environment is not the one these goldens were approved on, so a pixel ' +
        'diff would measure the environment rather than the composition:\n' +
        comparison.renderingDifferences.map(d => `             ${d}`).join('\n') +
        '\n\n             Goldens are machine-bound because the capture runs on the host, not in a ' +
        'container\n             (see CAPTURE_CONTAINER in src/qa/frames.ts). ' +
        'Re-approve deliberately once you have\n             confirmed the composition itself is still right:\n' +
        `               npm run golden -- --case ${caseId} --approve`,
      frames: [],
      captureMs: 0,
    };
  }

  const runId = runIdFor(caseId);
  const storyboardPath = compose
    ? composeCase(caseId, adapters, force).storyboardPath
    : fromRoot('runs', runId, 'storyboard.v1.json');
  const sb = readStoryboard(storyboardPath);

  const captureDir = fromRoot('runs', runId, 'golden-frames');
  const capture = captureFrames({
    timestampsSec: manifest.frames.map(f => f.timeSec),
    outDir: captureDir,
    timeoutMs: config.capture.timeoutMs,
  });

  const diffDir = fromRoot('runs', runId, 'golden-diff');
  fs.rmSync(diffDir, { recursive: true, force: true });

  const frames: CaseOutcome['frames'] = [];
  let failed = 0;

  for (let i = 0; i < manifest.frames.length; i++) {
    const golden = manifest.frames[i]!;
    const captured = capture.frames[i]!;
    const expected = path.join(caseDir(caseId), golden.file);

    /*
     * Timing first, pixels second.
     *
     * A boundary that has crossed a golden timestamp is a *better* diagnostic than
     * any pixel figure — it names the change instead of measuring its shadow — and
     * it is also the reason the pixels differ, so reporting both would bury it.
     */
    const now = sceneAt(sb, golden.timeSec);
    if (!now || now.id !== golden.scene.id) {
      failed++;
      frames.push({
        time: golden.timeSec,
        status: 'scene-moved',
        detail:
          `scene at ${golden.timeSec.toFixed(3)}s changed: ${golden.scene.id} ${golden.scene.template} → ` +
          (now ? `${now.id} ${now.template}` : 'nothing (past the end of the timeline)') +
          `\n        approved window was [${golden.scene.windowSec[0].toFixed(3)}, ${golden.scene.windowSec[1].toFixed(3)}]s; ` +
          (now
            ? `${now.id} now runs [${now.startSec.toFixed(3)}, ${(now.startSec + now.durationSec).toFixed(3)}]s`
            : `the storyboard now ends at ${sb.totalDurationSec.toFixed(3)}s`) +
          '\n        This is a retime/storyboard change, not a renderer change. The pixel diff below is a ' +
          'consequence, not the cause.',
      });
      // Still measure, so the report carries the magnitude too.
      const diff = compareImages(expected, captured.file, { noiseFloor: config.thresholds.noiseFloor });
      frames[frames.length - 1]!.detail +=
        `\n        (pixels: ssim ${diff.ssim.toFixed(6)}, peak ${diff.peakDeviation.toFixed(0)}/255, ` +
        `${(diff.changedPixelRatio * 100).toFixed(3)}% changed)`;
      continue;
    }

    const diff = compareImages(expected, captured.file, { noiseFloor: config.thresholds.noiseFloor });
    const breaches = judge(diff, config.thresholds);

    if (breaches.length === 0) {
      frames.push({
        time: golden.timeSec,
        status: 'match',
        detail:
          `${golden.scene.id} ${golden.scene.template} · ssim ${diff.ssim.toFixed(6)} · ` +
          `peak ${diff.peakDeviation.toFixed(0)}/255 · ${(diff.changedPixelRatio * 100).toFixed(4)}% changed`,
      });
      continue;
    }

    failed++;
    fs.mkdirSync(diffDir, { recursive: true });
    const diffImage = path.join(diffDir, captured.name.replace(/\.png$/, '.diff.png'));
    writeDiffImage(expected, captured.file, diffImage);

    frames.push({
      time: golden.timeSec,
      status: 'drift',
      detail:
        `${golden.scene.id} ${golden.scene.template} · ${breaches.join(' · ')}\n` +
        `        ssim ${diff.ssim.toFixed(6)} · peak ${diff.peakDeviation.toFixed(1)}/255 · ` +
        `mean ${diff.meanDeviation.toFixed(4)}/255 · ${(diff.changedPixelRatio * 100).toFixed(4)}% of pixels\n` +
        `        golden  ${path.relative(fromRoot('.'), expected).split(path.sep).join('/')}\n` +
        `        actual  ${path.relative(fromRoot('.'), captured.file).split(path.sep).join('/')}\n` +
        `        diff    ${path.relative(fromRoot('.'), diffImage).split(path.sep).join('/')}`,
    });
  }

  const compositionSha = hashFile(fromRoot('index.html'));
  const outcome: CaseOutcome = {
    caseId,
    status: failed === 0 ? 'pass' : 'fail',
    frames,
    captureMs: capture.durationMs,
  };
  if (failed > 0) {
    const sameComposition = compositionSha === manifest.source.compositionSha256;
    const sceneMoved = frames.some(f => f.status === 'scene-moved');
    outcome.reason = !sameComposition
      ? `index.html changed since approval (${manifest.source.compositionSha256.slice(0, 12)}… → ` +
        `${compositionSha.slice(0, 12)}…), so the *composition* moved. Review the change, then ` +
        `re-approve if it is intended.`
      : sceneMoved
        // Scene times come out of the composition, so they cannot move while its bytes
        // stand still. If they appear to have, the manifest is describing a composition
        // that no longer exists — hand-edited, or copied from another case.
        ? 'index.html is byte-identical to the approved one, yet a scene boundary appears to have ' +
          'moved. Scene times come from the composition, so this is not possible: the manifest is ' +
          'describing something else. Check test/golden/' + caseId + '/manifest.json for a hand edit.'
        // Now an earned conclusion rather than the last one standing. Every approved
        // frame hashed to what the manifest recorded, the rendering environment
        // matched field for field, and the composition is byte-identical — so the
        // only thing left that can have moved is what turns the one into the other.
        : `index.html is byte-identical to the approved one and all ${manifest.frames.length} approved ` +
          `frame(s) verified against their recorded hashes, so the *renderer* moved: something below ` +
          `HyperFrames ${manifest.environment.rendering.hyperframes} / Chrome ` +
          `${manifest.environment.rendering.chrome ?? 'unknown'} that the environment fingerprint does not name — ` +
          `a GPU driver, a system font, an OS text-rendering setting.`;
  }
  if (comparison.measurementDifferences.length > 0) {
    outcome.frames.push({
      time: -1,
      status: 'note',
      detail: `measurement environment differs (does not invalidate the frames): ${comparison.measurementDifferences.join('; ')}`,
    });
  }
  return outcome;
}

/* ─────────────── main ─────────────── */

function selectCases(args: Args, config: GoldenConfig): string[] {
  if (args.cases) return args.cases;
  if (args.all) return EVAL_PROMPTS.map(c => c.id);
  if (args.approve) return config.defaultCases;

  const approved = listApprovedCases();
  if (approved.length === 0) {
    throw new Error(
      'No approved golden sets exist yet.\n\n' +
      'Capture and approve the default cases first:\n' +
      '  npm run golden -- --approve\n\n' +
      'Approving is deliberately never implicit: a golden frame is a claim that this is what the ' +
      'output should look like, and nothing but a person can make that claim.',
    );
  }
  const selected = approved.filter(id => config.defaultCases.includes(id));
  if (selected.length === 0) {
    const missing = config.defaultCases.filter(id => !approved.includes(id));
    throw new Error(
      'defaultCases selects nothing: no case named in test/golden/golden.config.json has an ' +
      'approved golden set for this provider.\n\n' +
      `  configured : ${config.defaultCases.join(', ')}\n` +
      `  approved   : ${approved.join(', ') || '(none)'}\n` +
      (missing.length > 0 ? `  unmatched  : ${missing.join(', ')}\n` : '') +
      '\nThis is the failure exit code 2 exists for, and it has already happened once: three ' +
      'Romanian-era case ids outlived the eval set that named them, the intersection went empty, ' +
      'and every bare run from then until 19 Aug 2026 printed "0 passed \u00b7 0 failed" while ' +
      'checking nothing. Nothing checked must never look like everything passed.\n\n' +
      'Fix defaultCases in test/golden/golden.config.json, or approve the cases it names.',
    );
  }
  return selected;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  // Before anything reads or writes the store: a non-mock provider lives in its
  // own subtree, so `--approve` on fixtures cannot overwrite the mock baseline.
  setGoldenProvider(args.adapters);

  const config = loadGoldenConfig();
  const cases = selectCases(args, config);
  const env = currentEnvironment(args.adapters);

  console.log(`mode       ${args.approve ? 'APPROVE — this overwrites the stored goldens' : 'check'}`);
  console.log(`cases      ${cases.join(', ')}`);
  console.log(`adapters   ${args.adapters}${args.adapters === 'mock' ? '' : `  (store: test/golden/@${args.adapters}/)`}`);
  console.log(`env        ${describeEnvironment(env)}`);
  if (env.rendering.container === 'none') {
    console.log(
      '           no container: these goldens are valid on this machine only. ' +
      'See src/qa/environment.ts.',
    );
  }
  console.log(
    `thresholds ssim ≥ ${config.thresholds.minSsim} · peak ≤ ${config.thresholds.maxPeakDeviation}/255 · ` +
    `mean ≤ ${config.thresholds.maxMeanDeviation}/255 · changed ≤ ${(config.thresholds.maxChangedPixelRatio * 100).toFixed(4)}%`,
  );
  console.log('');

  if (args.approve) {
    for (const caseId of cases) {
      console.log(`${caseId}`);
      approveCase(caseId, config, args.compose, args.adapters, args.force);
      console.log('');
    }
    console.log(`approved ${cases.length} case(s). Verify with:  npm run golden`);
    console.log('');
    warnAboutComposition();
    return;
  }

  const outcomes = cases.map(caseId => {
    const outcome = checkCase(caseId, config, args.compose, env, args.adapters, args.force);
    const mark = outcome.status === 'pass' ? '✓' : outcome.status === 'fail' ? '✗' : '?';
    console.log(`${mark} ${caseId}${outcome.captureMs ? `  (captured in ${(outcome.captureMs / 1000).toFixed(1)}s)` : ''}`);
    if (outcome.reason) {
      const prefix =
        outcome.status === 'baseline-invalid'
          ? 'NOT EVALUATED — BASELINE INVALID: '
          : outcome.status === 'env-mismatch'
            ? 'NOT EVALUATED — ENVIRONMENT CHANGED: '
            : '';
      console.log(`    ${prefix}${outcome.reason}`);
    }
    for (const frame of outcome.frames) {
      const label = frame.time >= 0 ? `${frame.time.toFixed(3)}s` : '   —   ';
      const symbol = frame.status === 'match' ? '·' : frame.status === 'note' ? 'i' : '✗';
      console.log(`    ${symbol} ${label}  ${frame.detail}`);
    }
    console.log('');
    return outcome;
  });

  const failed = outcomes.filter(o => o.status === 'fail');
  const passed = outcomes.filter(o => o.status === 'pass');
  const envMismatch = outcomes.filter(o => o.status === 'env-mismatch');
  const baselineInvalid = outcomes.filter(o => o.status === 'baseline-invalid');
  const notEvaluated = outcomes.filter(o => isUnevaluated(o.status));

  // The two unevaluated causes are counted apart because the fix is different:
  // one is "re-approve on this machine", the other is "restore the files".
  console.log(
    `${passed.length} passed · ${failed.length} failed · ${notEvaluated.length} not evaluated` +
    (notEvaluated.length > 0
      ? ` (${baselineInvalid.length} invalid baseline, ${envMismatch.length} environment)`
      : ''),
  );
  console.log('');
  warnAboutComposition();

  if (failed.length > 0) {
    console.log('Drift is not automatically wrong. If the change is intended, approve it explicitly:');
    console.log(`  npm run golden -- --case ${failed.map(o => o.caseId).join(',')} --approve`);
    console.log('');
    process.exit(1);
  }
  // 2, not a third code: an exit code says what the caller should do, and for both
  // unevaluated causes that is the same — stop, and do not read this as a pass.
  if (notEvaluated.length > 0) process.exit(2);
}

/**
 * A golden run leaves `index.html` holding the last case it composed, which is
 * almost certainly not the run someone was about to render.
 *
 * `build-video`'s version binding already catches this and refuses — but it
 * catches it later, and a warning here costs nothing.
 */
function warnAboutComposition(): void {
  if (!composedSomething) return;
  console.log(
    'note: index.html now holds the last golden case composed. Recompose before build-video,\n' +
    '      or its version-binding check will (correctly) refuse.',
  );
  console.log('');
}

try {
  main();
} catch (error) {
  console.error(`\n${(error as Error).message}\n`);
  process.exit(1);
}
