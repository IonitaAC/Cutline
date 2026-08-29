import { SplitFocusSlots } from '../../src/schema/storyboard.js';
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

interface SplitGeometry {
  /** `grid-template-columns` in landscape, `grid-template-rows` in portrait. */
  tracks: string;
  /** Where the two panes meet, along whichever axis the split runs. */
  seam: number;
  avatarFirst: boolean;
  portrait: boolean;
}

/**
 * Track sizes for the overlay, and the pixel seam the hoisted media needs.
 *
 * **The split follows the frame, not the compass.** A 60-40 side-by-side is the
 * whole point of this template in landscape: a face, and the thing the face is
 * talking about, held in one frame. Applied unchanged to 1080x1920 it becomes
 * two 540px columns of a 1920-tall frame — two slivers — which is the single
 * worst-looking thing a portrait render used to produce, and the reason 9:16 was
 * disabled rather than merely unfinished.
 *
 * So in portrait the same share splits top-and-bottom instead, and
 * `avatarSide: 'left'` reads as "avatar first", which is above. The slot keeps
 * its name because it is the planner's word for the same editorial decision —
 * which of the two gets the dominant position — and renaming it would change
 * every draft on disk for a rendering detail.
 */
function splitGeometry(
  slots: SplitFocusSlots,
  frame: { width: number; height: number },
): SplitGeometry {
  const portrait = frame.height > frame.width;
  const avatarFirst = slots.avatarSide === 'left';
  const avatarFr = slots.layout === '60-40' ? 60 : 50;
  const visualFr = 100 - avatarFr;
  const tracks = avatarFirst ? `${avatarFr}fr ${visualFr}fr` : `${visualFr}fr ${avatarFr}fr`;
  const firstShare = avatarFirst ? avatarFr : visualFr;
  const along = portrait ? frame.height : frame.width;
  return { tracks, seam: (along * firstShare) / 100, avatarFirst, portrait };
}

/**
 * This template is the reason `media()` carries a `style`.
 *
 * The overlay lays its panes out with CSS grid, but the videos cannot live
 * inside it — media nested in a timed element renders frozen. So the panes
 * become empty containers and the videos are positioned explicitly from the
 * same geometry the grid uses, which keeps the two in agreement.
 */
const media: TemplateMedia<SplitFocusSlots> = (scene, slots, ctx): MediaElement[] => {
  const avatar = ctx.asset('avatar');
  const visual = ctx.asset('footage');
  const geo = splitGeometry(slots, ctx.frame);
  const { width, height } = ctx.frame;

  // The two boxes tile the frame along the split axis: side by side in
  // landscape, stacked in portrait. `first` is whichever pane the geometry put
  // at the origin, so the slot's meaning survives the orientation change.
  const first = geo.portrait
    ? `inset:auto;left:0px;top:0px;width:${px(width)};height:${px(geo.seam)}`
    : `inset:auto;left:0px;top:0px;width:${px(geo.seam)};height:${px(height)}`;
  const second = geo.portrait
    ? `inset:auto;left:0px;top:${px(geo.seam)};width:${px(width)};height:${px(height - geo.seam)}`
    : `inset:auto;left:${px(geo.seam)};top:0px;width:${px(width - geo.seam)};height:${px(height)}`;

  const out: MediaElement[] = [];
  if (avatar) {
    out.push({ id: `${scene.id}-avatar`, asset: avatar, style: geo.avatarFirst ? first : second });
  }
  if (visual) {
    out.push({ id: `${scene.id}-visual`, asset: visual, style: geo.avatarFirst ? second : first });
  }
  return out;
};

const render: TemplateRender<SplitFocusSlots> = (scene, slots, ctx) => {
  const { style, layout } = ctx;
  const avatar = ctx.asset('avatar');
  const visual = ctx.asset('footage');
  const geo = splitGeometry(slots, ctx.frame);
  const caption = slots.caption ? ctx.fitText(slots.caption, 'caption') : null;

  return `
<div class="sf sf--avatar-${slots.avatarSide}${geo.portrait ? ' sf--stacked' : ''}"
     style="--safe-x:${px(layout.safeBox.x)};--safe-y:${px(layout.safeBox.y)};--split-tracks:${geo.tracks};--seam:${px(geo.seam)}">
  <div class="sf__pane sf__pane--avatar">
    ${avatar ? '' : ctx.missingAssetPlate('avatar', scene.id)}
  </div>
  <div class="sf__pane sf__pane--visual">
    ${visual ? '' : ctx.missingAssetPlate('footage', scene.id)}
  </div>
  <div class="sf__seam"></div>
  ${caption && slots.caption
    ? `<div class="sf__caption-band"><div class="sf__caption" style="font-size:${px(caption.fontPx)};font-weight:${style.type.weights.caption}">${escapeHtml(slots.caption)}</div></div>`
    : ''}
</div>`.trim();
};

const animate: TemplateAnimate<SplitFocusSlots> = (scene, slots, ctx) => {
  const k = emphasisScale(scene.emphasis);
  const avatarLeft = slots.avatarSide === 'left';
  const out: string[] = [];

  /*
   * Panes arrive from their own edges — the split assembling itself reads as
   * one move rather than two unrelated fades. The videos are animated by id
   * because they are siblings of the overlay now, not children of it.
   *
   * **Unless the transition is already moving them.** `transitionTween` targets
   * `[data-scene="<id>"]`, which since the media hoist matches the hoisted videos
   * too, so on `push-left` the transition and this slide both write `xPercent`
   * to the same two elements at the same absolute time (workbook item 3). Which
   * one wins is GSAP's internal ordering — fine when played linearly, not
   * necessarily the same when the timeline is seeked, which is how every frame
   * of the real render is produced.
   *
   * The transition owns the move in that case; the panes still get the seam and
   * caption beats below, so the shot does not lose its entrance.
   */
  if (!ctx.transitionWrites('xPercent')) {
    out.push(slideIn(ctx, scene, `#${scene.id}-avatar`, avatarLeft ? -100 : 100, 0));
    out.push(slideIn(ctx, scene, `#${scene.id}-visual`, avatarLeft ? 100 : -100, 0.06));
    out.push(slideIn(ctx, scene, ctx.sel('.sf__pane--avatar'), avatarLeft ? -100 : 100, 0));
    out.push(slideIn(ctx, scene, ctx.sel('.sf__pane--visual'), avatarLeft ? 100 : -100, 0.06));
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
  out.push(tween(ctx.sel('.sf__seam'), { scaleY: 0, opacity: 0 }, { scaleY: 1, opacity: 0.9, duration: 0.22, ease: 'power2.out' }, ctx.at(0.22)));

  if (slots.caption) {
    out.push(tween(ctx.sel('.sf__caption-band'), { opacity: 0, y: 30 * k }, { opacity: 1, y: 0, duration: 0.26, ease: 'power3.out' }, ctx.at(0.24)));
  }
  return out.join('\n');
};

function slideIn(ctx: RenderContext, scene: { durationSec: number }, selector: string, fromPercent: number, offset: number): string {
  const duration = Math.min(0.55, Math.max(0.2, scene.durationSec * 0.35));
  return tween(selector, { xPercent: fromPercent }, { xPercent: 0, duration, ease: 'power3.out' }, ctx.at(offset));
}

/**
 * Workbook item 16: hold time starts when the text stops moving.
 *
 * the caption band rises at +0.24s over 0.26s,
 * so nothing here is readable before then. `legibilityFloorSec` adds this to
 * the shot floor; without it a fast profile can allocate a shot barely longer
 * than its own entrance animation and call the caption legible.
 *
 * Keep in step with `animate` above — this is the only number in the file that
 * describes the tweens rather than producing them.
 */
const TEXT_SETTLE_SEC = 0.50;

export const template = defineTemplate<SplitFocusSlots>({
  slotSchema: SplitFocusSlots,
  render,
  media,
  animate,
  textSettleSec: TEXT_SETTLE_SEC,
});
