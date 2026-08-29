/**
 * GSAP statement emitters.
 *
 * Plan §9, hard rule for every template, no exceptions: everything must be
 * seekable. That means:
 *   - no requestAnimationFrame, no wall-clock CSS animation, no setTimeout
 *   - every tween positioned at an ABSOLUTE second on the single root timeline
 *   - `fromTo`, never `from`
 *
 * `from()` records the element's *current* state when the tween first renders,
 * so seeking backwards past it and forwards again yields a different result
 * than a linear play-through. It looks fine in preview and wrong in the render,
 * which is the worst failure mode there is. `fromTo` states both ends
 * explicitly and is idempotent under seeking.
 *
 * `immediateRender: false` is forced on every tween: with it left at the
 * default, every `fromTo` would stamp its from-state at timeline position 0,
 * and two templates touching the same property would fight over initial state.
 */
import type { Emphasis } from '../schema/storyboard.js';
import { sec } from '../util/html.js';

export type Vars = Record<string, unknown>;

export function tween(sel: string, from: Vars, to: Vars, at: number): string {
  const toVars = { ...to, immediateRender: false };
  return `tl.fromTo(${JSON.stringify(sel)}, ${JSON.stringify(from)}, ${JSON.stringify(toVars)}, ${sec(at)});`;
}

export function to(sel: string, vars: Vars, at: number): string {
  return `tl.to(${JSON.stringify(sel)}, ${JSON.stringify(vars)}, ${sec(at)});`;
}

export function set(sel: string, vars: Vars, at: number): string {
  return `tl.set(${JSON.stringify(sel)}, ${JSON.stringify(vars)}, ${sec(at)});`;
}

/**
 * An exit tween plus its hard kill.
 *
 * `hyperframes lint` rule `gsap_exit_missing_hard_kill`: an exit that finishes
 * on a clip boundary can leave stale visibility state when the timeline is
 * seeked to a frame rather than played into it — the exact preview-vs-render
 * split this module exists to prevent. The trailing `tl.set` pins the resting
 * state so any seek past the exit lands on it.
 *
 * `to.duration` is required. The kill defaults to the end of the fade, but pass
 * `killAt` to pin it to the clip's end boundary instead — the rule fires on the
 * boundary, and a kill a few frames early does not satisfy it.
 */
export function exitTween(
  sel: string,
  from: Vars,
  to: Vars & { duration: number },
  at: number,
  resting: Vars = { opacity: 0 },
  killAt?: number,
): string {
  return `${tween(sel, from, to, at)}\n${set(sel, resting, killAt ?? at + to.duration)}`;
}

/**
 * Motion intensity multiplier. `emphasis` maps to transition strength and grade
 * intensity, never to seconds (plan §4) — so it scales travel distance and
 * overshoot here, not duration.
 */
/**
 * Which properties the incoming-transition tween writes, per transition type.
 *
 * **Must stay in step with `transitionTween` in `src/compose/composer.ts`.** It
 * exists because that tween targets `[data-scene="<id>"]`, which since the media
 * hoist matches the clip *and* every video belonging to it — so a template that
 * animates one of its own hoisted videos can end up writing the same property to
 * the same element at the same absolute time as the transition does.
 *
 * That is not hypothetical: `split-focus` slides its two panels in with
 * `xPercent`, and on a `push-left` transition `transitionTween` writes
 * `xPercent` to those very elements. Two tweens, one property, one element,
 * identical start — the result depends on GSAP's internal ordering, which is
 * exactly the kind of thing that renders differently when a timeline is seeked
 * rather than played.
 *
 * A template asks this instead of hardcoding a transition name, so adding a
 * transition that writes a transform does not silently reintroduce the clash.
 */
export const TRANSITION_PROPERTIES: Record<string, readonly string[]> = {
  cut: [],
  fade: ['opacity'],
  'push-left': ['xPercent'],
  'blur-cross': ['opacity', 'filter'],
  'zoom-through': ['opacity', 'scale'],
  // Targets its own `.clip__flash` overlay, never the clip or its media.
  'flash-white': [],
};

/** True when the incoming transition already animates `property` on this clip's elements. */
export function transitionWrites(transitionType: string, property: string): boolean {
  return (TRANSITION_PROPERTIES[transitionType] ?? []).includes(property);
}

export function emphasisScale(emphasis: Emphasis): number {
  switch (emphasis) {
    case 'low': return 0.7;
    case 'high': return 1.35;
    default: return 1.0;
  }
}
