/**
 * Timestamp → scene lookup — implementation plan §3 (`src/edit/locate.ts`).
 *
 * Reads the newest **resolved** storyboard, because absolute times only exist
 * there: `StoryboardDraft` deliberately has no seconds in it. The scene it
 * returns is then patched in the draft of the same version, which is why the two
 * files are written as a pair.
 *
 * The interval is **half-open**: `startSec <= t < startSec + durationSec`. A
 * timestamp landing exactly on a boundary belongs to the scene that is starting,
 * not to the one that just ended — the same convention the composer uses when it
 * places a clip, so "the frame I am looking at" and "the scene locate() returns"
 * are the same scene.
 *
 * Out of range is an error carrying the real total duration. Clamping to the last
 * scene would silently edit the outro when someone typed 4:07 instead of 0:07.
 */
import type { SceneResolved, StoryboardResolved } from '../schema/storyboard.js';
import { EditRefusedError, type EditTarget } from './types.js';

/* ─────────────── timestamps ─────────────── */

/**
 * `0:07`, `7`, `7.5`, `1:02.5`, `1:02:03.5`, `7s`, `7 sec`.
 *
 * Minutes and hours are plain integers; only the seconds field takes a decimal,
 * because `1:02.5` means "one minute two and a half seconds" and `1.5:02` means
 * nothing at all.
 */
const CLOCK = /^(?:(\d{1,3}):)?(\d{1,3}):(\d{1,2}(?:\.\d+)?)$/;
const PLAIN = /^(\d+(?:\.\d+)?)$/;

export class TimestampFormatError extends EditRefusedError {
  constructor(raw: string) {
    super(
      `"${raw}" is not a timestamp.\n` +
      '  Accepted: 0:07  ·  7  ·  7.5  ·  1:02.5  ·  1:02:03.5  ·  7s\n' +
      '  Seconds may have a decimal; minutes and hours may not.',
    );
    this.name = 'TimestampFormatError';
  }
}

export function parseTimestamp(raw: string): number {
  const text = raw.trim().replace(/\s*(?:s|sec|secs|secunde|seconds)$/i, '');
  if (text.length === 0) throw new TimestampFormatError(raw);

  const clock = CLOCK.exec(text);
  if (clock) {
    const hours = clock[1] ? Number(clock[1]) : 0;
    const minutes = Number(clock[2]);
    const seconds = Number(clock[3]);
    if (seconds >= 60) throw new TimestampFormatError(raw);
    // Minutes may only exceed 59 when they are the leading field.
    if (clock[1] && minutes >= 60) throw new TimestampFormatError(raw);
    return hours * 3600 + minutes * 60 + seconds;
  }

  const plain = PLAIN.exec(text);
  if (plain) return Number(plain[1]);

  throw new TimestampFormatError(raw);
}

/** `8.585` → `0:08.585`. Used in every message, so the units are never guessed. */
export function formatTimestamp(sec: number): string {
  const minutes = Math.floor(sec / 60);
  const seconds = sec - minutes * 60;
  const whole = Math.floor(seconds);
  const frac = seconds - whole;
  const fraction = frac > 1e-6 ? frac.toFixed(3).slice(1).replace(/0+$/, '') : '';
  return `${minutes}:${String(whole).padStart(2, '0')}${fraction}`;
}

/* ─────────────── lookup ─────────────── */

export interface Located {
  scene: SceneResolved;
  index: number;
  startSec: number;
  endSec: number;
  /** How the scene was addressed, for the run record. */
  via: 'timestamp' | 'scene';
}

export function locateScene(storyboard: StoryboardResolved, target: EditTarget): Located {
  if (target.kind === 'scene') {
    const index = storyboard.scenes.findIndex(s => s.id === target.sceneId);
    if (index < 0) {
      throw new EditRefusedError(
        `Scene "${target.sceneId}" is not in ${storyboard.runId} v${storyboard.version}.\n` +
        `  Scenes: ${storyboard.scenes.map(s => s.id).join(', ')}`,
      );
    }
    const scene = storyboard.scenes[index]!;
    return {
      scene,
      index,
      startSec: scene.startSec,
      endSec: scene.startSec + scene.durationSec,
      via: 'scene',
    };
  }

  const t = target.atSec;
  const total = storyboard.totalDurationSec;

  if (t < 0 || t >= total) {
    throw new EditRefusedError(
      `${formatTimestamp(t)} (${t}s) is outside ${storyboard.runId} v${storyboard.version}, ` +
      `which is ${total.toFixed(3)}s long.\n` +
      `  Valid range: 0 to ${formatTimestamp(total)} exclusive — ` +
      'the final frame belongs to the last scene, the end boundary belongs to nothing.',
    );
  }

  for (let i = 0; i < storyboard.scenes.length; i++) {
    const scene = storyboard.scenes[i]!;
    const start = scene.startSec;
    const end = start + scene.durationSec;
    // Half-open: a boundary belongs to the scene that starts there.
    if (t >= start && t < end) {
      return { scene, index: i, startSec: start, endSec: end, via: 'timestamp' };
    }
  }

  // Only reachable if the resolved storyboard has a hole in it, which retime
  // cannot produce — worth saying out loud rather than returning the last scene.
  throw new EditRefusedError(
    `${formatTimestamp(t)} falls in a gap between scenes of ${storyboard.runId} v${storyboard.version}. ` +
    'That should be impossible; the resolved storyboard is malformed.',
  );
}

/** One line per scene with its window. Printed on a refusal, so the fix is visible. */
export function formatTimeline(storyboard: StoryboardResolved): string[] {
  return storyboard.scenes.map(scene => {
    const end = scene.startSec + scene.durationSec;
    return (
      `  ${scene.id.padEnd(4)} ${scene.template.padEnd(14)} ` +
      `${formatTimestamp(scene.startSec).padStart(8)} → ${formatTimestamp(end).padStart(8)}`
    );
  });
}
