/**
 * The composition manifest — `runs/<runId>/composed.json`.
 *
 * ## What it is for
 *
 * HyperFrames treats the project-root `index.html` as *the* composition root, so
 * there is exactly one of them for the whole repo while a run directory holds many
 * storyboard versions (`storyboard.v1.json` … `storyboard.v10.json`). Picture and
 * sound are therefore chosen by two different mechanisms:
 *
 *   picture   whatever `index.html` happens to hold — last writer wins, and the
 *             last writer may have been a *different run*.
 *   sound     `scripts/render.ts` picks the highest-numbered storyboard in the run.
 *
 * Nothing bound those two together, and the render's own duration guard cannot
 * catch the mismatch: an edit that only rewrites caption text leaves the total at
 * exactly the same 30.000s, so v1's picture muxed with v10's sound passes every
 * check and ships silently. That is a silent A/V desync, which is the worst class
 * of render bug — it looks like a successful build.
 *
 * This file is the missing binding. `compose` records which (runId, version) it
 * just wrote `index.html` for, plus the SHA-256 of the bytes it wrote;
 * `build-video` refuses to render when that record does not describe the
 * storyboard it is about to build audio for.
 *
 * ## Why a sidecar and not a relocation
 *
 * The obvious fix — write `runs/<runId>/index.html` and render that — is not
 * available: HyperFrames scans for composition roots and this project has already
 * lost time to it adopting stray HTML files. A sidecar changes no build output and
 * no HyperFrames behaviour; it only records a fact that was previously unrecorded.
 *
 * ## Why the hash and not just the version
 *
 * The version alone would miss the case where `index.html` is edited by hand, or
 * where another run composes over it at the same version number. The manifest is a
 * claim about bytes on disk, so it is verified against bytes on disk.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { fromRoot } from '../util/paths.js';
import { parseOrThrow } from '../util/zod.js';

/** Bumped only if the shape changes incompatibly; an unknown value is a hard error. */
const MANIFEST_VERSION = 1;

export const ComposedManifest = z.object({
  manifestVersion: z.literal(MANIFEST_VERSION),
  runId: z.string().min(1),
  version: z.number().int().positive(),
  composedAt: z.string().min(1),
  /** Project-relative, forward-slashed. Always `index.html` today; recorded, not assumed. */
  composition: z.string().min(1),
  /** SHA-256 of the composition's bytes as they were written. */
  sha256: z.string().length(64),
  /** Which `storyboard.v{N}.json` the composition was built from, project-relative. */
  storyboard: z.string().min(1),
  /**
   * SHA-256 of the append-only draft snapshot the resolved storyboard was composed
   * from — the provenance of the picture, one link further back than `storyboard`.
   *
   * `compose` refuses to build version N from a draft that disagrees with
   * `storyboard.draft.vN.json`, so this records what that check passed against.
   * Recording it separately is what lets the disagreement be *described* later
   * rather than only prevented at the moment of composing.
   *
   * Optional because manifests written before this existed do not carry it, and a
   * run composed then is not wrong — merely unprovenanced. Absent means "not
   * recorded", which is a third answer distinct from match and mismatch, and must
   * be reported as such rather than silently treated as either.
   */
  draftSha256: z.string().length(64).optional(),
  /** Copied from the resolved storyboard so a mismatch can be described without loading it. */
  totalDurationSec: z.number().positive(),
  sceneCount: z.number().int().positive(),
  styleProfile: z.string().min(1),
  /** `preview` applies the approximate grade; `final` omits it (`compose --final`). */
  grade: z.enum(['preview', 'final']),
  /** Post-retime lint at compose time. A composition with errors was written but should not ship. */
  lint: z.object({ errors: z.number().int().nonnegative(), warnings: z.number().int().nonnegative() }),
});
export type ComposedManifest = z.infer<typeof ComposedManifest>;

/* ─────────────── paths and hashing ─────────────── */

export const manifestPath = (runId: string): string => fromRoot('runs', runId, 'composed.json');

/**
 * SHA-256 of a file's bytes.
 *
 * Bytes, not a decoded string: this value is compared against `sha256sum` /
 * `certutil` output by hand during verification, and it must mean the same thing
 * on both sides of that comparison.
 */
export function hashFile(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

const relative = (file: string): string => path.relative(fromRoot('.'), file).split(path.sep).join('/');

/* ─────────────── write ─────────────── */

export interface WriteManifestInput {
  runId: string;
  version: number;
  /** Absolute path to the composition that was just written. */
  compositionPath: string;
  totalDurationSec: number;
  sceneCount: number;
  styleProfile: string;
  grade: 'preview' | 'final';
  lint: { errors: number; warnings: number };
  /**
   * SHA-256 of the serialised draft that actually produced this composition.
   *
   * The *draft composed*, deliberately not the snapshot file on disk. They are the
   * same bytes on every normal compose — the snapshot is written from this exact
   * serialisation — but they diverge under `compose --force`, which rebuilds a
   * version from a draft the append-only snapshot does not name. Hashing the
   * snapshot there would make the manifest assert a provenance the build does not
   * have, which is the precise failure this field exists to expose.
   */
  draftSha256?: string;
}

/**
 * Writes `runs/<runId>/composed.json`.
 *
 * Deliberately **not** append-only, unlike the storyboard snapshots. This file
 * describes the single mutable thing in the build — the project-root
 * `index.html` — so there is only ever one true answer and keeping older ones
 * would invite reading a stale one. The append-only history lives in the
 * `storyboard.draft.v{N}` / `storyboard.v{N}` pairs.
 *
 * Hashes the file from disk rather than the string in memory, so the manifest
 * cannot claim a hash the file does not have.
 */
export function writeComposedManifest(input: WriteManifestInput): ComposedManifest {
  const manifest: ComposedManifest = {
    manifestVersion: MANIFEST_VERSION,
    runId: input.runId,
    version: input.version,
    composedAt: new Date().toISOString(),
    composition: relative(input.compositionPath),
    sha256: hashFile(input.compositionPath),
    storyboard: `runs/${input.runId}/storyboard.v${input.version}.json`,
    ...(input.draftSha256 ? { draftSha256: input.draftSha256 } : {}),
    totalDurationSec: input.totalDurationSec,
    sceneCount: input.sceneCount,
    styleProfile: input.styleProfile,
    grade: input.grade,
    lint: input.lint,
  };

  const file = manifestPath(input.runId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
  return manifest;
}

/* ─────────────── read and verify ─────────────── */

export function readComposedManifest(runId: string): ComposedManifest | null {
  const file = manifestPath(runId);
  if (!fs.existsSync(file)) return null;
  return parseOrThrow(ComposedManifest, JSON.parse(fs.readFileSync(file, 'utf-8')), relative(file));
}

/**
 * Which run and version the composition on disk *actually* belongs to, found by
 * hash across every run's manifest.
 *
 * The manifests are per-run, so composing a different run leaves this run's
 * manifest untouched and the mismatch surfaces as a hash drift. Without this
 * lookup the refusal could only say "the bytes changed"; with it, it can say
 * "index.html now holds demo-ro v1", which is the actual diagnosis in the most
 * likely case — two runs sharing one composition root.
 */
export function identifyComposition(sha256: string, exceptRunId?: string): ComposedManifest | null {
  const runs = fromRoot('runs');
  if (!fs.existsSync(runs)) return null;

  for (const entry of fs.readdirSync(runs, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === exceptRunId) continue;
    try {
      const found = readComposedManifest(entry.name);
      if (found && found.sha256 === sha256) return found;
    } catch {
      // A corrupt manifest in an unrelated run must not break this run's render.
      continue;
    }
  }
  return null;
}

export type SyncProblem = 'no-manifest' | 'no-composition' | 'wrong-run' | 'wrong-version' | 'hash-drift';

export interface SyncCheck {
  ok: boolean;
  problem: SyncProblem | null;
  /** The full refusal, ready to throw. Null when `ok`. */
  message: string | null;
  manifest: ComposedManifest | null;
  /** SHA-256 of the composition on disk, when there is one. */
  actualSha256: string | null;
}

export interface VerifyInput {
  runId: string;
  /** The version whose audio is about to be built. */
  version: number;
  /** Project-relative path of the storyboard that version came from, for the message. */
  storyboardPath: string;
  compositionPath?: string;
}

/**
 * Does `index.html` hold the picture for `(runId, version)`?
 *
 * Returns rather than throws, so the caller decides whether `--force` downgrades
 * the refusal to a warning. Every failure message names both sides and ends with
 * the exact command that fixes it — a guard that tells you only that you are
 * wrong costs more time than it saves.
 */
export function verifyComposition(input: VerifyInput): SyncCheck {
  const composition = input.compositionPath ?? fromRoot('index.html');
  const { runId, version } = input;
  const fix = fixCommand(runId, version);
  const shortSha = (sha: string): string => `${sha.slice(0, 12)}…`;

  if (!fs.existsSync(composition)) {
    return {
      ok: false,
      problem: 'no-composition',
      manifest: null,
      actualSha256: null,
      message:
        `${relative(composition)} does not exist, so there is no picture to render.\n\n${fix}`,
    };
  }

  const actualSha256 = hashFile(composition);
  const manifest = readComposedManifest(runId);

  if (!manifest) {
    const owner = identifyComposition(actualSha256, runId);
    return {
      ok: false,
      problem: 'no-manifest',
      manifest: null,
      actualSha256,
      message:
        `runs/${runId}/composed.json is missing, so nothing records which storyboard built ` +
        `${relative(composition)}.\n\n` +
        `  audio would be built from   ${input.storyboardPath} (v${version})\n` +
        `  picture on disk is          ${relative(composition)} · sha256 ${shortSha(actualSha256)} · ` +
        (owner ? `${owner.runId} v${owner.version}, composed ${owner.composedAt}` : 'from an unknown version') +
        '\n\n' +
        'The composition is shared by every run in this repo, so an unlabelled index.html may hold\n' +
        'any version of any run. Rendering it would risk muxing this run\'s sound over another\n' +
        `run's picture.\n\n${fix}`,
    };
  }

  // Defensive: `compose` always writes the manifest under the run it names, so the
  // only ways here are a hand-edited or copied run directory. Cheap to check, and
  // the alternative is trusting a file to be about itself.
  if (manifest.runId !== runId) {
    return {
      ok: false,
      problem: 'wrong-run',
      manifest,
      actualSha256,
      message:
        `${relative(composition)} was composed for a different run.\n\n` +
        `  picture on disk is    ${manifest.runId} v${manifest.version} (composed ${manifest.composedAt})\n` +
        `  audio would be        ${runId} v${version} (${input.storyboardPath})\n\n` +
        'Both runs share the project-root index.html, so the last compose wins. Rendering now would\n' +
        `mux ${runId}'s sound over ${manifest.runId}'s picture.\n\n${fix}`,
    };
  }

  if (manifest.version !== version) {
    return {
      ok: false,
      problem: 'wrong-version',
      manifest,
      actualSha256,
      message:
        `${runId}: picture and sound are different versions.\n\n` +
        `  picture on disk is    v${manifest.version} (composed ${manifest.composedAt}, ` +
        `${manifest.totalDurationSec.toFixed(3)}s, ${manifest.sceneCount} scenes)\n` +
        `  audio would be        v${version} (${input.storyboardPath}, the newest version in the run)\n\n` +
        'The duration guard cannot catch this: an edit that only rewrites caption text leaves the\n' +
        `total identical, so v${manifest.version}'s picture with v${version}'s sound would pass every check and ship.\n\n${fix}`,
    };
  }

  if (manifest.sha256 !== actualSha256) {
    const owner = identifyComposition(actualSha256, runId);
    return {
      ok: false,
      problem: 'hash-drift',
      manifest,
      actualSha256,
      message:
        `${relative(composition)} has changed since ${runId} v${version} was composed.\n\n` +
        `  audio would be        ${runId} v${version} · sha256 ${shortSha(manifest.sha256)} ` +
        `recorded ${manifest.composedAt}\n` +
        `  picture on disk is    ${owner ? `${owner.runId} v${owner.version}` : 'an unrecognised composition'} · ` +
        `sha256 ${shortSha(actualSha256)}` +
        (owner ? ` composed ${owner.composedAt}` : '') +
        '\n\n' +
        (owner
          ? `Every run in this repo shares the project-root index.html, so ${owner.runId}'s compose\n` +
            `overwrote ${runId}'s picture. Rendering now would mux ${runId} v${version}'s sound over\n` +
            `${owner.runId} v${owner.version}'s picture.\n\n`
          : 'Something wrote the composition after compose did — a hand edit, or a compose whose\n' +
            'manifest is gone. The version number still agrees but the bytes do not, so what would\n' +
            `be rendered is not what v${version} describes.\n\n`) +
        fix,
    };
  }

  return { ok: true, problem: null, message: null, manifest, actualSha256 };
}

/**
 * The command that puts `index.html` back in sync, and the one that overrides the
 * refusal.
 *
 * The draft snapshot is the input `compose` needs, so the command is only printable
 * when that snapshot exists. A run composed before Phase 5 has no
 * `storyboard.draft.v{N}.json`, and pointing at a file that is not there would be
 * worse than admitting it.
 */
function fixCommand(runId: string, version: number): string {
  const draft = `runs/${runId}/storyboard.draft.v${version}.json`;
  const recompose = fs.existsSync(fromRoot(draft))
    ? `  npm run compose -- --draft ${draft} --run ${runId} --version ${version}`
    : `  npm run compose -- --draft <the draft ${runId} v${version} was composed from> --run ${runId} --version ${version}`;

  return [
    'Recompose the version you are rendering, then build again:',
    recompose,
    `  npm run build-video -- --run ${runId}`,
    '',
    'Or render the mismatch deliberately:',
    `  npm run build-video -- --run ${runId} --force`,
  ].join('\n');
}
