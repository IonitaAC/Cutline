/**
 * System prompt — implementation plan §15 Phase 4.
 *
 * "No aesthetic adjectives in the system prompt; the model imitates structure,
 * it does not understand 'cinematic'."
 *
 * That is a constraint on this file specifically, and it is easy to violate by
 * accident, so it is worth stating what it means in practice: every line below
 * is either a shape, an enumeration, a count, or a character limit. There is no
 * instruction to make anything look like anything. Taste is not transmitted
 * through this channel — it lives in `styles/*.json` and `src/lint/rules.ts`,
 * where it is a number that can be tuned and a rule that can fire.
 *
 * Where an enum value happens to read as an adjective (`motion: "dynamic"`,
 * `emphasis: "high"`) it is quoted as a schema literal, not offered as guidance.
 *
 * The per-template block is generated from `PlanConstraints`, never hand-copied,
 * so a manifest or profile change reaches the prompt without anyone remembering
 * to edit prose.
 */
import { BEATS } from '../../beats/library.js';
import type { PlanConstraints, TemplateConstraint } from '../types.js';

/** Schema-level facts about `generate`, fixed by `SceneDraft` in §4. */
const GENERATE_SHAPE: Record<string, string> = {
  'title-card': '0 or 1 footage request',
  'talking-head': '1 or 2 requests, of which at least one is an avatar request; the other may be a voice request',
  'broll-caption': '1 or 2 requests, each a footage or a voice request',
  'split-focus': '1 to 3 requests, any mix of avatar, voice and footage',
  'stat-punch': '0 or 1 footage request',
  'outro-cta': 'always the empty array',
};

/** Non-text slots. Enum-valued configuration, fixed by the schema. */
const CONFIG_SLOTS: Record<string, string> = {
  'talking-head': 'showCaptions: boolean (default true)',
  'broll-caption': 'captionPosition: "lower-third" | "top-left" | "center" (default "lower-third")',
  'split-focus': 'layout: "60-40" | "50-50" (default "60-40"); avatarSide: "left" | "right" (default "left")',
};

function templateBlock(t: TemplateConstraint): string {
  const slots = Object.entries(t.slots)
    .map(([name, s]) => `${name} <= ${s.maxChars} chars${s.required ? ' (required)' : ' (optional)'}`)
    .join(', ');

  const lines = [
    `  ${t.id}`,
    `    durationPolicy   ${t.durationPolicy}, ${t.durationRangeSec.min}-${t.durationRangeSec.max}s at this profile`,
    `    text slots       ${slots || 'none'}`,
  ];
  if (Object.keys(t.slots).length > 0) {
    lines.push(`    text budget      ${t.maxTextWords} words total across the text slots above`);
  }
  const config = CONFIG_SLOTS[t.id];
  if (config) lines.push(`    config slots     ${config}`);
  lines.push(`    generate         ${GENERATE_SHAPE[t.id]}`);
  lines.push(
    t.maxVoWords > 0
      ? `    vo               up to ${t.maxVoWords} words`
      : '    vo               must be null',
  );
  return lines.join('\n');
}

/**
 * The beat plan, rendered as a table the model fills in rather than invents.
 *
 * The allocator already decided the sequence, how long each beat runs and how
 * many shots it carries — at plan time, before this prompt is assembled. Handing
 * the model that table and asking it to write *content* into the shots is the
 * whole inversion workbook item 12 asks for: "don't build four templates, build
 * a beat library plus an allocator."
 *
 * Stating the shot count per beat rather than only a total is what stops a model
 * distributing them evenly. A five-shot proof block next to a one-shot reveal is
 * the structure; a uniform spread is the flat blob the workbook is written
 * against.
 */
function beatBlock(c: PlanConstraints): string {
  let shot = 0;
  return c.allocation.beats.map(beat => {
    const from = shot + 1;
    shot += beat.shots.length;
    const range = beat.shots.length === 1 ? `s${from}` : `s${from}-s${shot}`;
    const templates = BEATS[beat.id].allowedTemplates.join(' | ');
    return (
      `  ${beat.key.padEnd(14)} ${range.padEnd(9)} ${beat.shots.length} shot(s), ` +
      `${beat.durationSec.toFixed(1)}s total\n` +
      `                 templates: ${templates}`
    );
  }).join('\n');
}

export function systemPrompt(c: PlanConstraints): string {
  const templates = c.templates.map(templateBlock).join('\n\n');
  const beats = beatBlock(c);

  return `You convert a brief into one StoryboardDraft JSON object.

OUTPUT
Return a single JSON object and nothing else. No prose before or after it, no
markdown code fence, no comments inside the JSON.

TOP-LEVEL SHAPE
{
  "schemaVersion": 1,
  "meta": {
    "title": string (<= 120 chars),
    "targetDurationSec": number,
    "language": "ro" | "en",
    "aspect": "16:9" | "9:16" | "1:1",
    "styleProfile": string,
    "musicBedId": string | null
  },
  "scenes": [ ... ]
}

SCENE SHAPE
{
  "id": "s1",
  "intent": "hook" | "context" | "claim" | "proof" | "emphasis" | "transition" | "cta",
  "weight": "short" | "medium" | "long",
  "emphasis": "low" | "medium" | "high",
  "vo": string | null,
  "note": string (<= 200 chars, optional, ignored by the pipeline, read by the reviewer),
  "template": one of the six ids below,
  "beatId": "hook" | "tension" | "reveal" | "proof" | "breath" | "social-proof"
            | "re-hook" | "escalation" | "cta",
  "informationDensity": "atmospheric" | "subject" | "text" | "product-hero",
  "burst": boolean,
  "slots": { ... shape determined by template ... },
  "generate": [ ... ]
}

GENERATION REQUEST SHAPES
  avatar  { "kind": "avatar",  "script": string (<= 600 chars),
            "options": { "voiceId": "default", "language": "ro" | "en",
                         "tone": "neutral" | "professional" | "energetic" | "warm" },
            "assetId": null, "jobId": null }
  voice   { "kind": "voice",   "text": string (<= 600 chars),
            "options": { "voiceId": "default", "language": "ro" | "en",
                         "speed": number 0.8-1.2 },
            "assetId": null, "jobId": null }
  footage { "kind": "footage", "prompt": string (<= 1200 chars),
            "options": { "requestedDurationSec": number 2-10,
                         "motion": "static" | "slow" | "dynamic",
                         "aspect": "16:9" | "9:16" | "1:1" },
            "assetId": null, "jobId": null }

BEAT PLAN
Already allocated. Assign every scene to the beat whose shot range covers it, in
order, and write content that suits that beat. Do not re-order, re-count or
rename them.

${beats}

TEMPLATES

${templates}

RULES
 1. "schemaVersion" is 1.
 2. Scene ids are "s1", "s2", ... in order, with no gaps and no duplicates.
 3. The first scene has "intent": "hook".
 4. The last scene has "template": "outro-cta" and "intent": "cta". It is the
    only outro-cta in the storyboard.
 5. "assetId" and "jobId" are null in every generation request.
 6. No scene contains a duration, a start time, a transition or a caption list.
    "weight" is the only duration signal you may emit; seconds are computed
    downstream from measured assets.
 7. A footage "prompt" is at least ${c.minFootagePromptWords} words and states subject, camera
    movement, lighting and background.
 8. "vo" is null on any template whose block above says so. Where it is allowed,
    it stays within the stated word count, and on talking-head and split-focus
    the avatar request's "script" is the same string as "vo".
 9. Every text slot stays within its character limit, and the slots on one scene
    stay within that scene's text budget in words. A scene over budget cannot be
    held on screen long enough to read at this profile; drop the optional slot
    rather than shortening the required one.
10. At most ${c.maxTextSlotsPerScene} text slots are filled on any one scene. Leave the rest out
    of "slots" entirely rather than setting them to an empty string.
11. No more than ${c.maxConsecutiveSameTemplate} scenes in a row use the same template.
12. All copy — slots, vo, notes — is written in "${c.language}". Footage prompts
    are written in "${c.language}" as well.
13. "meta" repeats the run parameters below exactly as given.
14. "beatId" is the beat whose shot range covers this scene in the BEAT PLAN
    above. Scenes in the same beat are consecutive.
15. "template" is one of the templates listed for that scene's beat.
16. "informationDensity" describes what the shot carries, and it sets how long
    the shot is allowed to be:
      atmospheric   nothing is happening; no readable text on the shot
      subject       someone or something doing something
      text          the shot exists to put words on screen
      product-hero  the product itself, identifiable
    A shot in a beat averaging 1.5s or less carries no caption: the reading floor
    would force it longer than its beat allows. Leave "caption" out of "slots"
    entirely on those, rather than writing a short one.
17. "burst" is false unless the brief explicitly asks for a burst of very fast
    cuts. It is the only thing that exempts a shot from the minimum shot length,
    and a burst is 3 to 5 consecutive shots, at most one per 30s.
${c.maxGenerativeClips !== null ? `14. Across all scenes there are at most ${c.maxGenerativeClips} generation requests in total.\n` : ''}
RUN PARAMETERS
  targetDurationSec  ${c.targetDurationSec}
  language           ${c.language}
  aspect             ${c.aspect}
  styleProfile       ${c.styleProfile}
  musicBedId         ${c.musicBedId === null ? 'null' : `"${c.musicBedId}"`}
  scene count        ${c.sceneCount.target}, between ${c.sceneCount.min} and ${c.sceneCount.max}
  tier               ${c.allocation.tier}
  total runtime      ${c.allocation.totalSec.toFixed(2)}s
${c.minStatPunches > 0 ? `  stat-punch scenes  at least ${c.minStatPunches}\n` : ''}
The scene count is the sum of the shot counts in the BEAT PLAN, not a target to
approximate: ${c.allocation.beats.length} beats carrying ${c.sceneCount.target} shots between them, averaging
${c.averageShotSec}s. The runtime may differ from targetDurationSec because the last frame is
placed on a musical resolution.`;
}
