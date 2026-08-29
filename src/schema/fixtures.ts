/**
 * Fixture library — the manifest that turns a directory of real media into
 * something an adapter can serve deterministically.
 *
 * ## Why this exists at all
 *
 * Plan §11 ends with an instruction nobody has executed: *"put ten real clips in
 * `assets/fixtures/`. Composing against real motion and real grain exposes
 * layout, contrast and grading problems that a gradient never will."*
 * `assets/fixtures/README.md` even lists what the ten must cover. The directory
 * has been empty since it was created, and no code reads it.
 *
 * The mock adapters are honest about what they are — an ffmpeg colour card with
 * `FOOTAGE` and a ten-character prompt fragment burned in at ~90px. Composed
 * under a caption, that burn-in is louder than the caption, and every legibility
 * gate in the project has only ever been measured against it. This library is
 * how real media gets in front of those gates.
 *
 * ## Why a manifest rather than "read the directory"
 *
 * Three things a directory listing cannot tell you, all of which the pipeline
 * needs before it picks a file:
 *
 *   selection   `FootageRequest.options.motion` is `static | slow | dynamic`. An
 *               adapter that ignores it is lying about honouring the request, and
 *               a `static` scene handed a whip-pan is a layout bug nobody can
 *               trace back. Tags make the pick answerable.
 *   determinism `version` is part of the cache key. Re-baking the library with a
 *               different checkpoint must invalidate every asset it produced —
 *               the same rule `Adapter.version` already enforces for providers
 *               (`src/adapters/cache.ts`), applied to a directory of files.
 *   provenance  These files come from stock sites and from locally-hosted models
 *               with a spread of licences, several of them non-commercial. This
 *               is an internal tool that will be handed to a company; "where did
 *               this frame come from" must be answerable from the repo, not from
 *               somebody's memory of which checkpoint was loaded that afternoon.
 *
 * ## The two lookup modes, and why both are needed
 *
 * Footage is fungible: any clip tagged `dynamic` will do for a `dynamic` request,
 * so the adapter picks one deterministically from the filtered pool and different
 * scenes get different clips.
 *
 * Speech is not. A voice fixture is only correct if it says the words the scene
 * asks for — serving an arbitrary WAV would make every VO-driven duration, every
 * caption split and every ducking envelope measure a sentence nobody wrote. So
 * speech entries carry a `contentKey` and are matched exactly, and a miss is an
 * error rather than a substitution.
 *
 * `contentKey` deliberately hashes only the *semantic* part of a request — the
 * words and the language — not the whole request object. Adapter id, version and
 * `voiceId` all belong in the cache key and none of them change which sentence
 * was spoken, so folding them in here would force a re-bake every time an
 * unrelated field moved.
 */
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { AssetKind, AspectRatio, Language } from './storyboard.js';
import type { GenerationRequest } from './storyboard.js';

/* ─────────────── content key ─────────────── */

/**
 * Stable digest of what a request actually asks to *see* or *hear*.
 *
 * Kept in the schema module rather than in the adapter because the bake scripts
 * under `tools/local-gen/` have to produce the same value from Python. They read
 * it from `scripts/fixture-plan.ts`, which reads it from here, so there is one
 * implementation and no chance of the two drifting into a silent cache miss.
 */
export function contentKey(request: GenerationRequest): string {
  const salient =
    request.kind === 'footage'
      ? `footage:${request.options.aspect}:${request.prompt.trim()}`
      : request.kind === 'avatar'
        ? `avatar:${request.options.language}:${request.script.trim()}`
        : `voice:${request.options.language}:${request.text.trim()}`;

  return createHash('sha256').update(salient, 'utf-8').digest('hex').slice(0, 32);
}

/** True when this kind must match a fixture exactly rather than pick from a pool. */
export function requiresExactMatch(kind: z.infer<typeof AssetKind>): boolean {
  return kind === 'voice' || kind === 'avatar';
}

/* ─────────────── entries ─────────────── */

export const FixtureTags = z.object({
  /** Mirrors `FootageRequest.options.motion`. Absent means "matches any request". */
  motion: z.enum(['static', 'slow', 'dynamic']).optional(),
  aspect: AspectRatio.optional(),
  language: Language.optional(),
  /**
   * From `assets/fixtures/README.md`: the set must span very bright and very
   * dark, because a caption scrim tuned on mid-grey fails at both ends.
   */
  brightness: z.enum(['dark', 'mid', 'bright']).optional(),
  /** README again: at least one human face in medium framing. */
  hasFace: z.boolean().default(false),
  /** And at least one clip that already has text burned into it. */
  hasBurntText: z.boolean().default(false),
});
export type FixtureTags = z.infer<typeof FixtureTags>;

export const FixtureEntry = z.object({
  /** Basename inside the library directory. Never a path — no escaping upward. */
  file: z.string().min(1).regex(/^[A-Za-z0-9._-]+$/, 'file must be a bare filename'),
  kind: AssetKind,
  /**
   * Declared for planning and for a fast library audit. **Not authoritative** —
   * plan §11 rule 4 stands, ffprobe measures the file that lands in the cache and
   * that measurement wins. A mismatch here is a lint finding, never a timing.
   */
  durationSec: z.number().positive(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  /**
   * Load-bearing and quiet about it. `src/audio/graph.ts` selects the VO source
   * with `kind === 'avatar' && a.hasAudio`, so an avatar entry that claims audio
   * it does not have drops the voice-over from the final mix with no error
   * anywhere. `verifyFixtureLibrary` refuses that combination.
   */
  hasAudio: z.boolean().default(false),

  tags: FixtureTags.prefault({}),

  /** Set on speech entries. See the module header on the two lookup modes. */
  contentKey: z.string().optional(),

  /* provenance — see the module header */

  /** `pexels:12345`, `flux.1-schnell+zoompan`, `ltx-video-2b`, `piper:ro_RO-mihai`. */
  producedBy: z.string().min(1),
  /** SPDX id where one applies, otherwise the licence name. `CC0-1.0`, `Apache-2.0`. */
  licence: z.string().min(1),
  /** Non-commercial weights are legal for testing that never ships, but must be visible. */
  nonCommercial: z.boolean().default(false),
  /** The prompt or the spoken text, so a frame can be traced back to its input. */
  source: z.string().optional(),
});
export type FixtureEntry = z.infer<typeof FixtureEntry>;

/* ─────────────── library ─────────────── */

export const FixtureLibrary = z
  .object({
    schemaVersion: z.literal(1),
    /** Matches the directory name under `assets/fixtures/`. */
    providerId: z.string().min(1),
    /**
     * Part of every cache key this provider produces. **Bump on every re-bake.**
     * Same contract as `Adapter.version`: a checkpoint that changed silently is
     * otherwise indistinguishable from one that did not, and the cache would keep
     * serving media the current library no longer contains.
     */
    version: z.string().min(1),
    /** Free text. What was baked, with what, and when. */
    note: z.string().default(''),
    entries: z.array(FixtureEntry).min(1),
  })
  .superRefine((lib, ctx) => {
    const seen = new Set<string>();
    for (const entry of lib.entries) {
      if (seen.has(entry.file)) {
        ctx.addIssue({ code: 'custom', path: ['entries'], message: `duplicate file ${entry.file}` });
      }
      seen.add(entry.file);

      if (requiresExactMatch(entry.kind) && !entry.contentKey) {
        ctx.addIssue({
          code: 'custom',
          path: ['entries'],
          message:
            `${entry.file}: ${entry.kind} entries need a contentKey. Speech is matched exactly, ` +
            `never picked from a pool — see src/schema/fixtures.ts.`,
        });
      }

      // The silent-VO trap, refused at load rather than discovered in a mix.
      if (entry.kind === 'avatar' && !entry.hasAudio) {
        ctx.addIssue({
          code: 'custom',
          path: ['entries'],
          message:
            `${entry.file}: avatar entries must have hasAudio true. src/audio/graph.ts selects the ` +
            `VO with (kind === 'avatar' && hasAudio), so a silent avatar drops the voice-over from ` +
            `the mix without raising anything.`,
        });
      }
      if (entry.kind === 'voice' && !entry.hasAudio) {
        ctx.addIssue({
          code: 'custom',
          path: ['entries'],
          message: `${entry.file}: a voice entry with no audio is not a voice entry.`,
        });
      }

      const duplicateKey =
        entry.contentKey &&
        lib.entries.filter(e => e.kind === entry.kind && e.contentKey === entry.contentKey).length > 1;
      if (duplicateKey) {
        ctx.addIssue({
          code: 'custom',
          path: ['entries'],
          message:
            `${entry.kind} contentKey ${entry.contentKey} appears more than once; ` +
            `the exact-match lookup would be order-dependent.`,
        });
      }
    }
  });
export type FixtureLibrary = z.infer<typeof FixtureLibrary>;

/* ─────────────── helpers ─────────────── */

/** Entries of one kind, in manifest order. Order is part of the deterministic pick. */
export function entriesOfKind(
  library: FixtureLibrary,
  kind: z.infer<typeof AssetKind>,
): FixtureEntry[] {
  return library.entries.filter(entry => entry.kind === kind);
}

/**
 * A one-line provenance summary, for the run report and for the day somebody asks
 * where the footage in a demo came from.
 */
export function describeLibrary(library: FixtureLibrary): string {
  const byKind = (['footage', 'avatar', 'voice'] as const)
    .map(kind => `${entriesOfKind(library, kind).length} ${kind}`)
    .join(' · ');
  const nc = library.entries.filter(e => e.nonCommercial).length;
  return `${library.providerId}@${library.version} · ${byKind}${nc > 0 ? ` · ${nc} non-commercial` : ''}`;
}
