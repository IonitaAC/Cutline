/**
 * VO to burn-in captions — implementation plan §8 step 7.
 *
 * Split on punctuation, allocate time by word count, enforce a minimum
 * on-screen duration. The legibility floor comes from the style profile
 * (`type.minOnScreenSec`), because how fast a viewer can read is a property of
 * the edit's audience, not of the template.
 */
import type { Caption } from '../schema/storyboard.js';
import type { StyleProfile } from '../schema/style.js';
import { round3 } from './pacing.js';

const wordCount = (text: string): number => text.trim().split(/\s+/).filter(Boolean).length;

/**
 * Sentence-ish segmentation. Splits on terminal punctuation, then on commas
 * only when a segment is long enough that it would otherwise sit on screen past
 * the profile's comfortable maximum line count.
 */
export function segmentVo(vo: string, maxWordsPerCaption: number): string[] {
  const sentences = vo
    .split(/(?<=[.!?…])\s+/)
    .map(s => s.trim())
    .filter(Boolean);

  const out: string[] = [];
  for (const sentence of sentences) {
    if (wordCount(sentence) <= maxWordsPerCaption) {
      out.push(sentence);
      continue;
    }
    // Too long for one card: break at commas, then hard-wrap what is left.
    const clauses = sentence.split(/,\s*/).map(c => c.trim()).filter(Boolean);
    let buffer: string[] = [];
    for (const clause of clauses) {
      const candidate = [...buffer, clause];
      if (wordCount(candidate.join(', ')) > maxWordsPerCaption && buffer.length > 0) {
        out.push(buffer.join(', '));
        buffer = [clause];
      } else {
        buffer = candidate;
      }
    }
    if (buffer.length > 0) out.push(buffer.join(', '));
  }

  // A clause longer than the budget on its own still has to go somewhere.
  return out.flatMap(segment => {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    if (words.length <= maxWordsPerCaption) return [segment];
    const chunks: string[] = [];
    for (let i = 0; i < words.length; i += maxWordsPerCaption) {
      chunks.push(words.slice(i, i + maxWordsPerCaption).join(' '));
    }
    return chunks;
  });
}

export interface CaptionResult {
  captions: Caption[];
  warnings: string[];
}

/**
 * Times captions across a scene. `startSec` is relative to the scene, matching
 * what the templates expect from `ctx.at()`.
 */
export function buildCaptions(
  sceneId: string,
  vo: string | null,
  sceneDurationSec: number,
  style: StyleProfile,
  maxWordsPerCaption = 9,
): CaptionResult {
  const warnings: string[] = [];
  if (!vo || vo.trim().length === 0) return { captions: [], warnings };

  const segments = segmentVo(vo, maxWordsPerCaption);
  if (segments.length === 0) return { captions: [], warnings };

  const totalWords = segments.reduce((sum, s) => sum + wordCount(s), 0);
  if (totalWords === 0) return { captions: [], warnings };

  const { floor, perWord } = style.type.minOnScreenSec;

  // Proportional to word count: a six-word line earns twice the time of a
  // three-word line, which is closer to how it is actually spoken than an even
  // split would be.
  let cursor = 0;
  const captions: Caption[] = segments.map(text => {
    const words = wordCount(text);
    const share = (words / totalWords) * sceneDurationSec;
    const caption: Caption = {
      text,
      startSec: round3(cursor),
      durationSec: round3(share),
    };
    cursor += share;
    return caption;
  });

  // Legibility check. The scene's duration is fixed by now — it was set by the
  // VO that produced these captions — so a shortfall is reported rather than
  // silently stretched past the cut.
  for (const caption of captions) {
    const required = floor + perWord * wordCount(caption.text);
    if (caption.durationSec < required) {
      warnings.push(
        `${sceneId}: caption "${truncate(caption.text)}" gets ${caption.durationSec.toFixed(2)}s, ` +
        `needs ${required.toFixed(2)}s to be readable (text.min-on-screen)`,
      );
    }
  }

  return { captions, warnings };
}

const truncate = (text: string, max = 34): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;
