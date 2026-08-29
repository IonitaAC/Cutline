import fs from 'node:fs';
import { StyleProfile } from '../schema/style.js';
import { fromRoot } from '../util/paths.js';
import { parseOrThrow } from '../util/zod.js';

/**
 * Loads and validates `styles/<id>.json`.
 *
 * A style profile is data an editor edits by hand, so it gets validated on every
 * load rather than trusted. A typo in `weightMultipliers` should fail here, not
 * produce a video with a subtly wrong rhythm.
 */
export function loadStyleProfile(id: string): StyleProfile {
  const file = fromRoot('styles', `${id}.json`);
  if (!fs.existsSync(file)) {
    throw new Error(
      `Style profile "${id}" not found at ${file}. Available: ${listStyleProfiles().join(', ')}`,
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (error) {
    throw new Error(`Style profile "${id}" is not valid JSON: ${(error as Error).message}`);
  }

  const profile = parseOrThrow(StyleProfile, raw, `Style profile "${id}"`);

  if (profile.id !== id) {
    throw new Error(`Style profile "${id}" declares id "${profile.id}"; filename and id must match.`);
  }
  return profile;
}

export function listStyleProfiles(): string[] {
  const dir = fromRoot('styles');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter(f => f.endsWith('.json'))
    .map(f => f.replace(/\.json$/, ''))
    .sort();
}
