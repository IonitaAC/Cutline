/**
 * Phase 4 exit criterion, measured.
 *
 *   npm run eval-plan
 *   npm run eval-plan -- --attempts 2      # the exit criterion's own ceiling
 *   npm run eval-plan -- --write           # keep every draft under runs/eval-plan/
 *
 * §15 Phase 4: "ten of ten eval prompts produce schema-valid drafts on first or
 * second attempt, and pass the pre-generation linter."
 *
 * Two numbers are reported separately and neither is rounded up: how many were
 * accepted, and on which attempt. A run where all ten pass on attempt 2 meets
 * the criterion and is still worth looking at, because it means the planner is
 * getting the first attempt wrong every time.
 *
 * §13's rubric — legible text, no overflow, cuts on beat — is not scored here.
 * Half of it needs a render, which is Phase 6. This measures the half that can
 * be measured without spending anything: does the plan step produce a draft the
 * pipeline will accept.
 */
import fs from 'node:fs';
import path from 'node:path';
import { EVAL_PROMPTS } from '../src/plan/evalset.js';
import { planStoryboard, PlanRejectedError, type PlanResult } from '../src/plan/orchestrator.js';
import { mockPlanner, DEFECT_IDS } from '../src/plan/mock-planner.js';
import { llmPlanner } from '../src/plan/llm-planner.js';
import type { Planner } from '../src/plan/types.js';
import { loadStyleProfile } from '../src/style/loader.js';
import type { Finding } from '../src/lint/types.js';
import { fromRoot } from '../src/util/paths.js';

const PLANNERS: Record<string, Planner> = { mock: mockPlanner, llm: llmPlanner };

interface Args {
  planner: string;
  attempts: number;
  write: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { planner: 'mock', attempts: 3, write: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case '--planner': args.planner = argv[++i] ?? 'mock'; break;
      case '--attempts': args.attempts = Number(argv[++i]); break;
      case '--write': args.write = true; break;
      default: throw new Error(`Unknown argument "${flag}"`);
    }
  }
  return args;
}

interface Row {
  id: string;
  style: string;
  language: string;
  targetDurationSec: number;
  ok: boolean;
  acceptedOnAttempt: number | null;
  scenes: number | null;
  generativeClips: number | null;
  lintErrors: number;
  lintWarnings: number;
  /** Rule ids that fired at warn level on the accepted draft. */
  warnRuleIds: string[];
  /** Gate that rejected each failed attempt, in order. */
  rejections: Array<{ attempt: number; stage: string; errors: string[] }>;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const planner = PLANNERS[args.planner];
  if (!planner) throw new Error(`Unknown planner "${args.planner}"`);

  const outDir = fromRoot('runs', 'eval-plan');
  if (args.write) fs.mkdirSync(outDir, { recursive: true });

  const rows: Row[] = [];

  for (const testCase of EVAL_PROMPTS) {
    const style = loadStyleProfile(testCase.request.styleProfile);
    const base: Omit<Row, 'ok' | 'acceptedOnAttempt' | 'scenes' | 'generativeClips' | 'lintErrors' | 'lintWarnings' | 'warnRuleIds' | 'rejections'> = {
      id: testCase.id,
      style: testCase.request.styleProfile,
      language: testCase.request.language,
      targetDurationSec: testCase.request.targetDurationSec,
    };

    let result: PlanResult;
    try {
      result = await planStoryboard(testCase.request, {
        planner,
        style,
        runId: `eval-plan/${testCase.id}`,
        maxAttempts: args.attempts,
      });
    } catch (error) {
      const attempts = error instanceof PlanRejectedError ? error.attempts : [];
      rows.push({
        ...base,
        ok: false,
        acceptedOnAttempt: null,
        scenes: null,
        generativeClips: null,
        lintErrors: 0,
        lintWarnings: 0,
        warnRuleIds: [],
        rejections: attempts.map(a => ({ attempt: a.attempt, stage: a.stage ?? '?', errors: a.errors })),
      });
      continue;
    }

    const warnings = result.lint.findings.filter((f: Finding) => f.severity === 'warn');
    rows.push({
      ...base,
      ok: true,
      acceptedOnAttempt: result.acceptedOnAttempt,
      scenes: result.draft.scenes.length,
      generativeClips: result.draft.scenes.reduce((sum, s) => sum + s.generate.length, 0),
      lintErrors: result.lint.counts.error,
      lintWarnings: warnings.length,
      warnRuleIds: [...new Set(warnings.map(f => f.ruleId))].sort(),
      rejections: result.attempts
        .filter(a => !a.accepted)
        .map(a => ({ attempt: a.attempt, stage: a.stage ?? '?', errors: a.errors })),
    });

    if (args.write) {
      fs.writeFileSync(
        path.join(outDir, `${testCase.id}.storyboard.json`),
        `${JSON.stringify(result.draft, null, 2)}\n`,
        'utf-8',
      );
    }
  }

  /* ── report ── */

  console.log(`planner    ${planner.id}@${planner.version}`);
  console.log(`attempts   ceiling ${args.attempts}`);
  console.log('');
  console.log('  prompt                   style              lang  target  att  scenes  clips  lint');
  console.log('  ' + '─'.repeat(84));

  for (const row of rows) {
    const status = row.ok ? String(row.acceptedOnAttempt) : '—';
    const lint = row.ok
      ? `${row.lintErrors}E ${row.lintWarnings}W`
      : 'not reached';
    console.log(
      `  ${row.id.padEnd(24)} ${row.style.padEnd(18)} ${row.language.padEnd(5)} ` +
      `${String(row.targetDurationSec).padStart(4)}s  ${status.padStart(3)}  ` +
      `${String(row.scenes ?? '—').padStart(6)}  ${String(row.generativeClips ?? '—').padStart(5)}  ${lint}`,
    );
  }
  console.log('');

  const passed = rows.filter(r => r.ok);
  const first = passed.filter(r => r.acceptedOnAttempt === 1).length;
  const second = passed.filter(r => r.acceptedOnAttempt === 2).length;
  const later = passed.filter(r => (r.acceptedOnAttempt ?? 0) > 2).length;
  const failed = rows.length - passed.length;
  const lintClean = passed.filter(r => r.lintErrors === 0).length;

  console.log(`accepted        ${passed.length}/${rows.length}`);
  console.log(`  attempt 1     ${first}`);
  console.log(`  attempt 2     ${second}`);
  if (later > 0) console.log(`  attempt 3+    ${later}`);
  if (failed > 0) console.log(`  never         ${failed}`);
  console.log(`lint errors 0   ${lintClean}/${rows.length}`);

  const warnRules = new Map<string, number>();
  for (const row of rows) {
    for (const id of row.warnRuleIds) warnRules.set(id, (warnRules.get(id) ?? 0) + 1);
  }
  if (warnRules.size > 0) {
    console.log('warnings by rule');
    for (const [id, count] of [...warnRules].sort()) console.log(`  ${id.padEnd(28)} ${count}`);
  }

  const retried = rows.filter(r => r.rejections.length > 0);
  if (retried.length > 0) {
    console.log('');
    console.log(`retry loop fired on ${retried.length}/${rows.length}:`);
    for (const row of retried) {
      for (const rejection of row.rejections) {
        console.log(`  ${row.id.padEnd(24)} attempt ${rejection.attempt} rejected at ${rejection.stage}: ${rejection.errors[0] ?? ''}`);
      }
    }
  }

  /* ── gate check ── */

  // Which defect a brief draws is a property of its hash, so a run of ten can
  // easily exercise the schema gate five times and the lint gate not at all.
  // This forces each one in turn and records which gate caught it, so "a bad
  // draft is stopped before a credit is spent" is a measurement rather than an
  // inference. Only meaningful for the mock, which is the only planner that can
  // be told to misbehave.
  const gates: Array<{ defect: string; stage: string; caught: boolean }> = [];
  if (planner === mockPlanner) {
    const probe = EVAL_PROMPTS[2]!;   // 40s explainer: has every template in play
    const style = loadStyleProfile(probe.request.styleProfile);

    for (const defectId of DEFECT_IDS) {
      process.env['MOCK_PLANNER_DEFECT'] = defectId;
      const outcome = await planStoryboard(probe.request, {
        planner,
        style,
        runId: `eval-plan/gate-${defectId}`,
        maxAttempts: 2,
      });
      const rejection = outcome.attempts.find(a => !a.accepted);
      gates.push({
        defect: defectId,
        stage: rejection?.stage ?? 'not applicable to this draft',
        caught: rejection !== undefined,
      });
    }
    delete process.env['MOCK_PLANNER_DEFECT'];

    console.log('');
    console.log('gate check — each seeded defect, forced once:');
    for (const gate of gates) {
      console.log(`  ${gate.caught ? '✓' : '·'} ${gate.defect.padEnd(28)} ${gate.stage}`);
    }
  }

  /* ── exit criterion ── */

  const meetsCriterion =
    passed.length === rows.length &&
    passed.every(r => (r.acceptedOnAttempt ?? 99) <= 2 && r.lintErrors === 0);

  console.log('');
  console.log(
    meetsCriterion
      ? `Phase 4 exit criterion met: ${passed.length}/${rows.length} schema-valid by attempt 2, all lint-clean.`
      : `Phase 4 exit criterion NOT met: ${passed.length}/${rows.length} accepted, ` +
        `${passed.filter(r => (r.acceptedOnAttempt ?? 99) <= 2 && r.lintErrors === 0).length}/${rows.length} by attempt 2 and lint-clean.`,
  );

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, 'summary.json'),
    `${JSON.stringify(
      {
        planner: `${planner.id}@${planner.version}`,
        attemptCeiling: args.attempts,
        generatedAt: new Date().toISOString(),
        totals: { cases: rows.length, accepted: passed.length, first, second, later, failed, lintClean },
        meetsCriterion,
        gates,
        rows,
      },
      null,
      2,
    )}\n`,
    'utf-8',
  );
  console.log(`wrote runs/eval-plan/summary.json`);

  if (!meetsCriterion) process.exit(1);
}

main().catch((error: unknown) => {
  console.error(`\n${(error as Error).message}\n`);
  process.exit(1);
});
