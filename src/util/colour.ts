/**
 * sRGB / linear-light conversions and WCAG contrast.
 *
 * Lifted out of `src/qa/contrast.ts` when a second subsystem needed them: the
 * QA pass *measures* contrast after the fact, and `src/render/scrim.ts` *solves*
 * for the scrim alpha that will produce it. Those two have to agree exactly —
 * a solver using slightly different maths from the checker that grades it would
 * produce a pipeline that certifies its own mistakes. One definition, two
 * callers.
 *
 * `src/qa/contrast.ts` re-exports these so existing importers are unaffected.
 */

/** sRGB channel (0..255) to linear light (0..1), per WCAG 2.1. */
export function linearise(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/**
 * Linear light (0..1) back to an sRGB channel (0..255).
 *
 * The inverse of `linearise`, and the reason the scrim solve has a closed form
 * rather than a search: it turns "what background luminance do I need" into
 * "what pixel value is that", which is the thing alpha scales.
 */
export function delinearise(linear: number): number {
  const c = Math.max(0, Math.min(1, linear));
  const srgb = c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
  return srgb * 255;
}

export function relativeLuminance(r: number, g: number, b: number): number {
  return 0.2126 * linearise(r) + 0.7152 * linearise(g) + 0.0722 * linearise(b);
}

/** Relative luminance of a neutral grey given as an sRGB value 0..255. */
export function greyLuminance(value: number): number {
  // The three WCAG coefficients sum to 1, so for r=g=b this collapses to
  // `linearise(value)`. Written as its own function because the scrim solve
  // leans on that identity and a reader should not have to rederive it.
  return linearise(value);
}

export function contrastRatio(a: number, b: number): number {
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

export function parseHexColour(value: string): { r: number; g: number; b: number } {
  const hex = value.trim().replace(/^#/, '');
  const full = hex.length === 3 ? hex.split('').map(c => c + c).join('') : hex;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) {
    throw new Error(`Not a hex colour: ${value}`);
  }
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
  };
}
