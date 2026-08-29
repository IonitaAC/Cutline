/**
 * What an edit costs, computed before anything is generated.
 *
 * Plan §11 rule 2, stated as the reason the cache is content-addressed at all:
 * *"Editing scene 4's caption must not regenerate scenes 1 to 3. Without this,
 * every iteration costs money and ten minutes."* This file is where that claim
 * stops being architecture and becomes a number printed before a confirmation
 * prompt.
 *
 * The computation is the cache's own: run every generation request in the old
 * draft and in the new draft through `Adapter.cacheKey()` and compare the two key
 * sets. It is not an estimate of the invalidation — it *is* the invalidation,
 * because that key is what the runner will look up.
 *
 * Expected results, and worth knowing before reading a report:
 *   - `set-text`, `set-weight`, `set-emphasis`  →  0 keys. Copy and timing are
 *     not part of any generation request.
 *   - `set-vo`, `set-footage-prompt`            →  exactly 1 key.
 */
import type {
  GenerationRequest,
  SceneDraft,
  StoryboardDraft,
} from '../schema/storyboard.js';
import type { AdapterSet } from '../adapters/types.js';
import { lookup } from '../adapters/cache.js';

export interface KeyedRequest {
  cacheKey: string;
  sceneId: string;
  index: number;
  kind: GenerationRequest['kind'];
  credits: number;
  /** True when the content-addressed cache already holds this asset. */
  cached: boolean;
}

export interface CacheImpact {
  /** Requests in the new draft whose key is not in the old draft's key set. */
  invalidated: KeyedRequest[];
  /** Requests the old draft referenced and the new one does not. Files are kept. */
  orphaned: KeyedRequest[];
  /** Keys common to both drafts. These are the cache hits the edit relies on. */
  unchanged: number;
  /** Credits the runner would spend: invalidated keys that are not already cached. */
  credits: number;
  /** Invalidated keys already in the cache — no spend, e.g. after a revert. */
  alreadyCached: number;
}

function keyedRequests(draft: StoryboardDraft, adapters: AdapterSet): KeyedRequest[] {
  const out: KeyedRequest[] = [];
  for (const scene of draft.scenes as SceneDraft[]) {
    const requests: GenerationRequest[] = scene.generate;
    requests.forEach((request, index) => {
      const adapter = adapters[request.kind];
      if (!adapter) return;
      const cacheKey = adapter.cacheKey(request);
      out.push({
        cacheKey,
        sceneId: scene.id,
        index,
        kind: request.kind,
        credits: adapter.estimateCost(request).credits,
        cached: lookup(cacheKey) !== null,
      });
    });
  }
  return out;
}

export function cacheImpact(
  oldDraft: StoryboardDraft,
  newDraft: StoryboardDraft,
  adapters: AdapterSet,
): CacheImpact {
  const before = keyedRequests(oldDraft, adapters);
  const after = keyedRequests(newDraft, adapters);

  const beforeKeys = new Set(before.map(r => r.cacheKey));
  const afterKeys = new Set(after.map(r => r.cacheKey));

  const invalidated = after.filter(r => !beforeKeys.has(r.cacheKey));
  const orphaned = before.filter(r => !afterKeys.has(r.cacheKey));

  const credits = invalidated.filter(r => !r.cached).reduce((sum, r) => sum + r.credits, 0);

  return {
    invalidated,
    orphaned,
    unchanged: after.filter(r => beforeKeys.has(r.cacheKey)).length,
    credits,
    alreadyCached: invalidated.filter(r => r.cached).length,
  };
}

export function formatCacheImpact(impact: CacheImpact): string[] {
  const lines: string[] = [];
  const spendable = impact.invalidated.filter(r => !r.cached);

  lines.push(
    `cache      ${impact.invalidated.length} key(s) invalidated · ${impact.unchanged} unchanged · ` +
    `${impact.orphaned.length} orphaned`,
  );
  lines.push(
    `cost       ${spendable.length} generation(s), ${impact.credits} credit(s)` +
    (impact.alreadyCached > 0
      ? ` · ${impact.alreadyCached} invalidated key(s) already in the cache, so no spend`
      : ''),
  );

  for (const request of impact.invalidated) {
    lines.push(
      `  → ${request.sceneId} generate[${request.index}] ${request.kind} ` +
      `${request.cacheKey.slice(0, 12)}… ${request.cached ? '(cached)' : `${request.credits} credit(s)`}`,
    );
  }
  for (const request of impact.orphaned) {
    lines.push(
      `  ← ${request.sceneId} generate[${request.index}] ${request.kind} ` +
      `${request.cacheKey.slice(0, 12)}… no longer referenced (file kept, so undo is free)`,
    );
  }

  return lines;
}
