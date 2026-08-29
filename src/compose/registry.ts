/**
 * Template registry — implementation plan §5.
 *
 * Six, fixed. A seventh gets designed deliberately, never improvised by the
 * model. Adding one means adding a directory here and an entry to the
 * `TemplateId` enum; there is no dynamic discovery on purpose, so the set of
 * templates the LLM can reach is always exactly the set that has been designed.
 */
import fs from 'node:fs';
import { TemplateId } from '../schema/storyboard.js';
import { TemplateManifest, type RegisteredTemplate } from '../schema/template.js';
import { fromRoot } from '../util/paths.js';
import { parseOrThrow } from '../util/zod.js';

import { template as titleCard } from '../../templates/title-card/render.js';
import { template as talkingHead } from '../../templates/talking-head/render.js';
import { template as brollCaption } from '../../templates/broll-caption/render.js';
import { template as splitFocus } from '../../templates/split-focus/render.js';
import { template as statPunch } from '../../templates/stat-punch/render.js';
import { template as outroCta } from '../../templates/outro-cta/render.js';

const MODULES = {
  'title-card': titleCard,
  'talking-head': talkingHead,
  'broll-caption': brollCaption,
  'split-focus': splitFocus,
  'stat-punch': statPunch,
  'outro-cta': outroCta,
} as const;

function load(id: TemplateId): RegisteredTemplate {
  const manifestPath = fromRoot('templates', id, 'manifest.json');
  const cssPath = fromRoot('templates', id, 'styles.css');

  const manifest = parseOrThrow(
    TemplateManifest,
    JSON.parse(fs.readFileSync(manifestPath, 'utf-8')),
    `templates/${id}/manifest.json`,
  );
  if (manifest.id !== id) {
    throw new Error(`templates/${id}/manifest.json declares id "${manifest.id}"; directory and id must match.`);
  }

  return { ...MODULES[id], manifest, css: fs.readFileSync(cssPath, 'utf-8') };
}

export const TEMPLATES: Record<TemplateId, RegisteredTemplate> = {
  'title-card': load('title-card'),
  'talking-head': load('talking-head'),
  'broll-caption': load('broll-caption'),
  'split-focus': load('split-focus'),
  'stat-punch': load('stat-punch'),
  'outro-cta': load('outro-cta'),
};

/** Concatenated template CSS, in a fixed order so output stays byte-identical. */
export function allTemplateCss(): string {
  return TemplateId.options
    .map(id => `/* ── ${id} ───────────────────────────── */\n${TEMPLATES[id].css}`)
    .join('\n');
}
