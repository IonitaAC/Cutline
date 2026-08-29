/**
 * Colour grade — implementation plan §6 and the Phase 0 decision.
 *
 * `grade.location` is `ffmpeg` or `shader`, never both. Phase 0 settled on
 * ffmpeg `lut3d` as a post-pass, for reasons recorded in
 * `spike/phase0/README.md`: the render already ends in an FFmpeg encode, a
 * WebGL grade would push compositions onto the slower layered-composite path,
 * and keeping the browser a pure layout engine is what makes golden frames
 * viable.
 *
 * `grade.previewApprox` is a CSS filter applied only in preview builds. It is
 * deliberately NOT applied here — doing both would grade the image twice.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { StyleProfile } from '../schema/style.js';
import { fromRoot } from '../util/paths.js';

export interface GradeFilter {
  /** Filter graph producing `[v]` from `[0:v]`. */
  filter: string;
  /** Directory ffmpeg must run from, so the LUT is reachable without a colon. */
  cwd: string;
  lutFile: string;
}

export interface GradeResult {
  grade: GradeFilter | null;
  warnings: string[];
}

/**
 * Builds the grade filter, or explains why there is none.
 *
 * The LUT is referenced by bare filename with ffmpeg's working directory set to
 * the LUT folder. An absolute Windows path inside a filter string has to
 * survive both the filtergraph parser and the filter's own option parser, which
 * each treat `:` as a separator — it does not survive.
 */
export function buildGrade(style: StyleProfile): GradeResult {
  const warnings: string[] = [];

  if (style.grade.location !== 'ffmpeg') {
    return {
      grade: null,
      warnings: [`style "${style.id}" sets grade.location="${style.grade.location}"; the ffmpeg pass is skipped`],
    };
  }

  if (!style.grade.lut) {
    return { grade: null, warnings: [`style "${style.id}" declares no LUT; rendering ungraded`] };
  }

  const lutPath = fromRoot(style.grade.lut);
  if (!existsSync(lutPath)) {
    return {
      grade: null,
      warnings: [
        `LUT not found: ${style.grade.lut} — rendering ungraded. Generate the development LUTs with: node scripts/make-lut.mjs`,
      ],
    };
  }

  const strength = Math.min(1, Math.max(0, style.grade.strength));
  if (strength === 0) {
    return { grade: null, warnings: [`style "${style.id}" has grade.strength 0; rendering ungraded`] };
  }

  const lutFile = path.basename(lutPath);
  const cwd = path.dirname(lutPath);

  // At full strength the blend is a no-op, so skip it. Below full strength the
  // graded image is mixed back over the original, which is what `strength`
  // means in the profile.
  const filter =
    strength >= 1
      ? `[0:v]lut3d=file=${lutFile}[v]`
      : `[0:v]split=2[base][pre];[pre]lut3d=file=${lutFile}[graded];` +
        `[base][graded]blend=all_mode=normal:all_opacity=${strength.toFixed(3)}[v]`;

  return { grade: { filter, cwd, lutFile }, warnings };
}
