/**
 * Asking a provider what your account actually has.
 *
 * `ELEVENLABS_VOICE_ID`, `HEYGEN_VOICE_ID` and `HEYGEN_AVATAR_ID` name things
 * inside someone's own account, so the adapters refuse at submit without them
 * rather than guess. That was correct and it made the install path unusable:
 * clone, paste a key, pick the provider, and be told to go and set an
 * environment variable whose value you have no way to look up.
 *
 * This is the lookup. It is read-only and costs nothing — listing voices is not
 * a generation — so unlike everything else that touches a provider, it is safe
 * to call the moment a key exists.
 *
 * ## Deliberately not on the `Adapter` interface
 *
 * `Adapter` is the generation contract: cache key, estimate, submit, poll,
 * fetch. Discovery is an account question, it is answered before any storyboard
 * exists, and two of the three entries here belong to a provider whose adapter
 * serves a different kind. Bolting it on would make every adapter carry a method
 * most of them cannot answer.
 *
 * ## Contracts, read 28 August 2026
 *
 *   ElevenLabs  GET /v2/voices          `voices[].voice_id` / `.name`
 *   HeyGen      GET /v3/voices          `data[].voice_id` / `.name` / `.language`
 *   HeyGen      GET /v3/avatars         `data[].id` / `.name`
 */
import type { SelectionField } from '../ui/preferences.js';
import { keyFor } from '../ui/credentials.js';
import { HTTP_TIMEOUT_MS } from './http-media.js';

export interface CatalogueItem {
  id: string;
  label: string;
  /** Language, gender, category — whatever helps tell two entries apart. */
  detail?: string;
}

export interface CatalogueSpec {
  providerId: string;
  field: SelectionField;
  /** What the picker is called on screen. */
  label: string;
  /** Shown when the list comes back empty, which is not the same as an error. */
  emptyHint: string;
}

/**
 * Everything the Settings screen can offer a picker for.
 *
 * A provider absent from this list simply has no picker; nothing else changes.
 * Kling, Seedance, Runway, Luma and Veo need no per-account selection — a
 * footage prompt is self-contained.
 */
export const CATALOGUES: CatalogueSpec[] = [
  {
    providerId: 'elevenlabs',
    field: 'voiceId',
    label: 'Voice',
    emptyHint: 'This account has no voices. Add one in ElevenLabs first.',
  },
  {
    providerId: 'heygen',
    field: 'avatarId',
    label: 'Avatar',
    emptyHint: 'This account has no avatars. Create one in HeyGen first.',
  },
  {
    providerId: 'heygen',
    field: 'voiceId',
    label: 'Voice',
    emptyHint: 'This account has no voices available.',
  },
];

export const catalogueFor = (providerId: string, field: SelectionField): CatalogueSpec | undefined =>
  CATALOGUES.find(c => c.providerId === providerId && c.field === field);

/** A listing that failed for a reason worth showing rather than a stack trace. */
export class CatalogueError extends Error {}

async function getJson(url: string, headers: Record<string, string>, provider: string): Promise<unknown> {
  let response: Response;
  try {
    response = await globalThis.fetch(url, { headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  } catch (error) {
    throw new CatalogueError(`Could not reach ${provider}: ${(error as Error).message}`);
  }
  if (response.status === 401 || response.status === 403) {
    throw new CatalogueError(`${provider} rejected the API key (HTTP ${response.status}). Check it in Settings.`);
  }
  if (!response.ok) {
    const body = (await response.text().catch(() => '')).trim().slice(0, 200);
    throw new CatalogueError(`${provider} returned HTTP ${response.status}. ${body}`);
  }
  return response.json();
}

function requireKey(providerId: string, label: string): string {
  const key = keyFor(providerId);
  if (!key) throw new CatalogueError(`No ${label} API key yet. Save one above, then list.`);
  return key;
}

/**
 * What this account can use for `field`, from the provider.
 *
 * Read-only and unbilled. Throws `CatalogueError` with something a person can
 * act on; everything else is a bug and should surface as one.
 */
export async function listCatalogue(providerId: string, field: SelectionField): Promise<CatalogueItem[]> {
  if (providerId === 'elevenlabs' && field === 'voiceId') {
    const key = requireKey('elevenlabs', 'ElevenLabs');
    const body = (await getJson(
      'https://api.elevenlabs.io/v2/voices?page_size=100',
      { 'xi-api-key': key, accept: 'application/json' },
      'ElevenLabs',
    )) as { voices?: Array<{ voice_id?: string; name?: string; category?: string; verified_languages?: Array<{ language?: string }> }> };

    return (body.voices ?? [])
      .filter(v => v.voice_id)
      .map(v => {
        // Languages matter more than category here: seven of the ten eval briefs
        // are Romanian, and picking a voice that cannot speak it is the mistake
        // this picker exists to prevent.
        const languages = (v.verified_languages ?? [])
          .map(l => l.language)
          .filter((l): l is string => Boolean(l));
        const detail = [v.category, languages.slice(0, 4).join(', ')].filter(Boolean).join(' · ');
        return { id: v.voice_id!, label: v.name ?? v.voice_id!, ...(detail ? { detail } : {}) };
      });
  }

  if (providerId === 'heygen' && field === 'voiceId') {
    const key = requireKey('heygen', 'HeyGen');
    const body = (await getJson(
      'https://api.heygen.com/v3/voices?limit=100',
      { 'x-api-key': key, accept: 'application/json' },
      'HeyGen',
    )) as { data?: Array<{ voice_id?: string; name?: string; language?: string; gender?: string }> };

    return (body.data ?? [])
      .filter(v => v.voice_id)
      .map(v => {
        const detail = [v.language, v.gender].filter(Boolean).join(' · ');
        return { id: v.voice_id!, label: v.name ?? v.voice_id!, ...(detail ? { detail } : {}) };
      });
  }

  if (providerId === 'heygen' && field === 'avatarId') {
    const key = requireKey('heygen', 'HeyGen');
    const body = (await getJson(
      'https://api.heygen.com/v3/avatars?limit=100',
      { 'x-api-key': key, accept: 'application/json' },
      'HeyGen',
    )) as { data?: Array<{ id?: string; name?: string }> };

    /*
     * PLACEHOLDER: `/v3/avatars` returns avatar *groups*, and HeyGen's schema
     * notes that determining engine compatibility means fetching the looks via
     * `GET /v3/avatars/looks`. A group id may therefore not be directly usable
     * as `avatar_id` on a generation for every avatar type.
     *
     * Listing groups is still strictly better than the environment variable it
     * replaces — you can at least see what the account holds and what each is
     * called. Confirm against a real account whether the group id generates, and
     * if it does not, this is where the second call goes.
     */
    return (body.data ?? [])
      .filter(a => a.id)
      .map(a => ({ id: a.id!, label: a.name ?? a.id!, detail: 'avatar group' }));
  }

  throw new CatalogueError(`Nothing to list for ${providerId}.${field}.`);
}
