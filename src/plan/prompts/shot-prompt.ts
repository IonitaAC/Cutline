/**
 * Workbook item 22 — constrain the generation prompts, not just the edit.
 *
 * "Lock lens focal length, time of day, and color palette in the shot prompt
 * template so the models drift less to begin with."
 *
 * ## Why this lives in `src/plan/`, not in `scripts/fixture-plan.ts`
 *
 * Gate 1 amendment A7. The lock is a *planning* decision — it is part of what
 * the pipeline asks a generative model for — and the bake script is a test
 * harness that will be deleted the day Kling credentials arrive. Placed in the
 * script it would disappear at exactly the swap this architecture exists to
 * survive; placed here, `scripts/fixture-plan.ts` imports it and so will the
 * real adapter.
 *
 * ## Purity is load-bearing
 *
 * The locked prompt is applied at plan time, which means it is inside
 * `contentKey()` (`src/schema/fixtures.ts`). Any instability here — a clock, a
 * `Math.random`, an unsorted `Object.keys` — re-keys every entry in the baked
 * fixture library and invalidates an hour of GPU time. So: a static table, a
 * pure string transform, and nothing else. No file IO, no profile loading.
 *
 * `lockShotPrompt` is also **idempotent**: applying it twice yields the same
 * string as applying it once. A prompt that has already been locked is stripped
 * of its old suffix before the new one is appended, so a re-plan over an
 * already-planned draft does not stack three lenses on one shot.
 */

export interface ShotPromptLock {
  focalLengthMm: number;
  timeOfDay: string;
  palette: string;
}

/**
 * Marker that separates the brief's own prompt from the lock.
 *
 * A literal sentinel rather than a regex over the lock's contents, because the
 * strip has to work even when the table below changes — a prompt locked with
 * last week's palette must still be recognised as locked.
 */
const LOCK_MARKER = ' | Locked look:';

/**
 * One lock per style profile, chosen to match what the profile already says
 * about itself in `styles/*.json` — not invented per shot.
 *
 * A wider lens reads as documentary and a longer one as advertising, which is
 * the same axis `pacing.baseShotSec` is already tuned along, so the two agree
 * rather than fight. The palette words are the ones `canvas.accent` and
 * `grade.previewApprox` describe in prose.
 *
 * Unknown ids fall through to `DEFAULT_LOCK` rather than throwing: a profile
 * added tomorrow should produce slightly generic footage, not a crash in the
 * bake script.
 */
const LOCKS: Record<string, ShotPromptLock> = {
  'rapid-trailer': {
    focalLengthMm: 35,
    timeOfDay: 'night interior, hard key light',
    palette: 'near-black background with a single crimson accent, cold highlights',
  },
  'hype-trailer': {
    focalLengthMm: 28,
    timeOfDay: 'blue hour, practical lights on',
    palette: 'deep indigo and electric cyan, high saturation, crushed blacks',
  },
  'corporate-clean': {
    focalLengthMm: 50,
    timeOfDay: 'mid-morning daylight, north-facing window',
    palette: 'neutral greys and off-white with one muted blue accent, low saturation',
  },
  'product-explainer': {
    focalLengthMm: 50,
    timeOfDay: 'flat overcast daylight, soft box fill',
    palette: 'warm neutral background, desaturated midtones, one teal accent',
  },
};

const DEFAULT_LOCK: ShotPromptLock = {
  focalLengthMm: 35,
  timeOfDay: 'diffuse daylight',
  palette: 'neutral desaturated palette with a single cool accent',
};

/** The lock a profile imposes on every footage prompt in its runs. */
export function shotPromptLockFor(styleProfileId: string): ShotPromptLock {
  return LOCKS[styleProfileId] ?? DEFAULT_LOCK;
}

/**
 * Append the lock to a footage prompt.
 *
 * Order matters for the models this feeds: the subject stays first, because
 * both LTX and the hosted video models weight the head of the prompt most
 * heavily, and the lock is a modifier rather than the subject.
 */
export function lockShotPrompt(prompt: string, lock: ShotPromptLock): string {
  const base = stripLock(prompt).trim().replace(/[\s.,;:]+$/, '');
  return (
    `${base}${LOCK_MARKER} ${lock.focalLengthMm}mm lens, ` +
    `${lock.timeOfDay}, ${lock.palette}.`
  );
}

/** Remove a previously applied lock. Exported for the idempotence test. */
export function stripLock(prompt: string): string {
  const at = prompt.indexOf(LOCK_MARKER);
  return at < 0 ? prompt : prompt.slice(0, at);
}

/** True when this prompt already carries a lock. */
export function isLocked(prompt: string): boolean {
  return prompt.includes(LOCK_MARKER);
}
