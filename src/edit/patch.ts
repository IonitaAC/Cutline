/**
 * Typed patch application — implementation plan §3 (`src/edit/patch.ts`).
 *
 * Patches a **copy** of the draft and reports exactly which field paths it meant
 * to touch. It never mutates its input, so the caller still holds v(N) to diff
 * against — which is how the single-node gate can be a measurement rather than a
 * promise.
 *
 * Two rules carry most of the weight here:
 *
 *   1. **Only slots the template manifest declares in `textSlots` are text.**
 *      `captionPosition`, `layout` and `avatarSide` are enum configuration. The
 *      linter learned this the expensive way — its first version counted them as
 *      words and reported twenty false errors — and an edit loop that got it
 *      wrong would cheerfully write "Zero clone" into `avatarSide`.
 *
 *   2. **Slot choice is deterministic or refused.** Named slot: use it. Exactly
 *      one filled text slot: use it. Several filled and none named: refuse and
 *      list them. There is no scoring, no "most likely", no first-wins. A guess
 *      that edits the wrong line produces a diff that looks intentional.
 */
import {
  DurationWeight,
  Emphasis,
  type StoryboardDraft,
  type TemplateId,
} from '../schema/storyboard.js';
import type { StyleProfile } from '../schema/style.js';
import { TEMPLATES } from '../compose/registry.js';
import { EditGateError, type EditOp } from './types.js';

/**
 * The one type-erasing cast in the edit path.
 *
 * `SceneDraft` is a discriminated union with a different `slots` shape per
 * template, and a patch is by definition a write to a field chosen at runtime.
 * The linter rules do the same thing for the same reason; the safety net is that
 * gate 2 re-parses the whole patched draft through Zod, so an erased write that
 * violated the schema cannot survive.
 */
interface MutableScene {
  id: string;
  template: TemplateId;
  weight: DurationWeight;
  emphasis: Emphasis;
  vo: string | null;
  slots: Record<string, unknown>;
  generate: Array<Record<string, unknown>>;
}

export interface IntendedChange {
  path: string;
  before: unknown;
  after: unknown;
}

export interface PatchResult {
  /** A new draft. The input is untouched. */
  draft: StoryboardDraft;
  sceneId: string;
  sceneIndex: number;
  /** Paths the operation is allowed to have changed. Fed to the single-node gate. */
  intendedPaths: string[];
  intendedChanges: IntendedChange[];
  /** Human-readable facts worth printing, e.g. which slot was resolved and why. */
  notes: string[];
}

/* ─────────────── gate 1: the target exists, the value fits ─────────────── */

const GATE = { n: 1, name: 'target and limits' };

const reject = (message: string): never => {
  throw new EditGateError(GATE.n, GATE.name, message);
};

/** Declared text slots for a template, in manifest order. */
export const declaredTextSlots = (template: TemplateId): string[] =>
  Object.keys(TEMPLATES[template].manifest.textSlots);

/** Declared text slots that currently hold non-empty copy. */
export function filledTextSlots(template: TemplateId, slots: Record<string, unknown>): string[] {
  return declaredTextSlots(template).filter(name => {
    const value = slots[name];
    return typeof value === 'string' && value.trim().length > 0;
  });
}

/**
 * Which slot `set-text` targets.
 *
 * Refusals list the candidates, because the fix is always "say which one" and the
 * user should not have to open the manifest to find the spelling.
 */
export function resolveTextSlot(
  scene: { id: string; template: TemplateId; slots: Record<string, unknown> },
  named: string | null,
  notes: string[],
): string {
  const declared = declaredTextSlots(scene.template);
  const filled = filledTextSlots(scene.template, scene.slots);

  if (named !== null) {
    if (!declared.includes(named)) {
      const configuration = Object.keys(scene.slots).filter(k => !declared.includes(k));
      reject(
        `${scene.id} is a "${scene.template}" and has no text slot "${named}".\n` +
        `  Text slots (from templates/${scene.template}/manifest.json): ${declared.join(', ')}\n` +
        (configuration.length > 0
          ? `  Not text, configuration: ${configuration.join(', ')} — these are enums, not copy.\n`
          : '') +
        '  Only slots the manifest declares in textSlots may be set with --set-text.',
      );
    }
    if (!filled.includes(named)) {
      notes.push(`slot "${named}" was empty on ${scene.id}; the edit fills it`);
    }
    return named;
  }

  if (filled.length === 1) {
    notes.push(`slot "${filled[0]}" chosen: the only filled text slot on ${scene.id}`);
    return filled[0]!;
  }

  if (filled.length === 0) {
    reject(
      `${scene.id} ("${scene.template}") has no filled text slot, so "the text" is ambiguous.\n` +
      `  Name one: ${declared.map(s => `--slot ${s}`).join('  ')}`,
    );
  }

  return reject(
    `${scene.id} ("${scene.template}") has ${filled.length} filled text slots and the instruction ` +
    'named none of them. Refusing to guess.\n' +
    filled.map(s => `    --slot ${s}   currently ${JSON.stringify(scene.slots[s])}`).join('\n') + '\n' +
    '  Re-run naming the slot.',
  );
}

/**
 * Character ceiling for a slot: the template manifest's, which mirrors the Zod
 * schema. The style profile's `lint.maxTextChars` is *not* applied here — it is a
 * craft threshold, and the linter owns it at gate 4. Reported, so the refusal
 * there is not a surprise.
 */
function checkTextLength(
  scene: MutableScene,
  slot: string,
  value: string,
  style: StyleProfile,
  notes: string[],
): void {
  const spec = TEMPLATES[scene.template].manifest.textSlots[slot];
  if (!spec) reject(`${scene.id}: "${slot}" is not a declared text slot`);

  if (value.length > spec!.maxChars) {
    reject(
      `"${value}" is ${value.length} characters; the schema allows ${spec!.maxChars} for ` +
      `${scene.template}.${slot}.`,
    );
  }

  const cap = style.lint.maxTextChars;
  if (cap !== null && value.length > cap) {
    notes.push(
      `${value.length} chars is over the ${cap} that profile "${style.id}" allows — ` +
      'gate 4 (pre-generation lint) will reject this',
    );
  }
}

/* ─────────────── apply ─────────────── */

/**
 * Applies one typed operation to one scene of a copy of `draft`.
 *
 * Throws `EditGateError(1, …)` when the target does not exist or the value does
 * not fit. Everything structural after that is gate 2's job (Zod) and gate 3's
 * (the diff).
 */
export function applyEdit(
  draft: StoryboardDraft,
  sceneId: string,
  op: EditOp,
  style: StyleProfile,
): PatchResult {
  const next = structuredClone(draft);
  const index = next.scenes.findIndex(s => s.id === sceneId);
  if (index < 0) reject(`Scene "${sceneId}" is not in the draft. Scenes: ${next.scenes.map(s => s.id).join(', ')}`);

  const scene = next.scenes[index] as unknown as MutableScene;
  const base = `scenes[${index}]`;
  const notes: string[] = [];
  const intendedChanges: IntendedChange[] = [];

  const record = (path: string, before: unknown, after: unknown): void => {
    intendedChanges.push({ path, before, after });
  };

  switch (op.kind) {
    case 'set-text': {
      const slot = resolveTextSlot(scene, op.slot, notes);
      checkTextLength(scene, slot, op.value, style, notes);
      const before = scene.slots[slot];
      scene.slots[slot] = op.value;
      record(`${base}.slots.${slot}`, before, op.value);
      break;
    }

    case 'set-vo': {
      if (op.value.trim().length === 0) {
        reject(
          'set-vo needs text. Emptying the voice-over would leave the scene\'s avatar or voice ' +
          'request generating audio nothing refers to, which is a re-plan, not an edit.',
        );
      }
      if (op.value.length > 600) {
        reject(`the voice-over is ${op.value.length} characters; the schema allows 600.`);
      }

      // The spoken text lives in two places on purpose: `vo` is what the caption
      // builder and the linter read, the generation request is what the adapter
      // renders. Changing one without the other desyncs audio from captions.
      const spoken = scene.generate.findIndex(r => r['kind'] === 'avatar' || r['kind'] === 'voice');
      if (spoken < 0) {
        reject(
          `${scene.id} has no avatar or voice request, so there is nothing to speak the new line.\n` +
          '  Adding a generation request changes what the storyboard costs to produce; that is a\n' +
          '  re-plan, not an edit. v1 edits only change values that already exist.',
        );
      }

      const request = scene.generate[spoken]!;
      const field = request['kind'] === 'avatar' ? 'script' : 'text';

      const beforeVo = scene.vo;
      scene.vo = op.value;
      record(`${base}.vo`, beforeVo, op.value);

      const beforeSpoken = request[field];
      request[field] = op.value;
      record(`${base}.generate[${spoken}].${field}`, beforeSpoken, op.value);

      notes.push(`voice-over and generate[${spoken}].${field} moved together (${request['kind']} request)`);
      break;
    }

    case 'set-weight': {
      const parsed = DurationWeight.safeParse(op.value);
      if (!parsed.success) reject(`"${String(op.value)}" is not a duration weight. Use: ${DurationWeight.options.join(', ')}`);
      const before = scene.weight;
      if (before === parsed.data) {
        reject(`${scene.id} already has weight "${before}".`);
      }
      scene.weight = parsed.data!;
      record(`${base}.weight`, before, parsed.data);
      notes.push('weight is a duration *signal*; retime turns it into seconds against the target and the beat grid');
      break;
    }

    case 'set-emphasis': {
      const parsed = Emphasis.safeParse(op.value);
      if (!parsed.success) reject(`"${String(op.value)}" is not an emphasis. Use: ${Emphasis.options.join(', ')}`);
      const before = scene.emphasis;
      if (before === parsed.data) {
        reject(`${scene.id} already has emphasis "${before}".`);
      }
      scene.emphasis = parsed.data!;
      record(`${base}.emphasis`, before, parsed.data);
      notes.push('emphasis feeds the transition table and the grade; the transition itself is not editable');
      break;
    }

    case 'set-footage-prompt': {
      if (op.value.trim().length === 0) reject('set-footage-prompt needs a prompt.');
      if (op.value.length > 1200) {
        reject(`the prompt is ${op.value.length} characters; the schema allows 1200.`);
      }

      const footage = scene.generate
        .map((request, i) => ({ request, i }))
        .filter(entry => entry.request['kind'] === 'footage');

      if (footage.length === 0) {
        reject(
          `${scene.id} generates no footage. Requests: ` +
          `${scene.generate.map(r => String(r['kind'])).join(', ') || '(none)'}`,
        );
      }

      let chosen = footage[0]!;
      if (op.index !== null) {
        const match = footage.find(entry => entry.i === op.index);
        if (!match) {
          reject(
            `${scene.id} has no footage request at index ${op.index}. ` +
            `Footage requests are at: ${footage.map(f => f.i).join(', ')}`,
          );
        }
        chosen = match!;
      } else if (footage.length > 1) {
        reject(
          `${scene.id} has ${footage.length} footage requests and none was named. Refusing to guess.\n` +
          footage
            .map(f => `    --index ${f.i}   ${JSON.stringify(String(f.request['prompt']).slice(0, 60))}…`)
            .join('\n'),
        );
      }

      const before = chosen.request['prompt'];
      chosen.request['prompt'] = op.value;
      record(`${base}.generate[${chosen.i}].prompt`, before, op.value);
      notes.push(`footage prompt on generate[${chosen.i}] — this invalidates one cache key`);
      break;
    }
  }

  return {
    draft: next,
    sceneId: scene.id,
    sceneIndex: index,
    intendedPaths: intendedChanges.map(c => c.path),
    intendedChanges,
    notes,
  };
}
