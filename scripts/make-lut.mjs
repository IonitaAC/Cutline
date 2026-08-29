/**
 * Generates the `.cube` LUTs the style profiles reference.
 *
 * A real grade comes from a colourist, not from arithmetic. These exist so the
 * `lut3d` path is executable and testable end to end — plan §6 fixes the grade
 * location as FFmpeg, and a decision you cannot run is not yet a decision.
 * Replace the files, keep the names.
 *
 *   node scripts/make-lut.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'assets', 'luts');

const SIZE = 17;
const clamp01 = v => Math.min(1, Math.max(0, v));

/** S-curve around mid grey. `amount` 0 = linear. */
const contrast = (x, amount) => clamp01(0.5 + (x - 0.5) * (1 + amount) + amount * 0.12 * Math.sin((x - 0.5) * Math.PI * 2));

/** Pull the channel toward `target` in the shadows only. */
const shadowTint = (x, target, strength) => clamp01(x + (target - x) * strength * (1 - x) ** 2);

const GRADES = {
  'warm-cinematic': (r, g, b) => {
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    let R = contrast(r, 0.16) * 1.05;
    let G = contrast(g, 0.14);
    let B = contrast(b, 0.12) * 0.95;
    // Teal shadows, warm highlights: the standard trailer look.
    R = shadowTint(R, R * 0.92, 0.5);
    B = shadowTint(B, B * 1.12, 0.5);
    R += (lum > 0.6 ? 1 : 0) * 0.03 * (lum - 0.6);
    return [R, G, B];
  },

  'neutral-corporate': (r, g, b) => [
    contrast(r, 0.06),
    contrast(g, 0.06),
    contrast(b, 0.07) * 1.01,
  ],

  'clean-product': (r, g, b) => {
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const sat = 1.10;
    return [
      contrast(lum + (r - lum) * sat, 0.10),
      contrast(lum + (g - lum) * sat, 0.10),
      contrast(lum + (b - lum) * sat, 0.10) * 1.02,
    ];
  },
};

mkdirSync(OUT, { recursive: true });
console.log('LUTs');

for (const [name, fn] of Object.entries(GRADES)) {
  const lines = [
    `TITLE "${name}"`,
    `LUT_3D_SIZE ${SIZE}`,
    'DOMAIN_MIN 0.0 0.0 0.0',
    'DOMAIN_MAX 1.0 1.0 1.0',
    '',
  ];

  // .cube data order: red varies fastest, then green, then blue.
  for (let bi = 0; bi < SIZE; bi++) {
    for (let gi = 0; gi < SIZE; gi++) {
      for (let ri = 0; ri < SIZE; ri++) {
        const [R, G, B] = fn(ri / (SIZE - 1), gi / (SIZE - 1), bi / (SIZE - 1));
        lines.push(`${clamp01(R).toFixed(6)} ${clamp01(G).toFixed(6)} ${clamp01(B).toFixed(6)}`);
      }
    }
  }

  const file = path.join(OUT, `${name}.cube`);
  writeFileSync(file, `${lines.join('\n')}\n`, 'utf-8');
  console.log(`  ${name}.cube … ok (${SIZE}^3 = ${SIZE ** 3} entries)`);
}

console.log(`\nwrote ${Object.keys(GRADES).length} LUTs to ${OUT}`);
