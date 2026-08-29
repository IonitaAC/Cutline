/**
 * Put GSAP where a composition can load it, from npm rather than from git.
 *
 *   npm run vendor-gsap
 *
 * ## Why this exists, and why it is not wired up yet
 *
 * `assets/vendor/gsap/gsap.min.js` is checked into this repository, and
 * `THIRD-PARTY-NOTICES.md` records that as the one genuinely unresolved legal
 * question: the GreenSock Standard License is written around *implementing*
 * GSAP, not around redistributing the file inside a public source tree that
 * others clone. Route 2 there is "do not vendor it; fetch at install".
 *
 * That document rates route 2 as costing "the offline-determinism that
 * vendoring bought", citing the note beside the Inter fonts. **Measured on
 * 28 August 2026, that cost is smaller than it reads**, for three reasons:
 *
 * 1. The Inter note is about fetching **at render time** — the composition used
 *    to pull a font from `fonts.googleapis.com` while rendering, so an offline
 *    machine silently got different text metrics. Fetching at *install* is a
 *    different thing: the file lands on disk once and every render stays local.
 *    `index.html` still makes 0 external requests.
 * 2. **npm's published copy is byte-identical to the vendored one.** Both are
 *    `sha256 c174bfce53a729418d57a8ad8625e7247c793a22fef8e2851e3cfa3de9cd8280`,
 *    72779 bytes, GSAP 3.14.2. So this route cannot move a golden frame — the
 *    bytes the browser loads do not change at all.
 * 3. It adds **no new network host**. npm is already how this project installs,
 *    and `package-lock.json` already carries an integrity hash
 *    (`sha512-P8/mMxVLU7o4+55+1TCnQrPmgjPKnwkzkXOK1asnR9Jg2lna4tEY5qBJjMmAaOBDDZWtlRjBXjLa0w53G/uBLA==`),
 *    which is a stronger guarantee than a bare CDN download.
 *
 * ## Activating it is three lines, and a decision that is not the code's
 *
 * Whether to stop redistributing GSAP is a licensing judgement for a person.
 * This script is the mechanism, ready and inert. To switch:
 *
 *   1. `npm install --save-exact gsap@3.14.2`
 *   2. add `"postinstall": "node scripts/vendor-gsap.mjs"` to package.json
 *   3. add `assets/vendor/gsap/gsap.min.js` to `.gitignore`, anchored with a
 *      leading slash — see START-HERE on unanchored patterns
 *
 * Then `git rm --cached` the file, and the repository stops carrying it while
 * every clone still renders identically.
 *
 * Asking GreenSock for written consent (route 1) remains the better long-term
 * answer. This exists so that question is not on the critical path to a
 * release.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** GSAP 3.14.2, as published to npm and as vendored here. Verified equal. */
const EXPECTED_SHA256 = 'c174bfce53a729418d57a8ad8625e7247c793a22fef8e2851e3cfa3de9cd8280';
const SOURCE = path.join(ROOT, 'node_modules', 'gsap', 'dist', 'gsap.min.js');
const DEST = path.join(ROOT, 'assets', 'vendor', 'gsap', 'gsap.min.js');

function fail(message) {
  console.error(`vendor-gsap: ${message}`);
  process.exit(1);
}

if (!existsSync(SOURCE)) {
  fail(
    `gsap is not installed, so there is nothing to copy from ${path.relative(ROOT, SOURCE)}.\n` +
    '  This script is deliberately inert until someone decides to stop vendoring GSAP.\n' +
    '  See the header of this file for the three lines that activate it.',
  );
}

const bytes = readFileSync(SOURCE);
const actual = createHash('sha256').update(bytes).digest('hex');

/*
 * The hash is the whole point of doing this rather than trusting the install.
 *
 * Goldens are pixel-exact and GSAP drives every animation, so a version that
 * moved without anyone noticing would invalidate all ten approved sets and look
 * like a rendering regression. Refusing here turns that into one legible line.
 */
if (actual !== EXPECTED_SHA256) {
  fail(
    `the installed gsap is not the version this project is pinned to.\n` +
    `  expected sha256 ${EXPECTED_SHA256}\n` +
    `  found    sha256 ${actual}\n` +
    '  GSAP drives every composition and the golden frames are pixel-exact, so a different\n' +
    '  build moves them. Pin gsap to 3.14.2, or re-approve the goldens deliberately and\n' +
    '  update EXPECTED_SHA256 in the same commit.',
  );
}

mkdirSync(path.dirname(DEST), { recursive: true });
copyFileSync(SOURCE, DEST);
console.log(`vendor-gsap: ${path.relative(ROOT, DEST)} ← gsap 3.14.2 (sha256 ${actual.slice(0, 12)}…)`);
