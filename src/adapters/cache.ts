/**
 * Content-addressed asset cache — implementation plan §11, rule 2.
 *
 * "Editing scene 4's caption must not regenerate scenes 1 to 3. Without this,
 * every iteration costs money and ten minutes. With it, most re-renders are
 * near-instant."
 *
 * The cache is keyed on the *request*, not on the scene: two scenes asking for
 * the same footage prompt share one file. The sidecar holds the probe result so
 * a cache hit does not have to re-run ffprobe, and records which adapter and
 * version produced it so a version bump invalidates cleanly.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { AssetKind, type ResolvedAsset } from '../schema/storyboard.js';
import type { ProbeResult } from '../media/probe.js';
import { probe } from '../media/probe.js';
import { fromRoot, toWebPath } from '../util/paths.js';
import { parseOrThrow } from '../util/zod.js';

const CACHE_DIR = 'assets/cache';

export const CacheSidecar = z.object({
  assetId: z.string(),
  kind: AssetKind,
  file: z.string(),
  adapterId: z.string(),
  adapterVersion: z.string(),
  createdAt: z.string(),
  probe: z.object({
    durationSec: z.number().positive(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    hasAudio: z.boolean(),
    hasVideo: z.boolean(),
    videoCodec: z.string().optional(),
    audioCodec: z.string().optional(),
  }),
});
export type CacheSidecar = z.infer<typeof CacheSidecar>;

/* ─────────────── keying ─────────────── */

/**
 * Canonical JSON: object keys sorted at every level, so two structurally equal
 * requests hash identically regardless of the order their fields were written.
 * Without this the cache silently misses on requests that are the same request.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf-8').digest('hex');
}

/**
 * The cache key deliberately includes the adapter id and version. The same
 * prompt sent to a different provider, or to a bumped model, is a different
 * asset and must not be served from cache.
 */
export function makeCacheKey(adapterId: string, adapterVersion: string, request: unknown): string {
  return sha256(`${adapterId}@${adapterVersion}:${canonicalJson(request)}`);
}

/**
 * How many generations a draft would actually pay for.
 *
 * Two scenes asking for the identical clip are one job: `runAdapters` collapses
 * them into a single `PendingWork` with two claims, and the second is served
 * from the first. So counting raw requests over-prices any draft that repeats a
 * prompt — which mattered little while repeats were accidental, and matters a
 * great deal now that carrying a neighbour's footage across a text shot is how
 * those shots get a background at all.
 *
 * Adapters are one per kind within a run, so distinct canonical requests *are*
 * distinct cache keys; the count needs no adapter and no filesystem to be right.
 *
 * Deliberately blind to what is already on disk. This is a budget gate, and a
 * warm cache on one machine must not quietly raise the budget on another — the
 * number has to mean the same thing everywhere it is checked.
 */
export function distinctRequests(scenes: ReadonlyArray<{ generate: readonly unknown[] }>): number {
  const keys = new Set<string>();
  for (const scene of scenes) for (const request of scene.generate) keys.add(canonicalJson(request));
  return keys.size;
}

/* ─────────────── storage ─────────────── */

const sidecarPath = (assetId: string): string => fromRoot(CACHE_DIR, `${assetId}.json`);

export function cacheDir(): string {
  const dir = fromRoot(CACHE_DIR);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Absolute path a cached asset would occupy. */
export function cacheFilePath(assetId: string, ext: string): string {
  const clean = ext.startsWith('.') ? ext : `.${ext}`;
  return fromRoot(CACHE_DIR, `${assetId}${clean}`);
}

export function lookup(assetId: string): ResolvedAsset | null {
  const sidecar = sidecarPath(assetId);
  if (!existsSync(sidecar)) return null;

  let parsed: CacheSidecar;
  try {
    parsed = parseOrThrow(CacheSidecar, JSON.parse(readFileSync(sidecar, 'utf-8')), `cache sidecar ${assetId}`);
  } catch {
    // A corrupt sidecar is a cache miss, not a crash. Regenerating costs money
    // but a hard failure costs the whole run.
    return null;
  }

  const file = fromRoot(CACHE_DIR, parsed.file);
  if (!existsSync(file)) return null;

  return toResolvedAsset(parsed);
}

/**
 * Copies `sourceFile` into the cache, probes it, and writes the sidecar.
 * Returns the ResolvedAsset the pipeline will use from here on.
 */
export function store(args: {
  assetId: string;
  kind: ResolvedAsset['kind'];
  sourceFile: string;
  adapterId: string;
  adapterVersion: string;
}): ResolvedAsset {
  cacheDir();

  const ext = path.extname(args.sourceFile) || '.bin';
  const target = cacheFilePath(args.assetId, ext);

  if (path.resolve(args.sourceFile) !== path.resolve(target)) {
    copyFileSync(args.sourceFile, target);
  }

  // Probe the file in its final location: what the composer will reference is
  // what gets measured.
  const measured: ProbeResult = probe(target);

  const sidecar: CacheSidecar = {
    assetId: args.assetId,
    kind: args.kind,
    file: path.basename(target),
    adapterId: args.adapterId,
    adapterVersion: args.adapterVersion,
    createdAt: new Date().toISOString(),
    probe: measured,
  };
  writeFileSync(sidecarPath(args.assetId), `${JSON.stringify(sidecar, null, 2)}\n`, 'utf-8');

  return toResolvedAsset(sidecar);
}

function toResolvedAsset(sidecar: CacheSidecar): ResolvedAsset {
  const asset: ResolvedAsset = {
    assetId: sidecar.assetId,
    kind: sidecar.kind,
    // Relative and forward-slashed: headless Chrome loads the composition from
    // the project root, and a Windows absolute path is not a valid URL.
    path: toWebPath(path.join(CACHE_DIR, sidecar.file)),
    durationSec: sidecar.probe.durationSec,
    hasAudio: sidecar.probe.hasAudio,
  };
  if (sidecar.probe.width) asset.width = sidecar.probe.width;
  if (sidecar.probe.height) asset.height = sidecar.probe.height;
  return asset;
}

/** Cache statistics for the run report. */
export function cacheStats(): { entries: number } {
  const dir = fromRoot(CACHE_DIR);
  if (!existsSync(dir)) return { entries: 0 };
  return { entries: readdirSync(dir).filter(f => f.endsWith('.json')).length };
}
