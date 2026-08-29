/**
 * Seeded PRNG.
 *
 * The mock adapters have to lie — return durations that differ from what was
 * requested, and fail some of the time (plan §11). But a mock that lies
 * *randomly* makes the whole pipeline irreproducible: the same storyboard would
 * land on a different cut every run, and golden frames become impossible.
 *
 * So the mocks lie deterministically. The seed is derived from the request's
 * cache key, which means a given request always gets the same "random" duration
 * and the same success or failure — while different requests still get a
 * realistic spread. Re-running a failed job re-fails, exactly like a real
 * provider outage would until something changes.
 */

/** FNV-1a. Small, fast, good enough to spread a hex digest into a 32-bit seed. */
export function hashToSeed(value: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export interface Rng {
  /** Uniform in [0, 1). */
  next(): number;
  /** Uniform in [min, max). */
  range(min: number, max: number): number;
  /** True with probability p. */
  chance(p: number): boolean;
}

/** mulberry32 — 32-bit state, well-distributed, trivially reproducible. */
export function makeRng(seed: number | string): Rng {
  let state = (typeof seed === 'string' ? hashToSeed(seed) : seed) >>> 0;

  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  return {
    next,
    range: (min, max) => min + next() * (max - min),
    chance: p => next() < p,
  };
}
