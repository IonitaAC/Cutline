/**
 * Downloading a finished generation into the cache.
 *
 * Every remote provider ends the same way: the task succeeds, you are handed a
 * URL that will not live long, and you have to get the bytes onto disk before
 * it expires. Runway's outputs expire in 24-48 hours, Kling clears results after
 * 30 days, Luma's are signed CDN links. The differences are all in the polling;
 * the ending is identical, and three copies of it would drift.
 *
 * **The `.part` rename is the point.** The runner hands `fetch` the asset's
 * final cache path, so a half-written file left there is not a failed download —
 * it is a permanent cache hit serving a truncated clip to every future run.
 * Writing to `<dest>.part` and renaming means the path either holds the whole
 * response or does not exist.
 */
import { createWriteStream, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import type { AssetKind, ResolvedAsset } from '../schema/storyboard.js';
import { probe } from '../media/probe.js';
import { fromRoot, toWebPath } from '../util/paths.js';

/** Shared HTTP deadline. The runner keeps its own, longer, per-job timeout. */
export const HTTP_TIMEOUT_MS = 60_000;

/**
 * Whether a retry could plausibly do better than the response that just came
 * back. Feeds `PollResult.retryable`, and is shared so seven adapters cannot
 * drift into seven opinions about what a 403 means.
 *
 * The split is "will the provider's answer change inside this run?", not
 * "was this our fault":
 *
 *   401, 403  the key was rejected. It is not going to be accepted in 200ms.
 *   402       the balance is spent. Retrying is the one thing that cannot help.
 *   400, 422  the request is malformed or invalid — a prompt over the limit, an
 *             unknown voice id. Deterministic, so all three attempts are
 *             identical.
 *   404       the endpoint or the job is not there.
 *
 * Everything else is treated as transient, deliberately including **429**: a
 * rate limit clears and an exhausted quota does not, the status alone cannot
 * tell them apart, and backing off is the right answer to that ambiguity. The
 * cost of guessing wrong is one call against two ceilings that already bound
 * it, where guessing wrong the other way loses an asset that would have
 * arrived.
 */
export function retryableStatus(status: number): boolean {
  return !(status === 400 || status === 401 || status === 402 || status === 403 || status === 404 || status === 422);
}

/**
 * Streams `url` to `destPath`, probes it, and returns what the pipeline uses.
 *
 * `provider` and `jobId` appear only in error messages — a download that fails
 * three layers down should still say whose it was.
 */
export async function downloadToAsset(args: {
  url: string;
  destPath: string;
  assetId: string;
  kind: AssetKind;
  provider: string;
  jobId: string;
  /** Appended to a download failure. Say here that the URL expires, if it does. */
  expiryNote?: string;
  /**
   * Sent with the download request.
   *
   * Most providers hand back a pre-signed URL that carries its own credential
   * in the query string, and sending an API key to their CDN would put a secret
   * somewhere it has no reason to go — so this defaults to nothing.
   *
   * Google is the exception: a Veo result is a `files/…:download` resource on
   * the Gemini API itself, and fetching it unauthenticated is a 403.
   */
  headers?: Record<string, string>;
}): Promise<ResolvedAsset> {
  const { url, destPath, assetId, kind, provider, jobId } = args;
  const note = args.expiryNote ? `\n${args.expiryNote}` : '';

  let response: Response;
  try {
    response = await globalThis.fetch(url, {
      headers: args.headers ?? {},
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(
      `${provider}: could not download the finished asset for ${jobId}: ${(error as Error).message}${note}`,
    );
  }
  if (!response.ok || !response.body) {
    throw new Error(
      `${provider}: downloading the finished asset for ${jobId} returned HTTP ${response.status}.${note}`,
    );
  }

  mkdirSync(path.dirname(destPath), { recursive: true });
  const partPath = `${destPath}.part`;
  try {
    await pipeline(
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      createWriteStream(partPath),
    );
    renameSync(partPath, destPath);
  } catch (error) {
    if (existsSync(partPath)) {
      try { unlinkSync(partPath); } catch { /* the download failure is the real error */ }
    }
    throw error;
  }

  // Probed in its final location, because what the composer will reference is
  // what gets measured. The requested duration never wins over this.
  const measured = probe(destPath);
  const asset: ResolvedAsset = {
    assetId,
    kind,
    path: toWebPath(path.relative(fromRoot(), destPath)),
    durationSec: measured.durationSec,
    hasAudio: measured.hasAudio,
  };
  if (measured.width) asset.width = measured.width;
  if (measured.height) asset.height = measured.height;
  return asset;
}
