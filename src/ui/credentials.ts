/**
 * Provider API keys, stored on the machine that will spend them.
 *
 * ## The rule this file exists to keep
 *
 * **A key belongs to the person who pasted it and must never leave their
 * machine.** This tool is installed from GitHub and run locally, so there is no
 * server to send a key to and there must never be one: nothing here logs a key,
 * returns it over the HTTP API, writes it into a run report, or puts it in
 * `jobs.json`. `status()` answers *whether* a provider is configured and never
 * *what with* — a value leaves this module only through `keyFor` and `secretFor`,
 * both of which are for an adapter about to authenticate.
 *
 * ## Where it lives, and why not in the repo
 *
 * The OS config directory, never the working tree. `runs/` and `.env` are
 * gitignored, but a gitignored file is one `git add -f` or one rewritten
 * `.gitignore` away from being published, and this repo has already shipped a
 * file it did not mean to (`src/ui/public/index.html`, Phase 7, the other
 * direction). Outside the repo the mistake is not available.
 *
 *   Windows   %APPDATA%\\cutline\\credentials.json
 *   macOS     ~/Library/Application Support/cutline/…
 *   Linux     $XDG_CONFIG_HOME/cutline/… (or ~/.config)
 *
 * Written `0o600` — owner read/write — at create time rather than fixed
 * afterwards, so the file is never briefly world-readable. On Windows the mode
 * is advisory and NTFS ACLs are what actually apply; the call is kept because it
 * is correct everywhere else and harmless there.
 *
 * ## Environment first
 *
 * `keyFor` reads the provider's environment variable before the file, so CI, a
 * shared shell, or anyone who would rather not have a key on disk at all never
 * needs the file to exist. The UI reports which of the two answered, because
 * "I deleted my key and it still works" should have a visible cause.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { z } from 'zod';
import type { AssetKind } from '../schema/storyboard.js';

/* ─────────────── the providers this tool knows about ─────────────── */

export interface ProviderSpec {
  id: string;
  label: string;
  /** Checked before the stored file. */
  envVar: string;
  /** What the person is looking for on the provider's site. */
  hint: string;
  /**
   * Which asset kinds this provider can produce.
   *
   * The Settings screen groups by this rather than listing eight fields in a
   * row, because "which of these do I need?" is answered by the pipeline's three
   * kinds and not by the vendors' names. A person who only wants speech should
   * be able to see that one field and ignore the rest.
   *
   * It is also the honest place to say a provider serves more than one kind,
   * which several of these do once their adapters exist.
   */
  kinds: AssetKind[];
  /**
   * A second secret, for providers that authenticate with a key *pair*.
   *
   * Higgsfield authenticates as `Authorization: Key <id>:<secret>`, so one field
   * cannot hold what it needs. Every other provider here is a single bearer
   * token, which is why this is optional rather than the shape of them all.
   *
   * Kling looked like a second case and is not: its docs describe an Access
   * Key / Secret Key JWT scheme as "applicable to legacy version design
   * standards" and a plain API Key for everything current.
   *
   * Stored under `<providerId>.secret`, leaving the primary key exactly where it
   * has always been so an existing credentials.json keeps working untouched.
   */
  secret?: { label: string; envVar: string; hint: string };

  /**
   * Has this provider's adapter ever completed a real authenticated call?
   *
   * **A fact about the integration, not about the person's key.** Every adapter
   * here was written against the provider's own published reference and proved
   * against stubs, which catches shape errors and money-rule violations and
   * cannot catch a field the provider renamed last month.
   *
   * `RELEASE-READINESS.md` puts it plainly: *"Do not ship a provider that is
   * listed in Settings and has never been called. It is the failure that costs
   * trust fastest."* Until now that was true and only written down in a
   * document a user never sees — the Settings screen offered seven providers
   * with nothing to distinguish the tested from the untried.
   *
   * It **informs and never blocks**, deliberately: somebody has to make the
   * first call, and a gate here would make that impossible.
   *
   * **Flipping one to `true` means an authenticated submit/poll/fetch cycle
   * actually completed against that provider, on someone's real key.** Not a
   * green `adapter-check` — that runs entirely against stubs and a replaced
   * `fetch`. Record which call, in the session log, in the same commit.
   */
  liveVerified: boolean;
}

/**
 * Declared here rather than derived from `ADAPTER_SETS`, deliberately.
 *
 * A key can be pasted before the adapter that uses it exists — which is exactly
 * the state this tool is in — and the alternative is a settings screen that
 * appears only after the integration lands, which is backwards. When an adapter
 * for one of these ships, it reads its key from `keyFor(id)` and nothing here
 * changes.
 */
export const PROVIDERS: ProviderSpec[] = [
  { id: 'kling', label: 'Kling', envVar: 'KLING_API_KEY', kinds: ['footage'], hint: 'API Key from the Kling AI console' , liveVerified: false },
  { id: 'seedance', label: 'Seedance', envVar: 'SEEDANCE_API_KEY', kinds: ['footage'], hint: 'API key from your Seedance account' , liveVerified: false },
  {
    id: 'higgsfield', label: 'Higgsfield', envVar: 'HIGGSFIELD_KEY_ID', kinds: ['footage'],
    hint: 'Key ID from platform.higgsfield.ai (image-to-video only - see note)',
    /*
     * Higgsfield authenticates as `Key <id>:<secret>` — the one provider here
     * that genuinely needs two fields. See ProviderSpec.secret.
     *
     * **It has no adapter, and not for want of documentation.** Higgsfield's
     * own SDK exposes `/v1/image2video/dop` and no text-to-video endpoint at
     * all: to get a clip from a prompt you generate an image first and then
     * animate it. `FootageRequest` is one prompt to one clip, and this pipeline
     * has no image asset kind to hold the middle step, so wiring it would mean
     * a two-call flow that costs twice and adds a kind nothing else uses.
     * The key slot stays because a key can be stored before an integration
     * exists — but the integration is a design decision, not a missing page.
     */
    secret: { label: 'Key Secret', envVar: 'HIGGSFIELD_KEY_SECRET', hint: 'Key Secret issued with that Key ID' },
    // No adapter at all, so there is nothing that could have been verified.
    liveVerified: false,
  },
  { id: 'runway', label: 'Runway', envVar: 'RUNWAY_API_KEY', kinds: ['footage'], hint: 'API key from the Runway developer dashboard' , liveVerified: false },
  { id: 'luma', label: 'Luma', envVar: 'LUMA_API_KEY', kinds: ['footage'], hint: 'API key from your Luma Dream Machine account' , liveVerified: false },
  { id: 'veo', label: 'Google Veo', envVar: 'GEMINI_API_KEY', kinds: ['footage'], hint: 'Gemini API key — Veo is served through it' , liveVerified: false },
  { id: 'elevenlabs', label: 'ElevenLabs', envVar: 'ELEVENLABS_API_KEY', kinds: ['voice'], hint: 'API key from ElevenLabs → Profile → API Keys' , liveVerified: false },
  { id: 'heygen', label: 'HeyGen', envVar: 'HEYGEN_API_KEY', kinds: ['avatar'], hint: 'API key from your HeyGen account settings' , liveVerified: false },
];

export const isKnownProvider = (id: string): boolean => PROVIDERS.some(p => p.id === id);

/* ─────────────── the file ─────────────── */

const APP_DIR = 'cutline';

/**
 * The OS config directory this tool owns.
 *
 * Exported because `preferences.ts` puts a non-secret file beside the
 * credentials one, and duplicating this resolution would be two places to get
 * the macOS and Linux paths wrong.
 */
export function configDir(): string {
  if (process.platform === 'win32') {
    const appData = process.env['APPDATA'];
    if (appData) return path.join(appData, APP_DIR);
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', APP_DIR);
  }
  const xdg = process.env['XDG_CONFIG_HOME'];
  return path.join(xdg && xdg.trim() ? xdg : path.join(os.homedir(), '.config'), APP_DIR);
}

/** Absolute path of the credentials file. Exported so the UI can say where it is. */
export const credentialsPath = (): string => path.join(configDir(), 'credentials.json');

const CredentialsFile = z.object({
  version: z.literal(1),
  keys: z.record(z.string(), z.string()),
});

function read(): Record<string, string> {
  const file = credentialsPath();
  if (!existsSync(file)) return {};
  try {
    const parsed = CredentialsFile.safeParse(JSON.parse(readFileSync(file, 'utf-8')));
    return parsed.success ? parsed.data.keys : {};
  } catch {
    // A corrupt store is "no keys", not a crash that takes the UI down. The
    // person can paste them again; losing the queue because a JSON file was
    // half-written would cost more.
    return {};
  }
}

function write(keys: Record<string, string>): void {
  const file = credentialsPath();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ version: 1, keys }, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* advisory on Windows; ACLs govern there */
  }
}

/* ─────────────── the API the rest of the tool uses ─────────────── */

export type KeySource = 'environment' | 'stored' | null;

export interface ProviderStatus extends ProviderSpec {
  /** True only when *every* field this provider needs is present. */
  configured: boolean;
  source: KeySource;
  /** Never the key. Enough to recognise which one is stored, and no more. */
  fingerprint: string | null;
  /** Present only for pair providers, and answering about the second field. */
  secretConfigured?: boolean;
  secretSource?: KeySource;
  secretFingerprint?: string | null;
}

/**
 * The key for a provider, or null.
 *
 * The **only** function that returns a secret. Adapters call it at the moment
 * they authenticate; nothing else should.
 */
export function keyFor(providerId: string): string | null {
  const spec = PROVIDERS.find(p => p.id === providerId);
  if (!spec) return null;
  const fromEnv = process.env[spec.envVar];
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  const stored = read()[providerId];
  return stored && stored.trim() ? stored.trim() : null;
}

/** Storage key for the second half of a pair. */
const secretSlot = (providerId: string): string => `${providerId}.secret`;

/**
 * The *second* secret for a provider that uses a key pair, or null.
 *
 * The other function that returns a secret, and it exists for exactly one
 * reason: Kling signs its own JWT and needs both halves at the moment it
 * authenticates. Same rule as `keyFor` — an adapter about to authenticate may
 * call it, and nothing else may.
 */
export function secretFor(providerId: string): string | null {
  const spec = PROVIDERS.find(p => p.id === providerId);
  if (!spec?.secret) return null;
  const fromEnv = process.env[spec.secret.envVar];
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  const stored = read()[secretSlot(providerId)];
  return stored && stored.trim() ? stored.trim() : null;
}

/**
 * Whether this provider has everything it needs to authenticate.
 *
 * Not the same question as `keyFor(id) !== null`. A pair provider with only its
 * Access Key filled in looks configured to that test and fails at the first
 * request, which is the sort of half-truth a settings screen should never tell.
 */
export function isConfigured(providerId: string): boolean {
  const spec = PROVIDERS.find(p => p.id === providerId);
  if (!spec) return false;
  if (keyFor(providerId) === null) return false;
  return spec.secret ? secretFor(providerId) !== null : true;
}

/**
 * The last four characters, which is how a person tells two of their own keys
 * apart without the screen showing either. Short keys get no fingerprint at all
 * rather than most of themselves.
 */
function fingerprintOf(key: string): string | null {
  return key.length >= 12 ? `…${key.slice(-4)}` : null;
}

/** Safe to send anywhere: says whether, and from where, never what. */
export function status(): ProviderStatus[] {
  const stored = read();

  const answer = (envVar: string, slot: string) => {
    const fromEnv = process.env[envVar];
    const envSet = Boolean(fromEnv && fromEnv.trim());
    const fileSet = Boolean(stored[slot] && stored[slot]!.trim());
    const source: KeySource = envSet ? 'environment' : fileSet ? 'stored' : null;
    const value = envSet ? fromEnv!.trim() : fileSet ? stored[slot]!.trim() : null;
    return { source, fingerprint: value ? fingerprintOf(value) : null };
  };

  return PROVIDERS.map(spec => {
    const primary = answer(spec.envVar, spec.id);
    const base: ProviderStatus = {
      ...spec,
      // `configured` means "can authenticate", so a pair with one half filled
      // in is not configured. See `isConfigured`.
      configured: primary.source !== null && (!spec.secret || answer(spec.secret.envVar, secretSlot(spec.id)).source !== null),
      source: primary.source,
      fingerprint: primary.fingerprint,
    };
    if (!spec.secret) return base;

    const second = answer(spec.secret.envVar, secretSlot(spec.id));
    return {
      ...base,
      secretConfigured: second.source !== null,
      secretSource: second.source,
      secretFingerprint: second.fingerprint,
    };
  });
}

/** Stores one key. Returns the message to show, or null on success. */
export function setKey(providerId: string, key: string, field: 'key' | 'secret' = 'key'): string | null {
  if (!isKnownProvider(providerId)) return `Unknown provider "${providerId}".`;
  const spec = PROVIDERS.find(p => p.id === providerId)!;
  if (field === 'secret' && !spec.secret) return `"${spec.label}" does not take a second secret.`;
  const trimmed = key.trim();
  if (!trimmed) return 'That key is empty.';
  // Pasting a key with surrounding quotes is common enough to be worth catching:
  // it authenticates as a different string and the provider's 401 says nothing
  // about why.
  if (/^["']|["']$/.test(trimmed)) return 'That key still has quotes around it — paste the value only.';
  const keys = read();
  keys[field === 'secret' ? secretSlot(providerId) : providerId] = trimmed;
  write(keys);
  return null;
}

/** Removes one key. Silent when there was none. */
export function clearKey(providerId: string): void {
  const keys = read();
  const slots = [providerId, secretSlot(providerId)].filter(slot => slot in keys);
  if (slots.length === 0) return;
  // Both halves go together. Leaving an orphan Secret Key behind after someone
  // removed the Access Key would be a secret kept on disk that nothing can use.
  for (const slot of slots) delete keys[slot];
  if (Object.keys(keys).length === 0) {
    rmSync(credentialsPath(), { force: true });
    return;
  }
  write(keys);
}
