/**
 * Renders the ten eval prompts to watchable MP4s, for the human half of §13.
 *
 *   npm run review-renders                       # all ten, draft quality
 *   npm run review-renders -- --only raport-anual,recruiting-en
 *   npm run review-renders -- --quality high
 *   npm run review-renders -- --adapters mock --allow-mock
 *
 * ## Why this exists
 *
 * Two of the seven §13 criteria — "style consistent" and "hook lands" — are not
 * scored by `eval-run`, because no mechanical proxy for them is honest. They are
 * slots a person fills. But `eval-run` only *composes*; it never renders, so
 * until now there was nothing for that person to watch. Twenty review slots sat
 * empty behind a missing artefact rather than behind a missing opinion.
 *
 * So this is the other half of `npm run eval-run`: same ten prompts, same
 * deterministic mock planner, driven all the way to picture and sound.
 *
 * ## Why it recomposes instead of rendering what is on disk
 *
 * Every run in this repo shares one project-root `index.html`, and
 * `build-video` refuses to mux a version's audio over another version's picture
 * (the Phase 5 bug-2 guard). Composing immediately before each render is what
 * makes that guard pass honestly rather than being forced past with `--force`.
 * Assets come from the content-addressed cache, so the compose step is cheap —
 * nothing is regenerated and no credits are spent.
 *
 * ## Draft quality, deliberately
 *
 * The reviewer is judging pacing, copy, hook and consistency. None of those
 * changes with encoder effort, and draft is roughly three times faster. Pass
 * `--quality high` when the artefact is meant to be shown to someone else.
 *
 * One case failing does not stop the run: a reviewer with nine videos is better
 * off than a reviewer with none, and the failure is reported at the end with the
 * case that produced it.
 *
 * ## Stage 1: the mock refusal
 *
 * Plan §8. This is the review harness — its entire output is twenty videos a
 * person is asked to form an opinion from, on style consistency, hook, pacing
 * and legibility. Every one of those judgements is about the picture, and mock
 * media has no picture worth judging: a flat colour card with `FOOTAGE` burned
 * in at ~90px. Rendering the review set off it would produce twenty artefacts
 * that look like evidence and are not.
 *
 * So the check is on the *adapter set*, before anything composes, rather than on
 * the assets afterwards the way `scripts/render.ts` must do it — here the set is
 * still in hand, and refusing after 40 minutes of Chrome would be a poor joke.
 * It asks `mockSourcedKinds`, not `name === 'mock'`, so a mixed set that serves
 * speech from the mocks is caught too.
 *
 * `--allow-mock` overrides it and is forwarded to every `render.ts` child, which
 * would otherwise refuse the same run again for its own reasons.
 */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EVAL_PROMPTS } from '../src/plan/evalset.js';
import { fromRoot } from '../src/util/paths.js';
import { DEFAULT_ADAPTERS, adapterSetNames, mockSourcedKinds } from '../src/adapters/registry.js';

interface Args {
  only: string[] | null;
  quality: string;
  /** Which adapter set composes the assets. See src/adapters/registry.ts. */
  adapters: string;
  /** Render the review set off mock media anyway. See the header. */
  allowMock: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { only: null, quality: 'draft', adapters: DEFAULT_ADAPTERS, allowMock: false };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--adapters': {
        const value = argv[++i];
        if (!value) throw new Error(`--adapters needs one of: ${adapterSetNames()}`);
        args.adapters = value;
        break;
      }
      case '--allow-mock':
        args.allowMock = true;
        break;
      case '--only': {
        const value = argv[++i];
        if (!value) throw new Error('--only needs one or more comma-separated case ids');
        args.only = value.split(',').map(s => s.trim()).filter(Boolean);
        break;
      }
      case '--quality': {
        const value = argv[++i];
        if (value !== 'draft' && value !== 'high') throw new Error('--quality is draft or high');
        args.quality = value;
        break;
      }
      default:
        throw new Error(`Unknown argument "${argv[i]}"`);
    }
  }
  return args;
}

/** Run id these render into. Namespaced so review renders never collide with a golden or a real run. */
const runIdFor = (caseId: string): string => `review-${caseId}`;

const TSX = fromRoot('node_modules', 'tsx', 'dist', 'cli.mjs');

function run(script: string, argv: string[]): { ok: boolean; stdout: string } {
  const result = spawnSync(process.execPath, [TSX, fromRoot('scripts', script), ...argv], {
    encoding: 'utf-8',
    maxBuffer: 1 << 26,
    cwd: fromRoot('.'),
  });
  if (result.error) return { ok: false, stdout: result.error.message };
  return { ok: result.status === 0, stdout: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

interface Outcome {
  caseId: string;
  ok: boolean;
  output: string | null;
  detail: string;
}

/** Pulls the lines worth echoing out of a build-video run. */
function summarise(stdout: string): { output: string | null; detail: string } {
  const line = (needle: string): string | null =>
    stdout.split('\n').map(l => l.trim()).find(l => l.startsWith(needle)) ?? null;

  const output = line('output');
  const spec = stdout.split('\n').map(l => l.trim()).find(l => /^1920x1080 · /.test(l)) ?? '';
  const loud = stdout.split('\n').map(l => l.trim()).find(l => /LUFS/.test(l)) ?? '';
  const gates = line('gates') ?? '';
  return {
    output: output ? output.replace(/^output\s+/, '') : null,
    detail: [spec, loud, gates.replace(/^gates\s+/, 'gates ')].filter(Boolean).join(' · '),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  // Before the case list, before Chrome, before anything is composed. Also the
  // first place an unknown adapter set is named: `resolveAdapterSet` inside this
  // call throws listing every set that exists, which is what `--adapters
  // fixture-stock` now hits.
  const mockKinds = mockSourcedKinds(args.adapters);
  if (mockKinds.length > 0 && !args.allowMock) {
    throw new Error(
      `--adapters ${args.adapters} serves ${mockKinds.join(' and ')} from src/adapters/mock.ts.\n\n` +
      'The review set exists so a person can judge style consistency, hook, pacing and\n' +
      'legibility. Mock media is a flat colour card with FOOTAGE burned in at ~90px and a gated\n' +
      'sine wave for speech — none of those four questions has an answer over it, and twenty\n' +
      'MP4s that look like evidence and are not is worse than none.\n\n' +
      // Deliberately a literal, not `DEFAULT_ADAPTERS`. The default is `mock` at
      // ship, and telling someone to escape mock by asking for the default would
      // be a loop. This refusal wants the set with a real picture in it, whatever
      // the default happens to be.
      `Render from a set with real media instead:\n` +
      `  npm run review-renders -- --adapters fixture-ltx\n\n` +
      'Or do it deliberately — the honest case is checking the renderer itself, or a machine\n' +
      'with no GPU and no baked fixtures:\n' +
      `  npm run review-renders -- --adapters ${args.adapters} --allow-mock\n`,
    );
  }

  const cases = args.only
    ? EVAL_PROMPTS.filter(c => args.only!.includes(c.id))
    : EVAL_PROMPTS;
  if (cases.length === 0) {
    throw new Error(`--only matched no case ids. Known: ${EVAL_PROMPTS.map(c => c.id).join(', ')}`);
  }

  const totalSec = cases.reduce((a, c) => a + c.request.targetDurationSec, 0);
  console.log(`rendering  ${cases.length} eval case(s), ${totalSec}s of video, quality ${args.quality}`);
  console.log(`adapters   ${args.adapters}${mockKinds.length > 0 ? `  ⚠ MOCK ${mockKinds.join(', ')} (--allow-mock)` : ''}`);
  console.log('note       picture is the slow part (~3x realtime here); assets come from cache, nothing is generated');
  console.log('');

  const outcomes: Outcome[] = [];
  const wallStart = Date.now();

  for (const [index, evalCase] of cases.entries()) {
    const runId = runIdFor(evalCase.id);
    const request = evalCase.request;
    const started = Date.now();
    process.stdout.write(`[${index + 1}/${cases.length}] ${evalCase.id} … `);

    const composed = run('generate.ts', [
      '--prompt', request.prompt,
      '--style', request.styleProfile,
      '--duration', String(request.targetDurationSec),
      '--language', request.language,
      '--aspect', request.aspect,
      '--music', request.musicBedId ?? 'null',
      '--run', runId,
      '--version', '1',
      '--adapters', args.adapters,
    ]);

    if (!composed.ok) {
      console.log('compose FAILED');
      outcomes.push({ caseId: evalCase.id, ok: false, output: null, detail: 'compose failed' });
      continue;
    }

    // `--allow-mock` forwarded, or the child refuses this run for its own reasons
    // and the override the reviewer typed would evaporate at the process boundary.
    const rendered = run('render.ts', [
      '--run', runId,
      '--quality', args.quality,
      ...(args.allowMock ? ['--allow-mock'] : []),
    ]);
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);

    if (!rendered.ok) {
      console.log(`render FAILED (${elapsed}s)`);
      const tail = rendered.stdout.split('\n').filter(Boolean).slice(-3).join(' | ');
      outcomes.push({ caseId: evalCase.id, ok: false, output: null, detail: tail });
      continue;
    }

    const { output, detail } = summarise(rendered.stdout);
    console.log(`ok (${elapsed}s)`);
    outcomes.push({ caseId: evalCase.id, ok: true, output, detail });
  }

  /* ── summary ── */

  const wall = ((Date.now() - wallStart) / 1000 / 60).toFixed(1);
  const ok = outcomes.filter(o => o.ok);
  const failed = outcomes.filter(o => !o.ok);

  console.log('');
  console.log(`done       ${ok.length} rendered, ${failed.length} failed, ${wall} min`);
  console.log('');

  for (const outcome of outcomes) {
    console.log(`  ${outcome.ok ? '✓' : '✗'} ${outcome.caseId}`);
    if (outcome.output) console.log(`      ${outcome.output}`);
    if (outcome.detail) console.log(`      ${outcome.detail}`);
  }

  if (ok.length > 0) {
    console.log('');
    console.log(`Watch them in ${path.relative(fromRoot('.'), fromRoot('renders'))}/, then record a verdict per case:`);
    console.log('  npm run eval-run -- --review <case>:style-consistent=pass --reviewer "you" --note "why"');
    console.log('  npm run eval-run -- --review <case>:hook-lands=pass --reviewer "you" --note "why"');
    console.log('');
    console.log('While watching, §14 is the other half: note shot durations, transitions, text on-screen');
    console.log('time and whether cuts land on the beat. Those numbers are what styles/*.json should hold.');
  }

  if (failed.length > 0) process.exit(1);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
