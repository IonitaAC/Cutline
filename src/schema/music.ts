/**
 * Music bed manifest — implementation plan §7.
 *
 * Hand-annotated, deliberately. Eight to ten beds is enough for v1, roughly two
 * hours of work, and more accurate than aubio or librosa. A wrong downbeat
 * offset is worse than no beat grid at all: every cut lands consistently just
 * off the music, which reads as sloppy rather than as a choice.
 */
import { z } from 'zod';

export const MusicSection = z.object({
  name: z.string().min(1),
  /** Section start, seconds from the top of the track. */
  start: z.number().min(0),
  /** 0 = ambient, 1 = full. Drives the pacing energy factor in retime. */
  energy: z.number().min(0).max(1),
});
export type MusicSection = z.infer<typeof MusicSection>;

export const MusicBed = z.object({
  id: z.string().min(1),
  path: z.string().min(1),
  durationSec: z.number().positive(),
  bpm: z.number().positive(),
  /** Offset of the first downbeat. Everything on the grid derives from this. */
  downbeatOffsetMs: z.number(),
  timeSignature: z.number().int().positive().default(4),
  sections: z.array(MusicSection).min(1),
  /** Accent points worth landing a cut or an SFX on. */
  hits: z.array(z.number().min(0)).default([]),
  endBehavior: z.enum(['resolve', 'fade', 'hard-stop']),
  license: z.string().default(''),
}).superRefine((bed, ctx) => {
  const first = bed.sections[0];
  if (first && first.start > 0) {
    ctx.addIssue({ code: 'custom', path: ['sections'], message: `${bed.id}: first section must start at 0` });
  }
  for (let i = 1; i < bed.sections.length; i++) {
    const prev = bed.sections[i - 1];
    const cur = bed.sections[i];
    if (prev && cur && cur.start <= prev.start) {
      ctx.addIssue({ code: 'custom', path: ['sections', i], message: `${bed.id}: sections must be in ascending order` });
    }
  }
});
export type MusicBed = z.infer<typeof MusicBed>;

/* ─────────────── grid ─────────────── */

export const secondsPerBeat = (bed: MusicBed): number => 60 / bed.bpm;

/** beat(n) = downbeatOffsetMs/1000 + n * 60/bpm (plan §7). */
export const beatTime = (bed: MusicBed, n: number): number =>
  bed.downbeatOffsetMs / 1000 + n * secondsPerBeat(bed);

/**
 * Grid spacing for a quantisation target.
 *
 * Whole beats get twitchy above 120 BPM (plan §7), which is why half-bar is the
 * usual answer for cuts: it is slow enough to feel deliberate and fast enough
 * that a shot rarely has to move far to reach it.
 */
export function gridInterval(bed: MusicBed, quantizeTo: 'beat' | 'half-bar' | 'bar' | 'none'): number | null {
  const beat = secondsPerBeat(bed);
  switch (quantizeTo) {
    case 'beat': return beat;
    case 'half-bar': return (beat * bed.timeSignature) / 2;
    case 'bar': return beat * bed.timeSignature;
    case 'none': return null;
  }
}

/** Nearest grid time to `t`, and how far it is. */
export function nearestGridTime(
  bed: MusicBed,
  quantizeTo: 'beat' | 'half-bar' | 'bar' | 'none',
  t: number,
): { time: number; deltaSec: number } | null {
  const interval = gridInterval(bed, quantizeTo);
  if (interval === null || interval <= 0) return null;

  const origin = bed.downbeatOffsetMs / 1000;
  const index = Math.round((t - origin) / interval);
  const time = origin + index * interval;
  return { time, deltaSec: time - t };
}

/** Energy of the section covering `t`. Sections are ordered and cover the track. */
export function energyAtTime(bed: MusicBed, t: number): number {
  let energy = bed.sections[0]?.energy ?? 0.5;
  for (const section of bed.sections) {
    if (t >= section.start) energy = section.energy;
    else break;
  }
  return energy;
}

/** Section boundary times, used by the transition table's `whenBoundary` rows. */
export function sectionBoundaries(bed: MusicBed): number[] {
  return bed.sections.map(s => s.start).filter(s => s > 0);
}

/** True when `t` sits within `toleranceSec` of a section boundary or a hit. */
export function isBoundary(bed: MusicBed, t: number, toleranceSec: number): boolean {
  const marks = [...sectionBoundaries(bed), ...bed.hits];
  return marks.some(m => Math.abs(m - t) <= toleranceSec);
}
