import { OutroCtaSlots } from '../../src/schema/storyboard.js';
import {
  defineTemplate,
  type TemplateAnimate,
  type TemplateRender,
} from '../../src/schema/template.js';
import { emphasisScale, tween } from '../../src/compose/gsap.js';
import { escapeHtml, px } from '../../src/util/html.js';

const render: TemplateRender<OutroCtaSlots> = (_scene, slots, ctx) => {
  const { style, layout } = ctx;
  const cta = ctx.fitText(slots.cta, 'cta');
  const tagline = slots.tagline ? ctx.fitText(slots.tagline, 'tagline') : null;

  // The brand mark is drawn from the style profile rather than sourced as an
  // asset: this scene must render identically on every run, with no generation
  // step and nothing to cache. assets/brand/ replaces it once a real logo lands.
  return `
<div class="oc" style="--safe-x:${px(layout.safeBox.x)};--safe-y:${px(layout.safeBox.y)};--stack-gap:${px(cta.fontPx * 0.34)}">
  <div class="oc__mark"><div class="oc__mark-inner"></div></div>
  ${tagline && slots.tagline
    ? `<div class="oc__tagline" style="font-size:${px(tagline.fontPx)};font-weight:${style.type.weights.subtitle}">${escapeHtml(slots.tagline)}</div>`
    : ''}
  <div class="oc__cta" style="font-size:${px(cta.fontPx)};font-weight:${style.type.weights.title}">${escapeHtml(slots.cta)}</div>
</div>`.trim();
};

const animate: TemplateAnimate<OutroCtaSlots> = (scene, slots, ctx) => {
  const k = emphasisScale(scene.emphasis);
  const out: string[] = [];

  /*
   * Halved under workbook item 16, with title-card and stat-punch.
   *
   * Once the entrance stopped being free — hold time starts when the text
   * stops moving — these timings priced themselves out. The allocator wants
   * proof shots of 0.6-1.2s and this template took 0.63s to settle: the
   * entrance was half the shot. Measured across the eval set, the settle term
   * alone pushed a 120s target to 128.8s and a 60s target to 67.1s, because
   * every text shot went floor-bound and `fitToTarget` had nothing left to
   * compress. With these timings both land exactly on target.
   *
   * Still slower than the workbook's own reference for an entrance, which is
   * eight frames.
   */
  out.push(tween(ctx.sel('.oc__mark'), { opacity: 0, scale: 0.72 }, { opacity: 1, scale: 1, duration: 0.28, ease: 'back.out(1.4)' }, ctx.at(0.05)));
  if (slots.tagline) {
    out.push(tween(ctx.sel('.oc__tagline'), { opacity: 0, y: 18 * k }, { opacity: 0.78, y: 0, duration: 0.24, ease: 'power2.out' }, ctx.at(0.18)));
  }
  out.push(tween(ctx.sel('.oc__cta'), { opacity: 0, y: 22 * k }, { opacity: 1, y: 0, duration: 0.24, ease: 'power3.out' }, ctx.at(0.26)));
  return out.join('\n');
};

/**
 * Workbook item 16: hold time starts when the text stops moving.
 *
 * the CTA line rises at +0.26s over 0.24s (the mark and tagline land earlier),
 * so nothing here is readable before then. `legibilityFloorSec` adds this to
 * the shot floor; without it a fast profile can allocate a shot barely longer
 * than its own entrance animation and call the caption legible.
 *
 * Keep in step with `animate` above — this is the only number in the file that
 * describes the tweens rather than producing them.
 */
const TEXT_SETTLE_SEC = 0.50;

export const template = defineTemplate<OutroCtaSlots>({
  slotSchema: OutroCtaSlots,
  render,
  animate,
  textSettleSec: TEXT_SETTLE_SEC,
});
