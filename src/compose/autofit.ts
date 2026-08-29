/**
 * Deterministic text fitting.
 *
 * Plan §16 names this as the mitigation for a specific risk: Romanian runs 15 to
 * 20% longer than English and diacritics change line metrics. Every template
 * routes its text through here.
 *
 * This is an *estimator*, not a measurement — it runs at compose time in Node,
 * with no DOM and no font metrics. That is a deliberate trade: measuring in a
 * browser would make the composer non-deterministic and non-pure, which breaks
 * golden-frame testing (plan §13). The estimate is tuned to be slightly
 * pessimistic, and `hyperframes inspect` is the gate that catches what it
 * misses (plan §13).
 */
import type { TextSlotSpec, FitResult } from '../schema/template.js';
import type { StyleProfile } from '../schema/style.js';

/**
 * Mean glyph advance for mixed-case Latin text in Inter, as a fraction of font
 * size. Measured across Inter 400-800: lowercase clusters near 0.50em, uppercase
 * and digits near 0.60em. 0.52 is the working average; the diacritics Romanian
 * adds (ă â î ș ț) carry the same advance as their base glyphs.
 */
const AVG_ADVANCE_EM = 0.52;

/** Uppercase runs are wider. Applied when a string is majority uppercase. */
const UPPERCASE_ADVANCE_EM = 0.62;

const advanceEm = (text: string): number => {
  const letters = text.replace(/[^\p{L}]/gu, '');
  if (letters.length === 0) return AVG_ADVANCE_EM;
  const upper = letters.replace(/[^\p{Lu}]/gu, '').length;
  return upper / letters.length > 0.6 ? UPPERCASE_ADVANCE_EM : AVG_ADVANCE_EM;
};

const estimateWidthPx = (text: string, fontPx: number, em: number): number =>
  text.length * em * fontPx;

/** Greedy word wrap, the same algorithm the browser uses for `normal` wrapping. */
export function estimateLines(
  text: string,
  fontPx: number,
  boxWidthPx: number,
  uppercase = false,
): number {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 0;

  const em = advanceEm(uppercase ? text.toUpperCase() : text);
  const spaceWidth = estimateWidthPx(' ', fontPx, em);

  let lines = 1;
  let lineWidth = 0;

  for (const word of words) {
    const wordWidth = estimateWidthPx(word, fontPx, em);
    if (lineWidth === 0) {
      lineWidth = wordWidth;
      continue;
    }
    if (lineWidth + spaceWidth + wordWidth <= boxWidthPx) {
      lineWidth += spaceWidth + wordWidth;
    } else {
      lines += 1;
      lineWidth = wordWidth;
    }
  }
  return lines;
}

/**
 * Shrinks from the profile's base size in 1px steps until the text fits
 * `maxLines`, bottoming out at the larger of the slot's `minFontPx` and the
 * profile's `minScale`. Integer steps keep output byte-identical across runs.
 */
export function autoFit(
  text: string,
  spec: TextSlotSpec,
  style: StyleProfile,
  frameWidth: number,
): FitResult {
  const basePx = style.type.scale[spec.scaleKey];
  const boxWidthPx = frameWidth * spec.widthPct;
  const maxLines = Math.min(spec.maxLines, style.type.autoFit.maxLines);
  const floorPx = Math.max(spec.minFontPx, basePx * style.type.autoFit.minScale);

  /*
   * A slot the CSS forbids from wrapping is measured on width, not on lines.
   *
   * `estimateLines` counts *word-wrap* lines, so a string that cannot wrap always
   * comes back as exactly one line however large the type is — and the shrink
   * loop below only ever fired on line count. Every `white-space: nowrap` slot
   * was therefore unshrinkable by construction and ran off the side of the frame
   * instead of getting smaller.
   *
   * Nothing in the current eval set triggers it: measured across 228 nowrap slots
   * the widest uses 69% of its box, and none overflows even at the smallest size
   * the profile allows, in either aspect. So this is a guard rather than a
   * repair — and it is worth having before portrait halves every box, which is
   * exactly when a latent width bug stops being latent.
   */
  const tooWide = (px: number): boolean =>
    spec.nowrap && estimateWidthPx(
      spec.uppercase ? text.toUpperCase() : text,
      px,
      advanceEm(spec.uppercase ? text.toUpperCase() : text),
    ) > boxWidthPx;

  let fontPx = basePx;
  let lines = estimateLines(text, fontPx, boxWidthPx, spec.uppercase);

  if (spec.autoFit) {
    while ((lines > maxLines || tooWide(fontPx)) && fontPx > floorPx) {
      fontPx = Math.max(floorPx, fontPx - 1);
      lines = estimateLines(text, fontPx, boxWidthPx, spec.uppercase);
    }
  }

  return {
    fontPx: Math.round(fontPx * 100) / 100,
    lines,
    scaled: fontPx < basePx,
    overflow: lines > maxLines,
  };
}
