/**
 * Document shell — the parts of the composition that are not a scene.
 *
 * Everything a template needs from the style profile arrives as a CSS custom
 * property declared here, so a template never reaches into the profile for
 * colour. Sizes stay inline on the element, because autoFit computes them
 * per-scene.
 */
import { FRAME_SIZE, type StoryboardResolved } from '../schema/storyboard.js';
import type { StyleProfile } from '../schema/style.js';
import { escapeHtml, sec } from '../util/html.js';

export interface DocumentInput {
  sb: StoryboardResolved;
  style: StyleProfile;
  /** Composed clip markup. */
  body: string;
  /** Concatenated template CSS. */
  templateCss: string;
  /** GSAP statements for the root timeline, positioned at absolute seconds. */
  timeline: string;
  /**
   * When true, `grade.previewApprox` is applied as a CSS filter so the browser
   * preview is not wildly misleading. Plan §6: it is NOT applied in the final
   * render when `grade.location` is 'ffmpeg' — the real grade is a `lut3d`
   * post-pass there, and applying both would double-grade the output.
   */
  gradePreview: boolean;
}

const BASE_CSS = `
* { margin: 0; padding: 0; box-sizing: border-box; }

html, body {
  width: var(--hf-frame-w);
  height: var(--hf-frame-h);
  overflow: hidden;
  background: var(--hf-canvas);
  color: var(--hf-text);
  font-family: var(--hf-font);
  -webkit-font-smoothing: antialiased;
}

/*
 * #root must carry its own size. When the preview grade is applied it becomes a
 * filtered element, which makes it the containing block for its absolutely
 * positioned children — without an explicit height every clip would collapse to
 * zero. Sizing it unconditionally keeps preview and final builds identical in
 * layout, which is the whole point of golden frames.
 */
#root {
  position: relative;
  width: var(--hf-frame-w);
  height: var(--hf-frame-h);
  overflow: hidden;
}

/*
 * Every timed element carries class="clip" — HyperFrames uses it for visibility
 * control, and an element with data-start but no clip class silently stays on
 * screen for the whole render.
 */
.clip {
  position: absolute;
  inset: 0;
  overflow: hidden;
}

/*
 * Scene video. Emitted as a top-level sibling of the scene's overlay, never
 * nested inside it: HyperFrames cannot manage playback of media nested in
 * another timed element, and such a video renders frozen. Full-frame by
 * default; templates that need part of the frame pass inline geometry.
 */
.scene-media {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

/* Flash overlay, only emitted for a flash-white transition. */
.clip__flash {
  position: absolute;
  inset: 0;
  background: #ffffff;
  opacity: 0;
  pointer-events: none;
  z-index: 99;
}

/*
 * Placeholder for an asset the pipeline has not produced yet. Phase 1 has no
 * adapters, so required assets are missing by design and this plate makes that
 * legible in the preview instead of rendering an empty frame.
 */
.hf-missing {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  /*
   * No z-index: the plate stands in for footage, so it belongs at the
   * background level and the scrim is supposed to darken it. Only its label
   * needs to escape the scrim — see .hf-missing__label below.
   */
  background:
    repeating-linear-gradient(
      45deg,
      rgba(255, 255, 255, 0.05) 0px,
      rgba(255, 255, 255, 0.05) 24px,
      rgba(255, 255, 255, 0.02) 24px,
      rgba(255, 255, 255, 0.02) 48px
    ),
    #15151d;
  border: 2px dashed rgba(255, 255, 255, 0.22);
}

/*
 * Lifted to the text track so the scrim does not bury it, but no higher: at 50
 * it would cover the scene's real captions and the layout pass would report
 * those as occluded instead. The plate is centred and captions are not, so at
 * the same level neither occludes the other.
 */
.hf-missing__label {
  position: relative;
  z-index: var(--track-text, 2);
  font-size: 30px;
  font-weight: 600;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  opacity: 0.55;
}
`.trim();

export function renderDocument(input: DocumentInput): string {
  const { sb, style, body, templateCss, timeline, gradePreview } = input;
  const frame = FRAME_SIZE[sb.meta.aspect];

  const applyPreviewGrade = gradePreview && style.grade.previewApprox.length > 0;
  const rootStyle = applyPreviewGrade ? ` style="filter:${style.grade.previewApprox}"` : '';

  const rootVars = [
    `--hf-frame-w:${frame.width}px`,
    `--hf-frame-h:${frame.height}px`,
    `--hf-canvas:${style.canvas.background}`,
    `--hf-accent:${style.canvas.accent}`,
    `--hf-scrim:${style.type.scrim}`,
    `--hf-scrim-radial:${style.canvas.scrimRadial}`,
    `--hf-text:${style.type.color}`,
    `--hf-font:${style.type.family}`,
  ].join(';\n    ');

  return `<!DOCTYPE html>
<html lang="${sb.meta.language}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=${frame.width}, height=${frame.height}">
  <title>${escapeHtml(sb.meta.title)}</title>
  <!--
    Both vendored under assets/vendor/. Neither used to be, and both mattered:

    GSAP came from cdn.jsdelivr.net. Without it the timeline never runs, so a
    render on a machine with no network is not a degraded render, it is 30
    seconds of first frames.

    Inter came from fonts.googleapis.com. Missing, it falls back to a system
    face — and a different face is different text metrics, so autoFit's
    estimates and all 60 approved golden frames would be measured against
    something other than what was approved, silently. HyperFrames does resolve
    and cache Google Fonts at compile time, which is why this never bit here;
    it bites on the first machine that is offline or behind a proxy, which is
    exactly the machine this gets handed to.

    README deferred self-hosting Inter for a long time because it invalidates
    the goldens. That cost is being paid anyway in this pass, so it is now the
    cheapest it will ever be.

    Paths are relative to the composition root, which is where index.html sits.
  -->
  <script src="assets/vendor/gsap/gsap.min.js"></script>
  <link href="assets/vendor/inter/inter.css" rel="stylesheet">
  <style>
  :root {
    ${rootVars};
  }

${BASE_CSS}

${templateCss}
  </style>
</head>
<body>
  <div id="root"
       data-composition-id="main"
       data-start="0"
       data-duration="${sec(sb.totalDurationSec)}"
       data-width="${frame.width}"
       data-height="${frame.height}"
       data-aspect="${sb.meta.aspect}"${rootStyle}>
${body}
  </div>

  <script>
    window.__timelines = window.__timelines || {};
    const tl = gsap.timeline({ paused: true });

${timeline}

    window.__timelines["main"] = tl;
  </script>
</body>
</html>
`;
}
