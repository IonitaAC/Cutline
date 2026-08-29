import fs from 'node:fs';
import { MusicBed } from '../schema/music.js';
import { fromRoot } from '../util/paths.js';
import { parseOrThrow } from '../util/zod.js';

/**
 * Loads and validates `assets/music/<id>.manifest.json`.
 *
 * Validated on every load rather than trusted, for the same reason style
 * profiles are: these are hand-written files, and a typo in `downbeatOffsetMs`
 * produces a video where every cut is consistently just off the beat — the kind
 * of wrong that is felt rather than seen, and is very hard to trace afterwards.
 */
export function loadMusicBed(id: string): MusicBed {
  const file = fromRoot('assets', 'music', `${id}.manifest.json`);
  if (!fs.existsSync(file)) {
    const available = listMusicBeds();
    throw new Error(
      `Music bed "${id}" not found at ${file}.` +
      (available.length ? ` Available: ${available.join(', ')}` : ` No beds yet — run: node scripts/make-music.mjs`),
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (error) {
    throw new Error(`Music bed "${id}" is not valid JSON: ${(error as Error).message}`);
  }

  const bed = parseOrThrow(MusicBed, raw, `Music bed "${id}"`);
  if (bed.id !== id) {
    throw new Error(`Music bed "${id}" declares id "${bed.id}"; filename and id must match.`);
  }

  const audio = fromRoot(bed.path);
  if (!fs.existsSync(audio)) {
    throw new Error(`Music bed "${id}" points at ${bed.path}, which does not exist.`);
  }
  return bed;
}

export function listMusicBeds(): string[] {
  const dir = fromRoot('assets', 'music');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter(f => f.endsWith('.manifest.json'))
    .map(f => f.replace(/\.manifest\.json$/, ''))
    .sort();
}
