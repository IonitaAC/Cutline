import { BrollCaptionSlots } from '../../src/schema/storyboard.js';
import {
  defineTemplate,
  type MediaElement,
  type TemplateAnimate,
  type TemplateMedia,
  type TemplateRender,
} from '../../src/schema/template.js';
import { emphasisScale, exitTween, tween } from '../../src/compose/gsap.js';
import { escapeHtml, px } from '../../src/util/html.js';

const media: TemplateMedia<BrollCaptionSlots> = (scene, _slots, ctx): MediaElement[] => {
  const footage = ctx.asset('footage');
  return footage ? [{ id: `${scene.id}-bg`, asset: footage }] : [];
};

const render: TemplateRender<BrollCaptionSlots> = (scene, slots, ctx, warnings) => {
  const { style, layout } = ctx;
  const footage = ctx.asset('footage');

  const anchor = slots.captionPosition;
  const caption = slots.caption ? ctx.fitText(slots.caption, 'caption') : null;
  if (caption?.overflow) {
    warnings.push(`${scene.id}: caption still overflows ${anchor} at minimum size`);
  }

  return `
<div class="bc" style="--safe-x:${px(layout.safeBox.x)};--safe-y:${px(layout.safeBox.y)}">
  ${footage ? '' : ctx.missingAssetPlate('footage', scene.id)}
  <div class="bc__scrim"></div>
  ${caption && slots.caption
    ? `<div class="bc__caption bc__caption--${anchor}" style="font-size:${px(caption.fontPx)};font-weight:${style.type.weights.caption}">${escapeHtml(slots.caption)}</div>`
    : ''}
</div>`.trim();
};

const animate: TemplateAnimate<BrollCaptionSlots> = (scene, slots, ctx) => {
  const k = emphasisScale(scene.emphasis);
  const out: string[] = [];

  if (ctx.asset('footage')) {
    // A slow push across the whole shot. `shot.max-static` (plan §10) flags a
    // long shot with no motion, and this is the cheapest way to answer it.
    const drift = 1 + 0.05 * k;
    out.push(tween(`#${scene.id}-bg`, { scale: 1 }, { scale: drift, duration: scene.durationSec, ease: 'none' }, ctx.at(0)));
  }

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
  if (slots.caption) {
    const selector = ctx.sel('.bc__caption');
    const isCentered = slots.captionPosition === 'center';
    // Centered captions are transform-positioned, so animate opacity only —
    // tweening y would fight the translate that centers them.
    const from = isCentered ? { opacity: 0 } : { opacity: 0, y: 22 * k };
    const to = isCentered
      ? { opacity: 1, duration: 0.24, ease: 'power2.out' }
      : { opacity: 1, y: 0, duration: 0.24, ease: 'power3.out' };
    out.push(tween(selector, from, to, ctx.at(0.08)));
    out.push(exitTween(
      selector,
      { opacity: 1 },
      { opacity: 0, duration: 0.3, ease: 'power2.in' },
      ctx.at(Math.max(0.5, scene.durationSec - 0.35)),
      { opacity: 0 },
      // Pin the kill to the clip boundary: the caption is meant to be gone for
      // the rest of the scene, and this is where a seek can land on stale state.
      ctx.at(scene.durationSec),
    ));
  }
  return out.join('\n');
};

/**
 * Workbook item 16: hold time starts when the text stops moving.
 *
 * the caption fades/rises at +0.08s over 0.24s,
 * so nothing here is readable before then. `legibilityFloorSec` adds this to
 * the shot floor; without it a fast profile can allocate a shot barely longer
 * than its own entrance animation and call the caption legible.
 *
 * Keep in step with `animate` above — this is the only number in the file that
 * describes the tweens rather than producing them.
 */
const TEXT_SETTLE_SEC = 0.32;

export const template = defineTemplate<BrollCaptionSlots>({
  slotSchema: BrollCaptionSlots,
  render,
  media,
  animate,
  textSettleSec: TEXT_SETTLE_SEC,
});
