/**
 * The review screen's data — Phase 7, step 6.
 *
 * Two of the seven §13 criteria have no honest mechanical measurement, so they
 * are slots a person fills. This does not score them, compute them, or default
 * them; it shows what has been answered and records what a reviewer says.
 *
 * ## Why a screen at all, when the CLI already does it
 *
 * Because the CLI makes you hold the video and the verdict in different places.
 * `npm run eval-run -- --review <case>:<criterion>=pass` is a fine way to record
 * an answer you have already formed, and a poor way to *form* one — the render
 * is in a media player, the case id is in a report, and the two are joined by
 * retyping. Putting the video next to the two buttons is the entire value here,
 * and it is why the review screen is worth building rather than deferring.
 *
 * Nothing about the ledger changes: same append-only file at
 * `test/eval/review-log.json`, same subject hash, same `stale-human` detection.
 * This is a second front end onto `src/qa/review.ts`, not a second implementation.
 */
import fs from 'node:fs';
import { fromRoot } from '../util/paths.js';
import { StoryboardResolved } from '../schema/storyboard.js';
import { parseOrThrow } from '../util/zod.js';
import { EVAL_PROMPTS } from '../plan/evalset.js';
import { HUMAN_CRITERIA, type CriterionId } from '../qa/rubric.js';
import {
  appendReview,
  humanEvidenceFor,
  loadReviewLog,
  subjectHash,
  type ReviewEntry,
} from '../qa/review.js';

export interface ReviewSlot {
  criterion: CriterionId;
  verdict: 'pass' | 'fail' | null;
  reviewer: string | null;
  note: string | null;
  recordedAt: string | null;
  /** The answer was given about a different cut than the one on disk now. */
  stale: boolean;
}

export interface ReviewCase {
  caseId: string;
  prompt: string;
  styleProfile: string;
  targetDurationSec: number;
  /** Relative URL of the review render, or null when it has not been rendered. */
  video: string | null;
  /** False when eval-run has not produced a storyboard for this case yet. */
  hasStoryboard: boolean;
  slots: ReviewSlot[];
}

const storyboardPath = (caseId: string): string =>
  fromRoot('runs', 'eval-run', caseId, 'storyboard.v1.json');

function readStoryboard(caseId: string): StoryboardResolved | null {
  const file = storyboardPath(caseId);
  if (!fs.existsSync(file)) return null;
  return parseOrThrow(StoryboardResolved, JSON.parse(fs.readFileSync(file, 'utf-8')), file);
}

export function reviewCases(): ReviewCase[] {
  const log = loadReviewLog();

  return EVAL_PROMPTS.map((evalCase): ReviewCase => {
    const sb = readStoryboard(evalCase.id);
    const videoFile = fromRoot('renders', `review-${evalCase.id}.mp4`);
    const evidence = sb ? humanEvidenceFor(evalCase.id, sb, log) : {};

    return {
      caseId: evalCase.id,
      prompt: evalCase.request.prompt,
      styleProfile: evalCase.request.styleProfile,
      targetDurationSec: evalCase.request.targetDurationSec,
      video: fs.existsSync(videoFile) ? `/renders/review-${evalCase.id}.mp4` : null,
      hasStoryboard: sb !== null,
      slots: HUMAN_CRITERIA.map((criterion): ReviewSlot => {
        const found = evidence[criterion];
        return {
          criterion,
          verdict: found?.verdict ?? null,
          reviewer: found?.reviewer ?? null,
          note: found?.note ?? null,
          recordedAt: found?.recordedAt ?? null,
          stale: found?.stale ?? false,
        };
      }),
    };
  });
}

export interface RecordResult {
  ok: boolean;
  error?: string;
}

/**
 * Record one verdict.
 *
 * Refuses without a storyboard rather than inventing a hash. A verdict has to be
 * *about* a specific cut — that is the whole reason the ledger pins one — so an
 * answer recorded against nothing would be worse than no answer: it would look
 * like evidence forever.
 */
export function recordVerdict(input: {
  caseId: string;
  criterion: string;
  verdict: string;
  reviewer: string;
  note?: string | null;
}): RecordResult {
  if (!HUMAN_CRITERIA.includes(input.criterion as CriterionId)) {
    return { ok: false, error: `"${input.criterion}" is not a human criterion. Expected one of: ${HUMAN_CRITERIA.join(', ')}.` };
  }
  if (input.verdict !== 'pass' && input.verdict !== 'fail') {
    return { ok: false, error: 'A verdict is "pass" or "fail".' };
  }
  const reviewer = input.reviewer.trim();
  if (!reviewer) {
    return { ok: false, error: 'A verdict needs a reviewer — who to ask about it later.' };
  }

  const sb = readStoryboard(input.caseId);
  if (!sb) {
    return {
      ok: false,
      error:
        `No storyboard on disk for "${input.caseId}". Run \`npm run eval-run\` first: a review has ` +
        `to be about a specific cut, and the hash that pins it comes from that file.`,
    };
  }

  const entry: ReviewEntry = {
    caseId: input.caseId,
    criterion: input.criterion as 'style-consistent' | 'hook-lands',
    verdict: input.verdict,
    subjectHash: subjectHash(input.criterion as CriterionId, sb),
    reviewer,
    recordedAt: new Date().toISOString(),
    note: input.note?.trim() || null,
  };
  appendReview(entry);
  return { ok: true };
}
