/**
 * The curated SFX manifest — implementation plan §12, "SFX only at section
 * boundaries".
 *
 * ## Why a curated manifest rather than a directory
 *
 * The raw library dropped into `assets/sfx/` is 1,366 files across 62
 * categories, and §12 asks for sounds at *section boundaries* — a 30s trailer
 * has two or three. So the ratio of what exists to what is used is about a
 * hundred to one, and the interesting work is choosing, not sourcing.
 *
 * That choice has to be recorded rather than re-made, for the same three reasons
 * `src/schema/fixtures.ts` records its own:
 *
 *   provenance  `source` names the file inside the raw drop each entry was cut
 *               from. The raw drop is gitignored — 1.2 GB — so without this the
 *               curation is unrepeatable and unauditable.
 *   licence     recorded per entry. `HANDOFF.md` §8 already carries synthesised
 *               music and arithmetic LUTs as debts precisely because "what is
 *               this built on" gets asked late. SFX is the same category.
 *   taste       `role` and `gainTrimDb` are editorial decisions. A boom and a
 *               swoosh are not interchangeable at a hard cut, and per-file trim
 *               is how a set stays level without touching the profile gain.
 *
 * ## Sets, not one pile
 *
 * §6's whole design is that profiles disagree. `rapid-trailer` wants something
 * short and percussive on a 1s cut; `hype-trailer` can carry a 1.5s riser into
 * a drop; `corporate-clean` and `product-explainer` want **nothing** — a
 * cinematic boom over a licensing explainer reads as amateur.
 *
 * That last case is expressed as `audio.sfxSet: null` in the profile rather
 * than as a branch on profile name, so adding a fifth profile needs no code.
 */
import { z } from 'zod';

/**
 * What a sound is *for*, which is not the same as what it is called.
 *
 * The raw library's own categories are unusable as roles — "Blast" is sci-fi
 * gun fire and "Hit" is punches, neither of which belongs in a promo tool.
 * These four describe the editorial job instead.
 */
export const SfxRole = z.enum([
  /** Low, short, lands on the cut. The default for a hard boundary. */
  'impact',
  /** Air moving. Short, sits under a fast transition. */
  'whoosh',
  /** Builds *into* the boundary, so it is placed early — see `leadInSec`. */
  'riser',
  /** Small and high. For a boundary that should be felt, not announced. */
  'accent',
]);
export type SfxRole = z.infer<typeof SfxRole>;

export const SfxEntry = z.object({
  /** Basename inside `assets/sfx/curated/`. Never a path. */
  file: z.string().min(1).regex(/^[A-Za-z0-9._-]+$/, 'file must be a bare filename'),
  role: SfxRole,
  /**
   * Measured after normalisation, not copied from the source. Advisory: the
   * audio graph never trims an SFX, so this exists for the manifest audit and
   * for deciding whether a sound fits a boundary at all.
   */
  durationSec: z.number().positive(),
  /**
   * Per-file level correction, applied on top of the profile's `sfxGainDb`.
   *
   * Curated sounds come from different sources at different mastering levels;
   * without this, levelling a set means editing the profile, which would then
   * be wrong for every other sound in it.
   */
  gainTrimDb: z.number().default(0),
  /**
   * How far *before* the boundary this sound starts.
   *
   * Zero for an impact — it lands on the cut. Non-zero for a riser, whose whole
   * point is arriving at the cut rather than starting there. The graph subtracts
   * it from the placement time and clamps at zero.
   */
  leadInSec: z.number().min(0).default(0),

  /* provenance — see the module header */

  /** Path inside the raw drop this was cut from, so a choice can be re-traced. */
  source: z.string().min(1),
  /** SPDX id where one applies, otherwise the licence name. */
  licence: z.string().min(1),
  /** Legal for testing that never ships, but it must be visible, not assumed. */
  nonCommercial: z.boolean().default(false),
  /** Set when the origin could not be pinned down. Recorded, never guessed. */
  provenanceUncertain: z.boolean().default(false),
});
export type SfxEntry = z.infer<typeof SfxEntry>;

export const SfxSet = z.object({
  note: z.string().default(''),
  entries: z.array(SfxEntry).min(1),
});
export type SfxSet = z.infer<typeof SfxSet>;

export const SfxLibrary = z
  .object({
    schemaVersion: z.literal(1),
    /**
     * Bumped when a set's contents change. Not part of any cache key — SFX are
     * mixed at render time and never generated — but it is what tells a reader
     * whether the manifest they are looking at produced the render they heard.
     */
    version: z.string().min(1),
    note: z.string().default(''),
    sets: z.record(z.string(), SfxSet),
  })
  .superRefine((library, ctx) => {
    for (const [setId, set] of Object.entries(library.sets)) {
      const seen = new Set<string>();
      for (const entry of set.entries) {
        if (seen.has(entry.file)) {
          ctx.addIssue({
            code: 'custom',
            path: ['sets', setId],
            message: `duplicate file ${entry.file}`,
          });
        }
        seen.add(entry.file);

        if (entry.role === 'riser' && entry.leadInSec === 0) {
          ctx.addIssue({
            code: 'custom',
            path: ['sets', setId],
            message:
              `${entry.file}: a riser with leadInSec 0 starts at the cut instead of arriving ` +
              `at it, which is the one thing a riser must not do.`,
          });
        }
        if (entry.leadInSec > entry.durationSec) {
          ctx.addIssue({
            code: 'custom',
            path: ['sets', setId],
            message: `${entry.file}: leadInSec ${entry.leadInSec}s exceeds its own duration.`,
          });
        }
      }
    }
  });
export type SfxLibrary = z.infer<typeof SfxLibrary>;

/** One line for the run report, including licence exposure. */
export function describeSfxSet(library: SfxLibrary, setId: string): string {
  const set = library.sets[setId];
  if (!set) return `${setId} (not in the manifest)`;

  const roles = [...new Set(set.entries.map(e => e.role))].sort().join('/');
  const nc = set.entries.filter(e => e.nonCommercial).length;
  const unsure = set.entries.filter(e => e.provenanceUncertain).length;
  return (
    `${setId}@${library.version} · ${set.entries.length} sound(s) · ${roles}` +
    (nc > 0 ? ` · ${nc} non-commercial` : '') +
    (unsure > 0 ? ` · ${unsure} unverified provenance` : '')
  );
}
