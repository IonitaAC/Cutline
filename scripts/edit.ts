/**
 * EDIT entry point — implementation plan §2 step [7] and §15 Phase 5.
 *
 *   npm run edit -- --run trailer-ro --instruction "la 0:07 schimbă textul cu \"Lasă o urmă\""
 *   npm run edit -- --run trailer-ro --at 0:07 --set-text "Lasă o urmă" --slot caption
 *   npm run edit -- --run trailer-ro --scene s13 --set-vo "Avatarul rămâne al tău."
 *   npm run edit -- --run trailer-ro --undo
 *   npm run edit -- --run trailer-ro --history
 *
 * What this is: locate a scene by timestamp, patch one node of the **draft**, snapshot
 * it as a new version, recompose. Nothing here knows how a scene becomes pixels; the
 * recompose is `scripts/generate.ts` run as a child process, unchanged, which keeps the
 * edit logic and the rendering pipeline the separate, swappable concerns `CLAUDE.md`
 * asks for — and makes the wall-clock number the one a human actually waits.
 *
 * Four gates, cheapest first, deliberately the same shape as the Phase 4 orchestrator's
 * three so the two read alike:
 *
 *   1. **target and limits** — the scene, the slot and the request exist, and the value
 *      fits the schema's character ceiling. Costs nothing, catches most typos.
 *   2. **schema** — Zod re-validates the *whole* patched draft. A patch that broke a
 *      neighbouring invariant is not a patch, it is corruption.
 *   3. **single-node diff** — draft v(N) against v(N+1) must touch exactly one scene and
 *      only the intended field path. This is the Phase 5 exit criterion enforced in code
 *      rather than merely observed, and the diff is printed either way.
 *   4. **pre-generation lint, without autofix** — same reasoning as Phase 4's lint gate:
 *      a draft the linter repaired is not a draft the edit produced correctly. Findings
 *      that were already in v(N) are reported as inherited and do not block; an error the
 *      edit *introduced* stops it.
 *
 * Then the cost, computed from the adapters' own `cacheKey()` over both drafts, is
 * printed **before** anything is generated, and confirmed. That is "draft plus human
 * approval" (`CLAUDE.md`), and it is the entire point of a content-addressed cache: a
 * text edit invalidates zero keys and the recompose is a re-render, not a re-generation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { StoryboardDraft, type DurationWeight, type Emphasis } from '../src/schema/storyboard.js';
import { loadStyleProfile } from '../src/style/loader.js';
import { loadMusicBed } from '../src/music/loader.js';
import { runLint, formatFindings } from '../src/lint/runner.js';
import type { Finding } from '../src/lint/types.js';
import { DEFAULT_ADAPTERS, resolveAdapterSet } from '../src/adapters/registry.js';
import { sha256 } from '../src/adapters/cache.js';
import { PROJECT_ROOT, fromRoot } from '../src/util/paths.js';
import { formatZodError } from '../src/util/zod.js';
import { ruleIntentParser, SUPPORTED_FORMS } from '../src/edit/intent.js';
import { llmIntentParser } from '../src/edit/llm-intent.js';
import { formatTimeline, formatTimestamp, locateScene, parseTimestamp } from '../src/edit/locate.js';
import { applyEdit } from '../src/edit/patch.js';
import { checkSingleNode, diffDrafts, formatChanges } from '../src/edit/diff.js';
import { cacheImpact, formatCacheImpact } from '../src/edit/cost.js';
import {
  draftVersionPath,
  listRunIds,
  listRunVersions,
  newestDraftVersion,
  newestPair,
  readDraftBytes,
  readDraftVersion,
  resolvedVersionPath,
  serialiseDraft,
  unpairedDrafts,
  writeDraftVersion,
} from '../src/edit/history.js';
import {
  EditGateError,
  EditRefusedError,
  invalidatesGeneration,
  type EditIntent,
  type EditOp,
  type EditTarget,
  type IntentParser,
} from '../src/edit/types.js';

const PARSERS: Record<string, IntentParser> = { rule: ruleIntentParser, llm: llmIntentParser };

interface Args {
  run: string | null;
  instruction: string | null;
  parser: string;
  /**
   * Which adapter set the cost report is measured against, and which the
   * recompose uses. Must match what the run was composed with: a cache key
   * carries the adapter id and version, so costing a fixture run against the
   * mock adapters would report invalidations for keys this run never had.
   */
  adapters: string;
  at: string | null;
  scene: string | null;
  setText: string | null;
  setVo: string | null;
  setWeight: string | null;
  setEmphasis: string | null;
  setFootagePrompt: string | null;
  slot: string | null;
  index: number | null;
  yes: boolean;
  recompose: boolean;
  revertTo: number | null;
  undo: boolean;
  history: boolean;
}

const USAGE = [
  'Usage:',
  '  npm run edit -- --run <runId> --instruction "la 0:07 schimbă textul cu \\"Text nou\\""',
  '  npm run edit -- --run <runId> --at 0:07 --set-text "Text nou" [--slot caption]',
  '  npm run edit -- --run <runId> --scene s13 --set-vo "Replică nouă"',
  '  npm run edit -- --run <runId> --at 0:07 --set-weight long | --set-emphasis high',
  '  npm run edit -- --run <runId> --scene s6 --set-footage-prompt "…" [--index 0]',
  '  npm run edit -- --run <runId> --undo | --revert-to 1 | --history',
  '',
  'Flags:',
  '  --parser rule|llm   how a free-text --instruction is parsed (default rule; llm throws)',
  '  --yes               skip the cost confirmation',
  '  --no-recompose      patch and snapshot only, do not rebuild index.html',
].join('\n');

function parseArgs(argv: string[]): Args {
  const args: Args = {
    run: null,
    instruction: null,
    parser: 'rule',
    adapters: DEFAULT_ADAPTERS,
    at: null,
    scene: null,
    setText: null,
    setVo: null,
    setWeight: null,
    setEmphasis: null,
    setFootagePrompt: null,
    slot: null,
    index: null,
    yes: false,
    recompose: true,
    revertTo: null,
    undo: false,
    history: false,
  };

  const value = (i: number, flag: string): string => {
    const v = argv[i];
    if (v === undefined) throw new Error(`${flag} needs a value`);
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case '--run': args.run = value(++i, flag); break;
      case '--instruction': args.instruction = value(++i, flag); break;
      case '--parser': args.parser = value(++i, flag); break;
      case '--adapters': args.adapters = value(++i, flag); break;
      case '--at': args.at = value(++i, flag); break;
      case '--scene': args.scene = value(++i, flag); break;
      case '--set-text': args.setText = value(++i, flag); break;
      case '--set-vo': args.setVo = value(++i, flag); break;
      case '--set-weight': args.setWeight = value(++i, flag); break;
      case '--set-emphasis': args.setEmphasis = value(++i, flag); break;
      case '--set-footage-prompt': args.setFootagePrompt = value(++i, flag); break;
      case '--slot': args.slot = value(++i, flag); break;
      case '--index': args.index = Number(value(++i, flag)); break;
      case '--yes': args.yes = true; break;
      case '--no-recompose': args.recompose = false; break;
      case '--revert-to': args.revertTo = Number(value(++i, flag)); break;
      case '--undo': args.undo = true; break;
      case '--history': args.history = true; break;
      default:
        throw new Error(`Unknown argument "${flag}"\n\n${USAGE}`);
    }
  }
  return args;
}

/* ─────────────── intent from explicit flags ─────────────── */

/**
 * Explicit flags bypass parsing entirely.
 *
 * Not a convenience: it is the only path that is guaranteed to behave the same when
 * the parser behind `--parser` changes. Every refusal message in this tool ends by
 * pointing here.
 */
function intentFromFlags(args: Args): EditIntent | null {
  const ops: EditOp[] = [];
  if (args.setText !== null) ops.push({ kind: 'set-text', slot: args.slot, value: args.setText });
  if (args.setVo !== null) ops.push({ kind: 'set-vo', value: args.setVo });
  // Cast, then validated in patch.ts against the Zod enum — flags are strings.
  if (args.setWeight !== null) ops.push({ kind: 'set-weight', value: args.setWeight as DurationWeight });
  if (args.setEmphasis !== null) ops.push({ kind: 'set-emphasis', value: args.setEmphasis as Emphasis });
  if (args.setFootagePrompt !== null) {
    ops.push({ kind: 'set-footage-prompt', index: args.index, value: args.setFootagePrompt });
  }

  if (ops.length === 0) return null;
  if (ops.length > 1) {
    throw new EditRefusedError(
      `${ops.length} operations given (${ops.map(o => o.kind).join(', ')}). One edit changes one thing, ` +
      'so the diff stays reviewable. Run them one after another — each gets its own version.',
    );
  }

  const target = targetFromFlags(args);
  if (!target) {
    throw new EditRefusedError(`--set-* needs a target: --at <timestamp> or --scene <id>.\n\n${USAGE}`);
  }

  return {
    target,
    op: ops[0]!,
    source: null,
    parserId: 'explicit-flags',
    parserVersion: '1',
    notes: ['parsing bypassed: the operation came from flags'],
  };
}

function targetFromFlags(args: Args): EditTarget | null {
  if (args.scene !== null && args.at !== null) {
    throw new EditRefusedError('--at and --scene are two answers to the same question. Pass one.');
  }
  if (args.scene !== null) return { kind: 'scene', sceneId: args.scene };
  if (args.at !== null) return { kind: 'timestamp', atSec: parseTimestamp(args.at), raw: args.at };
  return null;
}

/**
 * `locateScene`, plus the timeline on a refusal.
 *
 * A bad timestamp is the most likely thing to go wrong in this whole command, and the
 * fix is always visible from the scene windows. Printing them turns "7.5 is outside
 * this run" into an answer instead of an invitation to open the JSON.
 */
function locateOrExplain(
  resolved: Parameters<typeof locateScene>[0],
  target: EditTarget,
  runId: string,
  version: number,
): ReturnType<typeof locateScene> {
  try {
    return locateScene(resolved, target);
  } catch (error) {
    if (error instanceof EditRefusedError) {
      throw new EditRefusedError(
        `${error.message}\n\n  ${runId} v${version} timeline (${resolved.totalDurationSec.toFixed(3)}s):\n` +
        formatTimeline(resolved).join('\n'),
      );
    }
    throw error;
  }
}

/* ─────────────── gate 4: lint, without autofix ─────────────── */

/** ruleId + scene + the slot when the rule names one, so a second slot is a new finding. */
const fingerprint = (f: Finding): string =>
  `${f.ruleId}|${f.sceneId ?? ''}|${String((f.values as Record<string, unknown> | undefined)?.['slot'] ?? '')}`;

interface LintGate {
  introduced: Finding[];
  inherited: Finding[];
  blocked: boolean;
}

/**
 * Runs the pre-generation rule set on both drafts with autofix **off**, and blocks on
 * errors the edit introduced.
 *
 * Why the comparison rather than a flat "no errors": `compose` runs the linter *with*
 * autofix, so a draft snapshot can legitimately carry a finding the linter repairs on
 * every build (`trailer-ro`'s outro tagline is 39 chars against a 34-char profile cap,
 * and has been since Phase 1). Blocking on that would make every edit to every other
 * scene impossible, while ignoring lint entirely would let an edit ship a caption
 * nobody can read. What the gate owes is the edit's own damage.
 */
function lintGate(
  base: StoryboardDraft,
  patched: StoryboardDraft,
  runId: string,
  styleId: string,
): LintGate {
  const style = loadStyleProfile(styleId);
  const music = base.meta.musicBedId ? loadMusicBed(base.meta.musicBedId) : null;
  const options = { runId, autofix: false, write: false };

  const before = runLint({ phase: 'pre-generation', style, draft: base, music }, options);
  const after = runLint({ phase: 'pre-generation', style, draft: patched, music }, options);

  const known = new Set(before.report.findings.map(fingerprint));
  const introduced = after.report.findings.filter(f => !known.has(fingerprint(f)));
  const inherited = after.report.findings.filter(f => known.has(fingerprint(f)));

  return {
    introduced,
    inherited,
    blocked: introduced.some(f => f.severity === 'error'),
  };
}

/* ─────────────── confirmation ─────────────── */

/**
 * Reads one line from stdin.
 *
 * Hand-rolled rather than `readline/promises` so that a closed or empty stdin resolves
 * to null instead of hanging: this command is run from scripts as often as by hand, and
 * a build that blocks forever waiting for a keypress is worse than one that refuses.
 */
function readLine(): Promise<string | null> {
  return new Promise(resolve => {
    let buffer = '';
    const done = (answer: string | null): void => {
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.pause();
      resolve(answer);
    };
    const onData = (chunk: Buffer | string): void => {
      buffer += chunk.toString();
      const newline = buffer.indexOf('\n');
      if (newline >= 0) done(buffer.slice(0, newline));
    };
    const onEnd = (): void => done(buffer.length > 0 ? buffer : null);

    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.resume();
  });
}

async function confirm(prompt: string): Promise<void> {
  process.stdout.write(`${prompt} [y/N] `);
  const answer = await readLine();
  if (answer === null) {
    console.log('');
    throw new EditRefusedError(
      'No answer on stdin, so nothing was written.\n' +
      '  Pass --yes to approve without being asked, or pipe an answer:  echo y | npm run edit -- …',
    );
  }
  if (!/^\s*(y|yes|d|da)\s*$/i.test(answer)) {
    throw new EditRefusedError('Declined. Nothing was written and nothing was generated.');
  }
}

/* ─────────────── recompose ─────────────── */

interface Recomposed { seconds: number; status: number | null }

function recompose(runId: string, version: number, draftPath: string, adapters: string): Recomposed {
  const tsx = fromRoot('node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!fs.existsSync(tsx)) {
    throw new Error(`tsx not found at ${tsx}. Run npm install, or re-run with --no-recompose.`);
  }

  // Relative, so the child's own report reads like a command a human would type.
  const relative = path.relative(PROJECT_ROOT, draftPath);
  const argv = [
    tsx,
    fromRoot('scripts', 'generate.ts'),
    '--draft', relative,
    '--run', runId,
    '--version', String(version),
    '--adapters', adapters,
  ];

  const shown =
    `--draft ${relative} --run ${runId} --version ${version}` +
    (adapters === 'mock' ? '' : ` --adapters ${adapters}`);
  console.log(`recompose  node tsx scripts/generate.ts ${shown}`);
  console.log('');

  const started = Date.now();
  const result = spawnSync(process.execPath, argv, { stdio: 'inherit', cwd: PROJECT_ROOT });
  const seconds = (Date.now() - started) / 1000;

  if (result.error) throw result.error;
  return { seconds, status: result.status };
}

/* ─────────────── modes ─────────────── */

function showHistory(runId: string): void {
  const versions = listRunVersions(runId);
  if (versions.length === 0) {
    throw new EditRefusedError(
      `Run "${runId}" has no storyboard versions. Runs available: ${listRunIds().join(', ') || '(none)'}`,
    );
  }

  console.log(`run        ${runId}`);
  console.log('');
  for (const entry of versions) {
    const draft = entry.hasDraft ? path.basename(draftVersionPath(runId, entry.version)) : '(no draft snapshot)';
    const resolved = entry.hasResolved ? path.basename(resolvedVersionPath(runId, entry.version)) : '(not composed)';
    const editRecord = fromRoot('runs', runId, `edit.v${entry.version}.json`);
    let how = '';
    if (fs.existsSync(editRecord)) {
      const record = JSON.parse(fs.readFileSync(editRecord, 'utf-8')) as {
        mode?: string; sceneId?: string; op?: string; instruction?: string | null; revertedTo?: number;
      };
      how = record.mode === 'revert'
        ? `revert to v${record.revertedTo}`
        : `${record.op ?? 'edit'} on ${record.sceneId ?? '?'}${record.instruction ? ` — ${JSON.stringify(record.instruction)}` : ''}`;
    }
    console.log(`  v${String(entry.version).padEnd(3)} ${draft.padEnd(28)} ${resolved.padEnd(20)} ${how}`);
  }
  console.log('');
  console.log('Versions are append-only. Undo is a new version whose draft is a byte copy of an older one,');
  console.log('so every asset it needs is already in the cache.');
}

async function runRevert(args: Args, runId: string): Promise<void> {
  /*
   * Positioned on drafts, not on complete pairs.
   *
   * A revert copies draft bytes forward and never reads the resolved half, so
   * `newestPair` asked for something this path does not use — and after a
   * `--no-recompose` edit that requirement rewinds the answer by one version,
   * making the edit invisible to undo. See `newestDraftVersion`.
   */
  const fromVersion = newestDraftVersion(runId);
  const currentDraft = readDraftVersion(runId, fromVersion);
  const to = args.revertTo ?? fromVersion - 1;

  if (to < 1 || to >= fromVersion) {
    throw new EditRefusedError(
      `Cannot revert v${fromVersion} to v${to}. Pick an existing earlier version:\n` +
      listRunVersions(runId)
        .filter(v => v.hasDraft && v.version < fromVersion)
        .map(v => `    --revert-to ${v.version}`)
        .join('\n'),
    );
  }

  if (!listRunVersions(runId).some(v => v.version === to && v.hasDraft)) {
    throw new EditRefusedError(
      `${runId} has no draft snapshot for v${to}. Available:\n` +
      listRunVersions(runId)
        .filter(v => v.hasDraft)
        .map(v => `    --revert-to ${v.version}`)
        .join('\n'),
    );
  }

  const bytes = readDraftBytes(runId, to);
  const next = fromVersion + 1;

  /* gate 2: an old snapshot still has to validate. Schemas change; files do not. */
  const parsed = StoryboardDraft.safeParse(JSON.parse(bytes));
  if (!parsed.success) {
    throw new EditGateError(2, 'schema', formatZodError(parsed.error));
  }
  const target = parsed.data;

  /* gate 4: and it still has to lint. Gate 3 does not apply — a revert legitimately
     touches every scene the edits since v${to} touched, which is the point. */
  const lint = lintGate(currentDraft, target, runId, currentDraft.meta.styleProfile);

  const changes = diffDrafts(currentDraft, target);
  const impact = cacheImpact(currentDraft, target, resolveAdapterSet(args.adapters));

  console.log(`run        ${runId}`);
  console.log(`revert     v${fromVersion} → content of v${to}, written as v${next}`);
  console.log(`identical  sha256(draft.v${to}) ${sha256(bytes).slice(0, 16)}…`);
  console.log('');
  console.log(`diff       ${changes.length} change(s) undone, ${new Set(changes.map(c => c.sceneId)).size} scene(s):`);
  for (const line of formatChanges(changes)) console.log(line);
  console.log('');
  for (const line of formatCacheImpact(impact)) console.log(line);
  if (lint.introduced.length > 0) {
    console.log('');
    console.log(`lint       ${lint.introduced.length} finding(s) the revert reintroduces:`);
    for (const line of formatFindings({ ...emptyReport(runId), findings: lint.introduced })) console.log(line);
  }
  console.log('');

  if (lint.blocked) {
    throw new EditGateError(4, 'pre-generation lint', 'reverting would reintroduce a blocking error (above).');
  }
  if (!args.yes) await confirm(`Write v${next} as a copy of v${to}?`);

  const file = writeDraftVersion(runId, next, bytes);
  writeEditRecord(runId, next, {
    mode: 'revert',
    fromVersion,
    toVersion: next,
    revertedTo: to,
    instruction: null,
    changes,
    cache: impact,
  });
  console.log(`wrote      ${path.relative(PROJECT_ROOT, file)}`);
  console.log('');

  if (!args.recompose) return;
  const done = recompose(runId, next, file, args.adapters);
  report(runId, next, done);
}

async function runEdit(args: Args, runId: string): Promise<void> {
  /*
   * An edit genuinely needs the pair: `--at 0:07` is meaningless without the
   * resolved storyboard's absolute times. But `newestPair` answers with the
   * newest *complete* version, so after a `--no-recompose` edit it would hand
   * back the version before it — and this would patch a stale draft, then fail
   * several gates later on the append-only guard with a message about
   * overwriting rather than about the real problem.
   *
   * So say the real thing, here, before any work happens.
   */
  const uncomposed = unpairedDrafts(runId).filter(v => v > (newestPair(runId).version));
  if (uncomposed.length > 0) {
    const version = uncomposed[uncomposed.length - 1]!;
    const relDraft = path.relative(PROJECT_ROOT, draftVersionPath(runId, version)).split(path.sep).join('/');
    throw new EditRefusedError(
      `${runId} has an uncomposed draft at v${version}.\n\n` +
      `  \`--no-recompose\` snapshots the patched draft without building\n` +
      `  storyboard.v${version}.json, and a timestamp cannot be resolved to a scene\n` +
      `  without it. Editing on top of that would patch v${newestPair(runId).version} and lose the v${version} edit.\n\n` +
      `  Compose it:  npm run compose -- --draft ${relDraft} --run ${runId} --version ${version}\n` +
      `  Or undo it:  npm run edit -- --run ${runId} --undo`,
    );
  }

  const { version: fromVersion, draft, resolved } = newestPair(runId);
  const next = fromVersion + 1;
  const style = loadStyleProfile(draft.meta.styleProfile);

  /* ── intent ── */

  let intent = intentFromFlags(args);
  if (!intent) {
    if (args.instruction === null) {
      throw new EditRefusedError(
        `Nothing to do: pass --instruction "…" or an explicit --set-* flag.\n\n${USAGE}\n\n` +
        'Instruction forms the rule parser understands:\n' +
        SUPPORTED_FORMS.map(f => `  ${f}`).join('\n'),
      );
    }
    const parser = PARSERS[args.parser];
    if (!parser) {
      throw new EditRefusedError(`Unknown parser "${args.parser}". Available: ${Object.keys(PARSERS).join(', ')}`);
    }
    intent = parser.parse({ instruction: args.instruction, storyboard: resolved, draft });
  }

  /* ── locate ── */

  const located = locateOrExplain(resolved, intent.target, runId, fromVersion);

  console.log(`run        ${runId} v${fromVersion} → v${next}`);
  console.log(`parser     ${intent.parserId}@${intent.parserVersion}`);
  if (intent.source !== null) console.log(`instruction ${JSON.stringify(intent.source)}`);
  console.log(
    `scene      ${located.scene.id} (${located.scene.template}) ` +
    `${formatTimestamp(located.startSec)} → ${formatTimestamp(located.endSec)}  ` +
    `[${located.startSec.toFixed(3)}s, ${located.endSec.toFixed(3)}s)  via ${located.via}`,
  );
  console.log(`operation  ${intent.op.kind}`);
  for (const note of intent.notes) console.log(`  · ${note}`);

  /* ── gate 1: target and limits ── */

  const patch = applyEdit(draft, located.scene.id, intent.op, style);
  for (const note of patch.notes) console.log(`  · ${note}`);
  console.log('');

  /* ── gate 2: schema ── */

  const serialised = serialiseDraft(patch.draft);
  const reparsed = StoryboardDraft.safeParse(JSON.parse(serialised));
  if (!reparsed.success) {
    throw new EditGateError(
      2, 'schema',
      `${formatZodError(reparsed.error)}\n  The patched draft does not validate. Nothing was written.`,
    );
  }

  /* ── gate 3: single-node diff ── */

  const changes = diffDrafts(draft, reparsed.data);
  const verdict = checkSingleNode(changes, {
    sceneId: located.scene.id,
    allowedPaths: patch.intendedPaths,
  });

  console.log(`diff       ${changes.length} change(s) · ${verdict.scenesTouched.length} scene(s) touched`);
  for (const line of formatChanges(changes)) console.log(line);
  console.log('');

  if (!verdict.ok) {
    throw new EditGateError(
      3, 'single-node diff',
      verdict.problems.map(p => `  ${p}`).join('\n') +
      '\n  The exit criterion for this phase is that an edit changes exactly one scene.',
    );
  }

  /* ── gate 4: pre-generation lint, no autofix ── */

  const lint = lintGate(draft, reparsed.data, runId, draft.meta.styleProfile);
  console.log(
    `lint       ${lint.introduced.length} finding(s) introduced · ${lint.inherited.length} inherited from v${fromVersion} ` +
    '(pre-generation, autofix off)',
  );
  for (const line of formatFindings({ ...emptyReport(runId), findings: lint.introduced })) console.log(line);
  for (const finding of lint.inherited) {
    console.log(`  ℹ inherited ${finding.ruleId}${finding.sceneId ? ` ${finding.sceneId}` : ''}: ${finding.message}`);
  }
  console.log('');

  if (lint.blocked) {
    throw new EditGateError(
      4, 'pre-generation lint',
      '  the edit introduces the error(s) above. A draft the linter would have to repair is not a\n' +
      '  draft the edit produced correctly, so this stops here rather than at compose time.',
    );
  }

  /* ── cost, before anything is generated ── */

  const impact = cacheImpact(draft, reparsed.data, resolveAdapterSet(args.adapters));
  for (const line of formatCacheImpact(impact)) console.log(line);

  // Cross-check the measurement against what the operation is supposed to cost. The
  // two can only disagree if a cache key stopped covering what it covers, and that
  // is a bug worth stopping for rather than an anomaly to notice on an invoice.
  const expected = invalidatesGeneration(intent.op) ? 1 : 0;
  if (impact.invalidated.length !== expected) {
    throw new EditGateError(
      1, 'cost contract',
      `  ${intent.op.kind} should invalidate exactly ${expected} cache key(s), ` +
      `but ${impact.invalidated.length} changed.\n` +
      '  Either the operation touched a generation request it should not have, or\n' +
      '  Adapter.cacheKey() no longer covers the field that was edited.',
    );
  }
  console.log('');

  if (!args.yes) {
    await confirm(
      impact.credits > 0
        ? `Spend ${impact.credits} credit(s) and write v${next}?`
        : `Write v${next}? Nothing is generated: every asset it needs is already cached.`,
    );
  }

  /* ── write ── */

  const file = writeDraftVersion(runId, next, serialised);
  writeEditRecord(runId, next, {
    mode: 'edit',
    fromVersion,
    toVersion: next,
    instruction: intent.source,
    parser: { id: intent.parserId, version: intent.parserVersion },
    target: intent.target,
    op: intent.op.kind,
    operation: intent.op,
    sceneId: located.scene.id,
    window: { startSec: located.startSec, endSec: located.endSec, via: located.via },
    intendedPaths: patch.intendedPaths,
    changes,
    lint: { introduced: lint.introduced, inherited: lint.inherited },
    cache: impact,
  });

  console.log(`wrote      ${path.relative(PROJECT_ROOT, file)}`);
  console.log(`           runs/${runId}/edit.v${next}.json`);
  console.log('');

  if (!args.recompose) {
    console.log(`next: npm run compose -- --draft runs/${runId}/storyboard.draft.v${next}.json --run ${runId} --version ${next}`);
    return;
  }

  const done = recompose(runId, next, file, args.adapters);
  report(runId, next, done);
}

/* ─────────────── shared reporting ─────────────── */

const emptyReport = (runId: string) => ({
  runId,
  phase: 'pre-generation' as const,
  generatedAt: new Date().toISOString(),
  counts: { error: 0, warn: 0, info: 0 },
  findings: [] as Finding[],
  fixes: [] as string[],
});

/**
 * The per-version audit trail. Written next to the snapshots, one file per version,
 * because "which instruction produced v3" is the first question anyone reviewing a
 * storyboard history asks and the diff alone cannot answer it.
 */
function writeEditRecord(runId: string, version: number, record: Record<string, unknown>): void {
  const dir = fromRoot('runs', runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `edit.v${version}.json`),
    `${JSON.stringify({ runId, writtenAt: new Date().toISOString(), ...record }, null, 2)}\n`,
    'utf-8',
  );
}

function report(runId: string, version: number, done: Recomposed): void {
  console.log('');
  console.log(`recomposed v${version} in ${done.seconds.toFixed(2)}s (wall clock, including process start-up)`);
  if (done.status !== 0) {
    throw new Error(
      `compose exited with status ${String(done.status)}. The draft snapshot stands — versions are ` +
      'append-only, so nothing was lost. Fix the cause and recompose:\n' +
      `  npm run compose -- --draft runs/${runId}/storyboard.draft.v${version}.json --run ${runId} --version ${version}`,
    );
  }
  console.log(`next: npm run dev   (scrub it)   ·   npm run edit -- --run ${runId} --undo   (free)`);
}

/* ─────────────── main ─────────────── */

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (!args.run) {
    throw new EditRefusedError(
      `--run is required: an edit is always an edit *of a run*.\n` +
      `  Runs with a composed storyboard: ${listRunIds().join(', ') || '(none)'}\n\n${USAGE}`,
    );
  }

  if (args.history) {
    showHistory(args.run);
    return;
  }
  if (args.undo || args.revertTo !== null) {
    await runRevert(args, args.run);
    return;
  }
  await runEdit(args, args.run);
}

main().catch((error: unknown) => {
  if (error instanceof EditRefusedError) {
    console.error(`\n${error.message}\n`);
    // A refusal is a normal outcome of "draft plus human approval", not a crash.
    // Still a non-zero exit: a caller in a loop must not read it as success.
    process.exit(2);
  }
  console.error(`\n${(error as Error).message}\n`);
  process.exit(1);
});
