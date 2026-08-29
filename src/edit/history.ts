/**
 * Version history for a run — implementation plan §15 Phase 5, "Undo is free".
 *
 * A run directory holds pairs:
 *
 *   storyboard.draft.v1.json    the editable input   (StoryboardDraft)
 *   storyboard.v1.json          the build output     (StoryboardResolved)
 *
 * Same N ties the pair together. **Append-only**: nothing is ever rewritten and
 * nothing is ever deleted, which is precisely what makes undo free — reverting is
 * writing v(N+1) as a copy of an older draft, not unwinding a mutation. Every
 * asset it references is already in the content-addressed cache, so a revert
 * regenerates nothing.
 *
 * Why the draft and not only the resolved file: retime regenerates the resolved
 * storyboard from the draft on every compose, so patching the resolved output
 * would be discarded on the next recompose. The draft is the durable artefact
 * (plan §2: "The storyboard JSON, not the HTML, is the durable artifact"), and
 * the edit loop needs the *editable* half of it snapshotted per version, not just
 * the timed half.
 */
import fs from 'node:fs';
import path from 'node:path';
import { StoryboardDraft, StoryboardResolved } from '../schema/storyboard.js';
import { fromRoot } from '../util/paths.js';
import { parseOrThrow } from '../util/zod.js';
import { EditRefusedError } from './types.js';

const RESOLVED_RE = /^storyboard\.v(\d+)\.json$/;
const DRAFT_RE = /^storyboard\.draft\.v(\d+)\.json$/;

export const runDir = (runId: string): string => fromRoot('runs', runId);

export const draftVersionPath = (runId: string, version: number): string =>
  path.join(runDir(runId), `storyboard.draft.v${version}.json`);

export const resolvedVersionPath = (runId: string, version: number): string =>
  path.join(runDir(runId), `storyboard.v${version}.json`);

export interface VersionEntry {
  version: number;
  hasDraft: boolean;
  hasResolved: boolean;
}

export function listRunVersions(runId: string): VersionEntry[] {
  const dir = runDir(runId);
  if (!fs.existsSync(dir)) return [];

  const versions = new Map<number, VersionEntry>();
  const entry = (n: number): VersionEntry => {
    const found = versions.get(n) ?? { version: n, hasDraft: false, hasResolved: false };
    versions.set(n, found);
    return found;
  };

  for (const name of fs.readdirSync(dir)) {
    const draft = DRAFT_RE.exec(name);
    if (draft) {
      entry(Number(draft[1])).hasDraft = true;
      continue;
    }
    const resolved = RESOLVED_RE.exec(name);
    if (resolved) entry(Number(resolved[1])).hasResolved = true;
  }

  return [...versions.values()].sort((a, b) => a.version - b.version);
}

export function listRunIds(): string[] {
  const dir = fromRoot('runs');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name)
    .filter(name => listRunVersions(name).some(v => v.hasResolved))
    .sort();
}

export function readDraftVersion(runId: string, version: number): StoryboardDraft {
  const file = draftVersionPath(runId, version);
  if (!fs.existsSync(file)) {
    throw new EditRefusedError(
      `No editable draft for ${runId} v${version} (${path.relative(fromRoot(), file)} is missing).\n` +
      '  A run composed before Phase 5 only snapshotted the resolved storyboard, and the\n' +
      '  resolved storyboard is a build output — patching it would be thrown away by the\n' +
      '  next retime. Recompose once to snapshot the draft:\n' +
      `    npm run compose -- --draft <the storyboard this run was composed from>`,
    );
  }
  return parseOrThrow(
    StoryboardDraft,
    JSON.parse(fs.readFileSync(file, 'utf-8')),
    path.basename(file),
  );
}

export function readResolvedVersion(runId: string, version: number): StoryboardResolved {
  const file = resolvedVersionPath(runId, version);
  if (!fs.existsSync(file)) {
    throw new EditRefusedError(`No resolved storyboard at ${path.relative(fromRoot(), file)}.`);
  }
  return parseOrThrow(
    StoryboardResolved,
    JSON.parse(fs.readFileSync(file, 'utf-8')),
    path.basename(file),
  );
}

/** Raw bytes, for a revert that must be provably identical to what it reverts to. */
export function readDraftBytes(runId: string, version: number): string {
  return fs.readFileSync(draftVersionPath(runId, version), 'utf-8');
}

export interface NewestPair {
  version: number;
  draft: StoryboardDraft;
  resolved: StoryboardResolved;
}

/**
 * The newest version that has both halves.
 *
 * Deliberately strict about the pair. A resolved file without its draft cannot be
 * edited (there is nothing to patch), and a draft without its resolved file has
 * no absolute times, so a timestamp cannot be resolved to a scene.
 */
export function newestPair(runId: string): NewestPair {
  const versions = listRunVersions(runId);
  if (versions.length === 0) {
    throw new EditRefusedError(
      `Run "${runId}" has no storyboard versions.\n` +
      `  Runs available to edit: ${listRunIds().join(', ') || '(none)'}`,
    );
  }

  const newestResolved = [...versions].reverse().find(v => v.hasResolved);
  if (!newestResolved) {
    throw new EditRefusedError(`Run "${runId}" has no resolved storyboard. Run npm run compose first.`);
  }

  // readDraftVersion throws the explanatory error when the pair is incomplete.
  const draft = readDraftVersion(runId, newestResolved.version);
  const resolved = readResolvedVersion(runId, newestResolved.version);

  if (resolved.version !== newestResolved.version) {
    throw new EditRefusedError(
      `${path.basename(resolvedVersionPath(runId, newestResolved.version))} declares version ` +
      `${resolved.version}. Filename and field must agree, or the history is not trustworthy.`,
    );
  }

  return { version: newestResolved.version, draft, resolved };
}

/**
 * Draft versions with no resolved half — edits that were never composed.
 *
 * `--no-recompose` produces exactly this: it snapshots the patched draft and
 * deliberately does not build the resolved storyboard, because building it *is*
 * the recompose. That is a legitimate state, not a corrupt one, but anything
 * that asks "where am I in this history?" has to know about it.
 */
export function unpairedDrafts(runId: string): number[] {
  return listRunVersions(runId)
    .filter(v => v.hasDraft && !v.hasResolved)
    .map(v => v.version);
}

/**
 * Newest version with a draft snapshot, paired or not.
 *
 * `newestPair` is deliberately strict about the pair and is right to be — the
 * edit path needs the resolved half to turn a timestamp into a scene. But a
 * *revert* only copies draft bytes forward, so requiring a resolved half asks
 * for something it never reads, and after `--no-recompose` that requirement
 * silently rewinds the answer by one version.
 *
 * The consequence was reported as "Cannot revert v1 to v0": with `draft.v2` on
 * disk and no `storyboard.v2.json`, `newestPair` answers v1, revert computes
 * `v1 - 1 = 0`, and the edit that was actually made is invisible to undo. The
 * second face of the same bug is `next = fromVersion + 1 = 2`, which would have
 * collided with the existing `draft.v2` and tripped the append-only guard.
 *
 * The draft is the durable artifact — this module's header says so — so history
 * position is a question about drafts.
 */
export function newestDraftVersion(runId: string): number {
  const drafts = listRunVersions(runId).filter(v => v.hasDraft);
  const newest = drafts.at(-1);
  if (!newest) {
    throw new EditRefusedError(
      `Run "${runId}" has no draft snapshots to revert.\n` +
      `  Runs available to edit: ${listRunIds().join(', ') || '(none)'}`,
    );
  }
  return newest.version;
}

/**
 * Writes `storyboard.draft.v{version}.json`, refusing to overwrite.
 *
 * Append-only is not a convention here, it is enforced. Overwriting a snapshot
 * would destroy the only copy of an earlier state, and "undo is free" is a claim
 * about files that still exist.
 */
export function writeDraftVersion(runId: string, version: number, contents: string): string {
  const file = draftVersionPath(runId, version);
  if (fs.existsSync(file)) {
    throw new EditRefusedError(
      `${path.relative(fromRoot(), file)} already exists. Versions are append-only; ` +
      'nothing overwrites a snapshot.',
    );
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, 'utf-8');
  return file;
}

/** Canonical on-disk form. One implementation, so v(N) and v(N+1) are comparable. */
export const serialiseDraft = (draft: StoryboardDraft): string =>
  `${JSON.stringify(draft, null, 2)}\n`;
