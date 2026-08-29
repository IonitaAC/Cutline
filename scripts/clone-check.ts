/**
 * Would a fresh clone have everything this tool needs to run?
 *
 *   npm run clone-check
 *
 * ## The bug this exists for
 *
 * `src/ui/public/index.html` — the Phase 7 UI's entire markup — was never
 * committed. `.gitignore` carried an unanchored `index.html`, which matches at
 * *every depth*, so every Phase 7 commit shipped an `app.js` with no page to
 * load it and `GET /` on a clone returned a 404 JSON body. It worked on the
 * machine that wrote it, because the file was on disk there.
 *
 * `START-HERE.md` calls that the most important lesson in this repository,
 * because it generalises past this bug: **testing on the machine that authored
 * the files cannot see a file that is not in git.** Structure and behaviour had
 * been checked thoroughly through the DOM and the API, and none of that could
 * see it.
 *
 * The anchoring was fixed and a comment left beside it. Nothing stopped it
 * happening again, and the failure is silent by construction — which is what
 * this is.
 *
 * ## What it checks
 *
 * Every file under the shipped surface is **tracked by git**. Not "not
 * ignored": untracked-but-unignored is just as absent from a clone, and is the
 * likelier accident — a new template directory that nobody `git add`ed.
 *
 * It deliberately does not clone anything. `git ls-files` already knows the
 * answer, and a check that takes 200ms gets run.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fromRoot } from '../src/util/paths.js';

/**
 * What a clone must contain to render a video.
 *
 * Media the README tells people to fetch or bake themselves is not here:
 * `assets/fixtures/` is 626 MB and gitignored on purpose, and `renders/` and
 * `runs/` are outputs.
 */
const SHIPPED = [
  'src',
  'templates',
  'styles',
  'scripts',
  'assets/vendor',
  'assets/music',
  'assets/sfx/curated',
  'test/golden',
  'test/eval',
];

/** Root files with no directory to sweep. */
const SHIPPED_FILES = ['package.json', 'package-lock.json', 'tsconfig.json', 'hyperframes.json'];

/**
 * Files a clone is *supposed* to arrive without, because something regenerates
 * them.
 *
 * The music beds are 44 MB of synthesised placeholder audio that every manifest
 * already tells you to replace with a licensed bed. `scripts/make-music.mjs`
 * reproduces them **byte-identically** in about three seconds and runs from
 * `postinstall`, so carrying them in git buys nothing and costs two thirds of
 * the repository.
 *
 * This list is deliberately explicit rather than a rule like "ignore anything
 * gitignored" — the entire point of this check is to notice files that vanished
 * by accident, and an exemption broad enough to be convenient would swallow
 * exactly the accident it exists to catch.
 */
const GENERATED = [/^assets\/music\/.+\.wav$/];

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
}

const root = fromRoot();
const onDisk: string[] = [];
for (const dir of SHIPPED) {
  const full = fromRoot(dir);
  if (existsSync(full)) walk(full, onDisk);
}
for (const file of SHIPPED_FILES) {
  if (existsSync(fromRoot(file))) onDisk.push(fromRoot(file));
}

const relative = onDisk.map(f => path.relative(root, f).split(path.sep).join('/')).sort();

/*
 * One `git ls-files` rather than a call per file. On a tree this size the
 * difference is a second and a half, which is the difference between a check
 * that runs in CI and one that does not.
 */
const listed = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf-8', maxBuffer: 1 << 26 });
if (listed.status !== 0) {
  console.error(`clone-check: git ls-files failed\n${listed.stderr}`);
  process.exit(1);
}
const tracked = new Set(listed.stdout.split('\0').filter(Boolean));

const missing = relative.filter(f => !tracked.has(f) && !GENERATED.some(rule => rule.test(f)));

if (missing.length === 0) {
  const generated = relative.filter(f => GENERATED.some(rule => rule.test(f))).length;
  const note = generated > 0 ? `, and ${generated} generated at install` : '';
  console.log(
    `clone-check: ${relative.length - generated} shipped file(s) tracked${note} — a clone gets every one.`,
  );
  process.exit(0);
}

console.error(`clone-check: ${missing.length} of ${relative.length} shipped file(s) would NOT reach a clone.\n`);
for (const file of missing) {
  // Say *why*, because "ignored by rule X" and "never added" have different fixes.
  const why = spawnSync('git', ['check-ignore', '-v', file], { cwd: root, encoding: 'utf-8' });
  const reason = why.status === 0 && why.stdout.trim()
    ? `ignored by ${why.stdout.trim().split('\t')[0]}`
    : 'untracked — never `git add`ed';
  console.error(`  ${file}\n      ${reason}`);
}
console.error(
  '\nA file that is not tracked is not in a clone, and this machine cannot tell the difference.\n' +
  'That is how src/ui/public/index.html shipped missing for an entire phase.\n' +
  'If a rule is at fault, anchor it with a leading slash.',
);
process.exit(1);
