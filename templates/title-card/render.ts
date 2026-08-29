import {
  TitleCardSlots,
  type SceneResolved,
} from '../../src/schema/storyboard.js';
import {
  defineTemplate,
  type MediaElement,
  type RenderContext,
  type TemplateAnimate,
  type TemplateMedia,
  type TemplateRender,
} from '../../src/schema/template.js';
import { emphasisScale, tween } from '../../src/compose/gsap.js';
import { escapeHtml, px } from '../../src/util/html.js';

const media: TemplateMedia<TitleCardSlots> = (scene, _slots, ctx): MediaElement[] => {
  const bg = ctx.asset('footage');
  return bg ? [{ id: `${scene.id}-bg`, asset: bg }] : [];
};

const render: TemplateRender<TitleCardSlots> = (scene, slots, ctx, warnings) => {
  const { style, layout } = ctx;
  const bg = ctx.asset('footage');

  const title = ctx.fitText(slots.title, 'title');
  if (title.scaled) warnings.push(`${scene.id}: title auto-fit to ${title.fontPx}px (${title.lines} lines)`);
  if (title.overflow) warnings.push(`${scene.id}: title still overflows at minimum size`);

  const kicker = slots.kicker ? ctx.fitText(slots.kicker, 'kicker') : null;
  const subtitle = slots.subtitle ? ctx.fitText(slots.subtitle, 'subtitle') : null;

  return `
<div class="tc" style="--safe-x:${px(layout.safeBox.x)};--safe-y:${px(layout.safeBox.y)};--stack-gap:${px(title.fontPx * 0.28)}">
  <div class="tc__scrim"></div>
  <div class="tc__stack">
    ${kicker && slots.kicker
      ? `<div class="tc__kicker" style="font-size:${px(kicker.fontPx)};letter-spacing:0.18em">${escapeHtml(slots.kicker)}</div>`
      : ''}
    <div class="tc__rule"></div>
    <div class="tc__title" style="font-size:${px(title.fontPx)};font-weight:${style.type.weights.title};letter-spacing:${style.type.tracking['title'] ?? '0'}">${escapeHtml(slots.title)}</div>
    ${subtitle && slots.subtitle
      ? `<div class="tc__subtitle" style="font-size:${px(subtitle.fontPx)};font-weight:${style.type.weights.subtitle}">${escapeHtml(slots.subtitle)}</div>`
      : ''}
  </div>
</div>`.trim();
};

const animate: TemplateAnimate<TitleCardSlots> = (scene, slots, ctx) => {
  const k = emphasisScale(scene.emphasis);
  const out: string[] = [];

  /*
   * Tightened once item 16 made the cost of a slow entrance visible.
   *
   * The choreography is unchanged — kicker, rule, title, subtitle, in that order
   * with the same eases — but the staggers and durations are roughly a third
   * shorter. The old timings settled the last line at 0.92s, and since animation
   * time no longer counts as read time that came straight off the shot's usable
   * length: `title-card` grew to 3.42s on `hype-trailer` and blew its 3.0s
   * `hookMustLandBySec`. On `rapid-trailer`, whose hook budget is 1.5s, a 0.92s
   * assembly was 61% of the entire hook.
   *
   * A title card *is* the hook, and the workbook's own model for an entrance is
   * eight frames. 0.92s was never right for one; it only looked free while the
   * shot was being charged for it anyway.
   */
  if (slots.kicker) {
    out.push(tween(ctx.sel('.tc__kicker'), { opacity: 0, y: 12 * k }, { opacity: 0.72, y: 0, duration: 0.30, ease: 'power2.out' }, ctx.at(0.06)));
  }
  out.push(tween(ctx.sel('.tc__rule'), { scaleX: 0, opacity: 0 }, { scaleX: 1, opacity: 0.9, duration: 0.32, ease: 'power3.out' }, ctx.at(0.12)));
  out.push(tween(ctx.sel('.tc__title'), { opacity: 0, y: 28 * k }, { opacity: 1, y: 0, duration: 0.36, ease: 'power3.out' }, ctx.at(0.15)));

  if (slots.subtitle) {
    out.push(tween(ctx.sel('.tc__subtitle'), { opacity: 0, y: 16 * k }, { opacity: 0.82, y: 0, duration: 0.30, ease: 'power2.out' }, ctx.at(0.25)));
  }
  /*
   * The push waited for a background that never came, and would have collided
   * with the transition the moment one did.
   *
   * `slowPush` writes `scale` to `#<scene>-bg`, and `transitionTween` writes
   * `scale` to `[data-scene="<id>"]` for `zoom-through` — which matches the
   * hoisted video too, and which is in this template's own
   * `allowedTransitionsIn`. Two tweens on one property at one time is the defect
   * `split-focus` hit on `push-left` and `transitionWrites` was added to answer;
   * this is the second caller. Asking about the property rather than naming the
   * transition is what keeps a future directional transition from reintroducing it.
   */
  if (ctx.asset('footage') && !ctx.transitionWrites('scale')) {
    out.push(slowPush(ctx, scene));
  }
  return out.join('\n');
};

/** Slow push on the background plate. Constant framing reads as a still. */
function slowPush(ctx: RenderContext, scene: SceneResolved): string {
  return tween(
    `#${scene.id}-bg`,
    { scale: 1.0 },
    { scale: 1.06, duration: scene.durationSec, ease: 'none' },
    ctx.at(0),
  );
}

/**
 * Workbook item 16: hold time starts when the text stops moving.
 *
 * the subtitle rises at +0.25s over 0.30s (the title lands at +0.51s),
 * so nothing here is readable before then. `legibilityFloorSec` adds this to
 * the shot floor; without it a fast profile can allocate a shot barely longer
 * than its own entrance animation and call the caption legible.
 *
 * Keep in step with `animate` above — this is the only number in the file that
 * describes the tweens rather than producing them.
 */
const TEXT_SETTLE_SEC = 0.55;

export const template = defineTemplate<TitleCardSlots>({
  slotSchema: TitleCardSlots,
  render,
  media,
  animate,
  textSettleSec: TEXT_SETTLE_SEC,
});
