import { StatPunchSlots } from '../../src/schema/storyboard.js';
import {
  defineTemplate,
  type MediaElement,
  type TemplateAnimate,
  type TemplateMedia,
  type TemplateRender,
} from '../../src/schema/template.js';
import { emphasisScale, tween } from '../../src/compose/gsap.js';
import { escapeHtml, px } from '../../src/util/html.js';

const media: TemplateMedia<StatPunchSlots> = (scene, _slots, ctx): MediaElement[] => {
  const bg = ctx.asset('footage');
  return bg ? [{ id: `${scene.id}-bg`, asset: bg }] : [];
};

const render: TemplateRender<StatPunchSlots> = (scene, slots, ctx, warnings) => {
  const { style, layout } = ctx;
  const fit = ctx.fitText(slots.headline, 'headline');
  if (fit.scaled) warnings.push(`${scene.id}: headline auto-fit to ${fit.fontPx}px`);

  const support = slots.support ? ctx.fitText(slots.support, 'support') : null;

  return `
<div class="sp" style="--safe-x:${px(layout.safeBox.x)};--safe-y:${px(layout.safeBox.y)};--stack-gap:${px(fit.fontPx * 0.09)}">
  <div class="sp__scrim"></div>
  <div class="sp__headline"
       style="font-size:${px(fit.fontPx)};font-weight:${style.type.weights.stat};letter-spacing:${style.type.tracking['stat'] ?? '0'}">${escapeHtml(slots.headline)}</div>
  ${support && slots.support
    ? `<div class="sp__support" style="font-size:${px(support.fontPx)};letter-spacing:0.14em">${escapeHtml(slots.support)}</div>`
    : ''}
</div>`.trim();
};

const animate: TemplateAnimate<StatPunchSlots> = (scene, slots, ctx) => {
  const k = emphasisScale(scene.emphasis);
  const out: string[] = [];

  // Punch in fast and hold. At 0.8-2.0s there is no room for a graceful entrance;
  // the whole point of this template is the hit.
  //
  // Tightened again under workbook item 16. `rapid-trailer` caps this template at
  // 1.4s and reads at 0.3s/word, so a four-word headline needs 1.09s of *reading*
  // — which the old 0.40s settle left no room for, and the shot failed
  // `text.min-on-screen` by 0.09s. The entrance is now 0.28s, so the same headline
  // fits. A stat punch that spends a third of itself arriving is not a punch.
  out.push(tween(
    ctx.sel('.sp__headline'),
    { opacity: 0, scale: 1 + 0.16 * k },
    { opacity: 1, scale: 1, duration: 0.20, ease: 'power4.out' },
    ctx.at(0),
  ));

  if (slots.support) {
    out.push(tween(ctx.sel('.sp__support'), { opacity: 0, y: 12 * k }, { opacity: 0.8, y: 0, duration: 0.20, ease: 'power2.out' }, ctx.at(0.08)));
  }
  return out.join('\n');
};

/**
 * Workbook item 16: hold time starts when the text stops moving.
 *
 * the support line rises at +0.08s over 0.20s (the headline pops first, at +0s over 0.20s),
 * so nothing here is readable before then. `legibilityFloorSec` adds this to
 * the shot floor; without it a fast profile can allocate a shot barely longer
 * than its own entrance animation and call the caption legible.
 *
 * Keep in step with `animate` above — this is the only number in the file that
 * describes the tweens rather than producing them.
 */
const TEXT_SETTLE_SEC = 0.28;

export const template = defineTemplate<StatPunchSlots>({
  slotSchema: StatPunchSlots,
  render,
  media,
  animate,
  textSettleSec: TEXT_SETTLE_SEC,
});
