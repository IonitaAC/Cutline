/**
 * PLAN entry point: prompt in, validated `StoryboardDraft` on disk.
 *
 *   npm run plan -- --prompt "Trailer de 30s pentru lansarea platformei"
 *   npm run plan -- --prompt "..." --style corporate-clean --duration 45 --music null
 *   npm run plan -- --prompt "..." --planner llm      # fails: no credentials
 *
 * This is step [1] of §2 and nothing more. It writes the draft; `npm run compose`
 * takes it from there. Keeping them separate is what makes "draft plus human
 * approval" a real workflow rather than a slogan — the JSON exists, and can be
 * read and edited, before a single credit is spent on generation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { planStoryboard, PlanRejectedError } from '../src/plan/orchestrator.js';
import { mockPlanner } from '../src/plan/mock-planner.js';
import { llmPlanner } from '../src/plan/llm-planner.js';
import type { PlanRequest, Planner } from '../src/plan/types.js';
import { AspectRatio, Language } from '../src/schema/storyboard.js';
import { loadStyleProfile, listStyleProfiles } from '../src/style/loader.js';
import { listMusicBeds } from '../src/music/loader.js';
import { formatFindings, summarise } from '../src/lint/runner.js';
import { fromRoot } from '../src/util/paths.js';

const PLANNERS: Record<string, Planner> = { mock: mockPlanner, llm: llmPlanner };

interface Args {
  prompt: string | null;
  style: string;
  duration: number;
  language: string;
  aspect: string;
  music: string | null;
  planner: string;
  title: string | null;
  runId: string | null;
  attempts: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    prompt: null,
    style: 'rapid-trailer',
    duration: 30,
    // English, matching `scripts/generate.ts`. These two disagreed until Stage 1
    // (plan §7): planning through `npm run plan` produced a Romanian draft and
    // planning through `npm run compose -- --prompt` produced an English one from
    // the same brief. The `ro` path is not going anywhere — Humans.ai is a
    // Romanian company and the enum member, the copy bank and the Piper
    // `ro_RO-mihai` backend all stay — it simply stops being what you get by
    // omitting the flag.
    language: 'en',
    aspect: '16:9',
    music: 'bed-hype-01',
    planner: 'mock',
    title: null,
    runId: null,
    attempts: 3,
  };

  const value = (i: number, flag: string): string => {
    const v = argv[i];
    if (v === undefined) throw new Error(`${flag} needs a value`);
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case '--prompt': args.prompt = value(++i, flag); break;
      case '--style': args.style = value(++i, flag); break;
      case '--duration': args.duration = Number(value(++i, flag)); break;
      case '--language': args.language = value(++i, flag); break;
      case '--aspect': args.aspect = value(++i, flag); break;
      case '--music': {
        const v = value(++i, flag);
        args.music = v === 'null' || v === 'none' ? null : v;
        break;
      }
      case '--planner': args.planner = value(++i, flag); break;
      case '--title': args.title = value(++i, flag); break;
      case '--run': args.runId = value(++i, flag); break;
      case '--attempts': args.attempts = Number(value(++i, flag)); break;
      default:
        throw new Error(`Unknown argument "${flag}"`);
    }
  }
  return args;
}

/** Deterministic run id from the brief, so re-planning overwrites in place. */
function defaultRunId(prompt: string): string {
  const slug = prompt
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .split('-')
    .slice(0, 5)
    .join('-');
  return `plan-${slug || 'untitled'}`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (!args.prompt) {
    throw new Error(
      'A prompt is required.\n' +
      '  npm run plan -- --prompt "Trailer de 30s pentru lansarea platformei"\n' +
      `  styles: ${listStyleProfiles().join(', ')}\n` +
      `  beds:   ${listMusicBeds().join(', ')}, or null`,
    );
  }

  const planner = PLANNERS[args.planner];
  if (!planner) throw new Error(`Unknown planner "${args.planner}". Available: ${Object.keys(PLANNERS).join(', ')}`);

  const request: PlanRequest = {
    prompt: args.prompt,
    targetDurationSec: args.duration,
    styleProfile: args.style,
    language: Language.parse(args.language),
    aspect: AspectRatio.parse(args.aspect),
    musicBedId: args.music,
    title: args.title,
  };

  const style = loadStyleProfile(args.style);
  const runId = args.runId ?? defaultRunId(args.prompt);

  const result = await planStoryboard(request, {
    planner,
    style,
    runId,
    maxAttempts: args.attempts,
  });

  /* ── write ── */

  const runDir = fromRoot('runs', runId);
  fs.mkdirSync(runDir, { recursive: true });

  const draftPath = path.join(runDir, 'storyboard.draft.json');
  fs.writeFileSync(draftPath, `${JSON.stringify(result.draft, null, 2)}\n`, 'utf-8');

  // §4: "Log every rejected draft; the rejection patterns tell you what to fix
  // in the prompt." The whole attempt log, accepted and rejected alike.
  fs.writeFileSync(
    path.join(runDir, 'plan.json'),
    `${JSON.stringify(
      {
        runId,
        request,
        planner: { id: result.plannerId, version: result.plannerVersion },
        promptKey: result.promptKey,
        estimatedTokens: result.estimatedTokens,
        acceptedOnAttempt: result.acceptedOnAttempt,
        constraints: result.constraints,
        attempts: result.attempts,
      },
      null,
      2,
    )}\n`,
    'utf-8',
  );

  fs.writeFileSync(
    path.join(runDir, 'report.pre-generation.json'),
    `${JSON.stringify(result.lint, null, 2)}\n`,
    'utf-8',
  );

  /* ── report ── */

  const draft = result.draft;
  console.log(`planner    ${result.plannerId}@${result.plannerVersion} · ~${result.estimatedTokens} tokens`);
  console.log(`style      ${style.label} (${style.id})`);
  console.log(`run        ${runId}`);
  console.log(`accepted   attempt ${result.acceptedOnAttempt} of ${result.attempts.length} made`);
  console.log(
    `plan       ${draft.scenes.length} scenes for ${draft.meta.targetDurationSec}s ` +
    `(band ${result.constraints.sceneCount.min}-${result.constraints.sceneCount.max}, ` +
    `avg shot ${result.constraints.averageShotSec}s)`,
  );
  console.log('');

  for (const attempt of result.attempts) {
    if (attempt.accepted) continue;
    console.log(`  ✗ attempt ${attempt.attempt} rejected at the ${attempt.stage} gate:`);
    for (const error of attempt.errors) console.log(`      ${error}`);
    for (const note of attempt.notes) console.log(`      (planner note: ${note})`);
  }
  if (result.attempts.length > 1) console.log('');

  for (const scene of draft.scenes) {
    const clips = scene.generate.length > 0 ? `${scene.generate.length} clip(s)` : '';
    console.log(
      `  ${scene.id.padEnd(4)} ${scene.template.padEnd(14)} ${scene.intent.padEnd(11)} ` +
      `${scene.weight.padEnd(7)} ${(scene.vo ? 'vo' : '  ').padEnd(3)} ${clips}`,
    );
  }
  console.log('');

  console.log(summarise('pre-generation', result.lint));
  for (const line of formatFindings(result.lint)) console.log(line);
  console.log('');

  console.log(`wrote runs/${runId}/storyboard.draft.json, plan.json, report.pre-generation.json`);
  console.log(`next: npm run compose -- --draft runs/${runId}/storyboard.draft.json`);
}

main().catch((error: unknown) => {
  if (error instanceof PlanRejectedError) {
    console.error(`\n${error.message}\n`);
    process.exit(1);
  }
  console.error(`\n${(error as Error).message}\n`);
  process.exit(1);
});
