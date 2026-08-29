/**
 * The human half of the §13 rubric: an append-only ledger of reviewer verdicts.
 *
 * Two of the seven criteria — "style consistent" and "hook lands" — have no
 * honest mechanical measurement. They are not dropped and they are not guessed:
 * they are slots a reviewer fills, and this file is where the answers live so
 * that filling one in once means it is still there next week.
 *
 * Three properties, each of which exists for a reason:
 *
 * **Append-only.** An entry is never edited or deleted; a changed opinion is a
 * new entry that supersedes the old one by being later. Same discipline as the
 * storyboard version history in src/edit/history.ts, and for the same payoff:
 * nothing intermediate is lost. This is what §13's *review diff log* needs —
 * "after twenty or thirty videos, systematic bias shows up: reviewer always
 * trims the opener, always kills the zoom". That log is not built yet, but it
 * cannot be built later out of a file that overwrites itself.
 *
 * **Pinned to a subject hash.** A verdict is about a specific cut. If the
 * planner changes and the hook is now a different scene with different copy, an
 * old "the hook lands" is not evidence about the new one — but it is also not
 * worthless, so the report shows it as `stale-human` with the previous answer
 * attached, rather than either trusting it or silently dropping it.
 *
 * **Scoped per criterion.** The hash for `hook-lands` covers the hook scene and
 * the total duration; the hash for `style-consistent` covers the whole
 * editorial surface. So editing a caption in scene 12 correctly invalidates the
 * style verdict and correctly leaves the hook verdict standing.
 *
 * **Tracked, and that is now decided.** The ledger used to sit under `runs/`,
 * which `.gitignore` excludes — fine for "persists across runs on this machine",
 * which was all the rubric needed while the count was 0 of 20. It stops being
 * fine at the first verdict: an answer recorded on one machine would be invisible
 * on the other, and §13's review diff log — "after twenty or thirty videos,
 * systematic bias shows up" — cannot be built out of a register that does not
 * accumulate across the people using it.
 *
 * So it lives beside `report.baseline.json` in `test/eval/`, for the same reason
 * that file does: both are *judgements about what good looks like*, both are
 * expensive to reproduce because they cost human attention, and both are
 * worthless if they only exist where they were made. Runs are regenerable;
 * opinions are not.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { StoryboardResolved } from '../schema/storyboard.js';
import { fromRoot } from '../util/paths.js';
import { parseOrThrow } from '../util/zod.js';
import { HUMAN_CRITERIA, type CriterionId, type HumanEvidence } from './rubric.js';

export const REVIEW_LOG_PATH = ['test', 'eval', 'review-log.json'] as const;

export const ReviewEntry = z.object({
  caseId: z.string().min(1),
  criterion: z.enum(['style-consistent', 'hook-lands']),
  verdict: z.enum(['pass', 'fail']),
  /** SHA-256 of the exact cut this answer was given about. */
  subjectHash: z.string().length(64),
  /** Free text. Who to ask about this verdict, not an identity claim. */
  reviewer: z.string().min(1),
  recordedAt: z.string().min(1),
  note: z.string().nullable().default(null),
});
export type ReviewEntry = z.infer<typeof ReviewEntry>;

export const ReviewLog = z.object({
  schemaVersion: z.literal(1),
  entries: z.array(ReviewEntry).default([]),
});
export type ReviewLog = z.infer<typeof ReviewLog>;

const logFile = (): string => fromRoot(...REVIEW_LOG_PATH);

export function loadReviewLog(): ReviewLog {
  const file = logFile();
  if (!fs.existsSync(file)) return { schemaVersion: 1, entries: [] };
  return parseOrThrow(ReviewLog, JSON.parse(fs.readFileSync(file, 'utf-8')), REVIEW_LOG_PATH.join('/'));
}

/** Appends one verdict. Never rewrites an existing entry. */
export function appendReview(entry: ReviewEntry): ReviewLog {
  const log = loadReviewLog();
  const next: ReviewLog = { ...log, entries: [...log.entries, parseOrThrow(ReviewEntry, entry, 'review entry')] };
  const file = logFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf-8');
  return next;
}

/* ─────────────── subject hashing ─────────────── */

/**
 * JSON with keys in sorted order at every level.
 *
 * `JSON.stringify` preserves insertion order, and a scene's `slots` is built by
 * whichever template wrote it, so two runs that agree on content could disagree
 * on key order and produce different hashes. A hash that changes when nothing
 * editorial changed would mark every verdict stale forever.
 */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/**
 * What a reviewer was actually looking at, for one criterion.
 *
 * Deliberately excludes asset paths, cache keys, run ids and version numbers:
 * regenerating the same storyboard into a different run directory must not
 * invalidate a human verdict about the edit.
 */
export function reviewSubject(criterion: CriterionId, sb: StoryboardResolved): unknown {
  const scene = (s: StoryboardResolved['scenes'][number]): unknown => ({
    id: s.id,
    template: s.template,
    intent: s.intent,
    emphasis: s.emphasis,
    slots: s.slots,
    vo: s.vo,
    startSec: round3(s.startSec),
    durationSec: round3(s.durationSec),
    transitionIn: s.transitionIn.type,
  });

  if (criterion === 'hook-lands') {
    return {
      criterion,
      styleProfile: sb.meta.styleProfile,
      totalDurationSec: round3(sb.totalDurationSec),
      // The opening beat, not just the tagged scene: whether a hook lands
      // depends on what follows it as much as on the hook itself.
      scenes: sb.scenes.slice(0, 2).map(scene),
      hook: sb.scenes.filter(s => s.intent === 'hook').map(scene),
    };
  }

  return {
    criterion,
    styleProfile: sb.meta.styleProfile,
    totalDurationSec: round3(sb.totalDurationSec),
    musicBedId: sb.music?.bedId ?? null,
    scenes: sb.scenes.map(scene),
  };
}

export function subjectHash(criterion: CriterionId, sb: StoryboardResolved): string {
  return createHash('sha256').update(canonical(reviewSubject(criterion, sb)), 'utf-8').digest('hex');
}

/* ─────────────── lookup ─────────────── */

/**
 * The standing answer for each human criterion on one case.
 *
 * Last entry wins, because the ledger is append-only and a later answer is a
 * revision. `stale` is set when the answer was given about a different cut.
 */
export function humanEvidenceFor(
  caseId: string,
  sb: StoryboardResolved,
  log: ReviewLog,
): Partial<Record<CriterionId, HumanEvidence>> {
  const out: Partial<Record<CriterionId, HumanEvidence>> = {};

  for (const criterion of HUMAN_CRITERIA) {
    const matches = log.entries.filter(e => e.caseId === caseId && e.criterion === criterion);
    const latest = matches[matches.length - 1];
    if (!latest) continue;

    out[criterion] = {
      verdict: latest.verdict,
      reviewer: latest.reviewer,
      recordedAt: latest.recordedAt,
      note: latest.note,
      stale: latest.subjectHash !== subjectHash(criterion, sb),
    };
  }
  return out;
}

/** Every case/criterion pair with nothing recorded, in rubric order. */
export function pendingSlots(caseIds: string[], log: ReviewLog): Array<{ caseId: string; criterion: CriterionId }> {
  const out: Array<{ caseId: string; criterion: CriterionId }> = [];
  for (const caseId of caseIds) {
    for (const criterion of HUMAN_CRITERIA) {
      if (!log.entries.some(e => e.caseId === caseId && e.criterion === criterion)) {
        out.push({ caseId, criterion });
      }
    }
  }
  return out;
}
