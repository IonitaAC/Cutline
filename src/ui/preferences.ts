/**
 * Per-provider choices that are not secrets.
 *
 * A key is a secret and lives in `credentials.ts`, behind a store that has
 * exactly one exit and no route that can return a value. **A voice id is not a
 * secret**: it names a voice in an account, it appears in run reports, and the
 * Settings screen has to be able to show you which one is selected. Putting it
 * in the credentials file would mean either weakening that store's rule or
 * building a second read path through it, and neither is worth it.
 *
 * So: same OS config directory, separate file, ordinary permissions, freely
 * readable over the API.
 *
 *   Windows   %APPDATA%\humans-ai-video-editor\preferences.json
 *   macOS     ~/Library/Application Support/humans-ai-video-editor/…
 *   Linux     $XDG_CONFIG_HOME/humans-ai-video-editor/… (or ~/.config)
 *
 * ## Why this exists at all
 *
 * `ELEVENLABS_VOICE_ID`, `HEYGEN_AVATAR_ID` and `HEYGEN_VOICE_ID` have no
 * sensible defaults — they name things inside someone's own account — so the
 * adapters refuse at submit without them. That was correct and unusable: the
 * install path was clone, paste a key, pick the provider, and be told to go and
 * set an environment variable. This is the store behind the picker that replaces
 * that.
 *
 * **Environment still wins**, exactly as it does for keys, so a CI run or a
 * shared shell can override what is on disk without editing it.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { configDir } from './credentials.js';

/** What a provider needs chosen before it can generate. */
export type SelectionField = 'voiceId' | 'avatarId';

export const preferencesPath = (): string => path.join(configDir(), 'preferences.json');

const PreferencesFile = z.object({
  version: z.literal(1),
  /** `<providerId>.<field>` -> the chosen id. */
  selections: z.record(z.string(), z.string()),
});

const slot = (providerId: string, field: SelectionField): string => `${providerId}.${field}`;

function read(): Record<string, string> {
  const file = preferencesPath();
  if (!existsSync(file)) return {};
  try {
    const parsed = PreferencesFile.safeParse(JSON.parse(readFileSync(file, 'utf-8')));
    return parsed.success ? parsed.data.selections : {};
  } catch {
    // A corrupt preferences file is "nothing chosen", not a crash. The adapter
    // then refuses at submit with the message it already had.
    return {};
  }
}

function write(selections: Record<string, string>): void {
  const file = preferencesPath();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ version: 1, selections }, null, 2)}\n`, 'utf-8');
}

/**
 * Which environment variable overrides each selection.
 *
 * Kept here rather than read from the adapters so there is one table, and so a
 * reader can see at a glance what a shell can override.
 */
const ENV_VAR: Record<string, string> = {
  'elevenlabs.voiceId': 'ELEVENLABS_VOICE_ID',
  'heygen.voiceId': 'HEYGEN_VOICE_ID',
  'heygen.avatarId': 'HEYGEN_AVATAR_ID',
};

/**
 * The chosen id for a provider, or null.
 *
 * Environment first, then the stored file — the same order `keyFor` uses, and
 * for the same reason: a shell should be able to override a machine without
 * anyone editing a file.
 */
export function selectionFor(providerId: string, field: SelectionField): string | null {
  const envVar = ENV_VAR[slot(providerId, field)];
  if (envVar) {
    const fromEnv = process.env[envVar];
    if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  }
  const stored = read()[slot(providerId, field)];
  return stored && stored.trim() ? stored.trim() : null;
}

export type SelectionSource = 'environment' | 'stored' | null;

export interface SelectionStatus {
  providerId: string;
  field: SelectionField;
  value: string | null;
  source: SelectionSource;
  envVar: string | null;
}

/** Safe to send anywhere — none of this is secret. */
export function selectionStatus(providerId: string, field: SelectionField): SelectionStatus {
  const envVar = ENV_VAR[slot(providerId, field)] ?? null;
  const fromEnv = envVar ? process.env[envVar] : undefined;
  if (fromEnv && fromEnv.trim()) {
    return { providerId, field, value: fromEnv.trim(), source: 'environment', envVar };
  }
  const stored = read()[slot(providerId, field)];
  return stored && stored.trim()
    ? { providerId, field, value: stored.trim(), source: 'stored', envVar }
    : { providerId, field, value: null, source: null, envVar };
}

/** Stores one selection. Returns the message to show, or null on success. */
export function setSelection(providerId: string, field: SelectionField, value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return 'That selection is empty.';
  const selections = read();
  selections[slot(providerId, field)] = trimmed;
  write(selections);
  return null;
}

/** Removes one selection. Silent when there was none. */
export function clearSelection(providerId: string, field: SelectionField): void {
  const selections = read();
  if (!(slot(providerId, field) in selections)) return;
  delete selections[slot(providerId, field)];
  if (Object.keys(selections).length === 0) {
    rmSync(preferencesPath(), { force: true });
    return;
  }
  write(selections);
}
