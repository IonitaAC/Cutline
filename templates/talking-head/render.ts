import { TalkingHeadSlots } from '../../src/schema/storyboard.js';
import {
  defineTemplate,
  type MediaElement,
  type TemplateAnimate,
  type TemplateMedia,
  type TemplateRender,
} from '../../src/schema/template.js';
import { emphasisScale, exitTween, tween } from '../../src/compose/gsap.js';
import { escapeHtml, px, sec } from '../../src/util/html.js';

const media: TemplateMedia<TalkingHeadSlots> = (scene, _slots, ctx): MediaElement[] => {
  const avatar = ctx.asset('avatar');
  return avatar ? [{ id: `${scene.id}-avatar`, asset: avatar }] : [];
};

const render: TemplateRender<TalkingHeadSlots> = (scene, slots, ctx, warnings) => {
  const { style, layout } = ctx;
  const avatar = ctx.asset('avatar');

  // Missing *required* assets are reported centrally by the composer from the
  // manifest's `requires`. Templates only warn about their own concerns.
  if (slots.showCaptions && scene.captions.length === 0) {
    warnings.push(`${scene.id}: showCaptions is true but no captions were resolved (VO caption split lands in Phase 2)`);
  }

  const name = slots.lowerThirdName ? ctx.fitText(slots.lowerThirdName, 'lowerThirdName') : null;
  const role = slots.lowerThirdRole ? ctx.fitText(slots.lowerThirdRole, 'lowerThirdRole') : null;
  const hasLowerThird = Boolean(name ?? role);

  const captions = slots.showCaptions
    ? scene.captions
        .map((caption, i) => {
          const fit = ctx.fitText(caption.text, 'caption');
          return `<div class="th__caption" data-caption-index="${i}" style="font-size:${px(fit.fontPx)};font-weight:${style.type.weights.caption};opacity:0">${escapeHtml(caption.text)}</div>`;
        })
        .join('\n      ')
    : '';

  return `
<div class="th" style="--safe-x:${px(layout.safeBox.x)};--safe-y:${px(layout.safeBox.y)}">
  ${avatar ? '' : ctx.missingAssetPlate('avatar', scene.id)}
  <div class="th__scrim"></div>
  ${hasLowerThird
    ? `<div class="th__lower-third">
    ${name && slots.lowerThirdName ? `<div class="th__name" style="font-size:${px(name.fontPx)};font-weight:${style.type.weights.title}">${escapeHtml(slots.lowerThirdName)}</div>` : ''}
    ${role && slots.lowerThirdRole ? `<div class="th__role" style="font-size:${px(role.fontPx)};letter-spacing:0.12em">${escapeHtml(slots.lowerThirdRole)}</div>` : ''}
  </div>`
    : ''}
  ${captions ? `<div class="th__captions">\n      ${captions}\n  </div>` : ''}
</div>`.trim();
};

const animate: TemplateAnimate<TalkingHeadSlots> = (scene, slots, ctx) => {
  const k = emphasisScale(scene.emphasis);
  const out: string[] = [];
  const hasLowerThird = Boolean(slots.lowerThirdName ?? slots.lowerThirdRole);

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
  if (hasLowerThird) {
    // Lower third lands early and leaves before the cut, never sitting for the
    // whole shot. Held cards are what make a video look like a slideshow.
    const inAt = ctx.at(0.24);
    const holdSec = Math.min(4.0, Math.max(1.6, scene.durationSec - 1.6));
    out.push(tween(ctx.sel('.th__lower-third'), { opacity: 0, x: -40 * k }, { opacity: 1, x: 0, duration: 0.30, ease: 'power3.out' }, inAt));
    out.push(exitTween(
      ctx.sel('.th__lower-third'),
      { opacity: 1, x: 0 },
      { opacity: 0, x: -24 * k, duration: 0.4, ease: 'power2.in' },
      inAt + holdSec,
      { opacity: 0, x: -24 * k },
    ));
  }

  // Each caption owns its own window on the root timeline, so scrubbing to any
  // frame shows exactly the caption that belongs there.
  scene.captions.forEach((caption, i) => {
    const selector = `${ctx.sel('.th__caption')}[data-caption-index="${i}"]`;
    const start = ctx.at(caption.startSec);
    out.push(tween(selector, { opacity: 0, y: 14 }, { opacity: 1, y: 0, duration: 0.22, ease: 'power2.out' }, start));
    out.push(exitTween(
      selector,
      { opacity: 1 },
      { opacity: 0, duration: 0.18, ease: 'power2.in' },
      start + Math.max(0.2, caption.durationSec - 0.18),
    ));
  });

  if (ctx.asset('avatar')) {
    out.push(`/* ${scene.id}: avatar plays for ${sec(scene.durationSec)}s, driven by the frame adapter */`);
  }
  return out.join('\n');
};

/**
 * Workbook item 16: hold time starts when the text stops moving.
 *
 * the lower third slides in at +0.24s over 0.30s,
 * so nothing here is readable before then. `legibilityFloorSec` adds this to
 * the shot floor; without it a fast profile can allocate a shot barely longer
 * than its own entrance animation and call the caption legible.
 *
 * Keep in step with `animate` above — this is the only number in the file that
 * describes the tweens rather than producing them.
 */
const TEXT_SETTLE_SEC = 0.54;

export const template = defineTemplate<TalkingHeadSlots>({
  slotSchema: TalkingHeadSlots,
  render,
  media,
  animate,
  textSettleSec: TEXT_SETTLE_SEC,
});
