/**
 * Structural diff between two drafts — the Phase 5 exit criterion, in code.
 *
 * §15 Phase 5: *"'la 0:07 schimbă textul cu X' modifies exactly one scene, leaves
 * every other byte of the storyboard identical"*. That is a property of the
 * output, and a property nobody checks is a property that decays. So the edit
 * loop diffs draft v(N) against v(N+1) **independently of the patch code** and
 * refuses when the diff touches more than the one scene and the one field path
 * the operation was supposed to change.
 *
 * Independently matters: the patch function reporting "I changed one field" is a
 * restatement of its own intent. Walking both JSON trees afterwards is a
 * measurement. When the two disagree, the diff wins.
 */

export type ChangeKind = 'set' | 'add' | 'remove';

export interface Change {
  /** `scenes[5].slots.caption`, `meta.title`, `scenes[12].generate[0].prompt`. */
  path: string;
  /** Scene id when the change is inside a scene, null for `meta` and the root. */
  sceneId: string | null;
  kind: ChangeKind;
  before: unknown;
  after: unknown;
}

const ABSENT = Symbol('absent');

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Deep diff of two parsed drafts.
 *
 * Scene-array aware: walking into `scenes[i]` attributes every nested change to
 * that scene's id, so "how many scenes did this touch" is answerable without
 * parsing paths. Index-paired rather than id-paired on purpose — a reordered or
 * renamed scene shows up as a change at `scenes[i].id`, which is exactly the kind
 * of edit that must not pass the single-node gate quietly.
 */
export function diffDrafts(before: unknown, after: unknown): Change[] {
  const changes: Change[] = [];
  walk(before, after, '', null, changes);
  return changes;
}

function walk(
  a: unknown,
  b: unknown,
  path: string,
  sceneId: string | null,
  out: Change[],
): void {
  if (a === b) return;

  if (Array.isArray(a) && Array.isArray(b)) {
    const isScenes = path === 'scenes';
    const length = Math.max(a.length, b.length);
    for (let i = 0; i < length; i++) {
      const childPath = `${path}[${i}]`;
      const av = i < a.length ? a[i] : ABSENT;
      const bv = i < b.length ? b[i] : ABSENT;
      const childScene = isScenes ? sceneIdOf(av) ?? sceneIdOf(bv) ?? `#${i}` : sceneId;

      if (av === ABSENT) {
        out.push({ path: childPath, sceneId: childScene, kind: 'add', before: undefined, after: bv });
        continue;
      }
      if (bv === ABSENT) {
        out.push({ path: childPath, sceneId: childScene, kind: 'remove', before: av, after: undefined });
        continue;
      }
      walk(av, bv, childPath, childScene, out);
    }
    return;
  }

  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    for (const key of keys) {
      const childPath = path === '' ? key : `${path}.${key}`;
      const hasA = key in a;
      const hasB = key in b;
      if (!hasA) {
        out.push({ path: childPath, sceneId, kind: 'add', before: undefined, after: b[key] });
        continue;
      }
      if (!hasB) {
        out.push({ path: childPath, sceneId, kind: 'remove', before: a[key], after: undefined });
        continue;
      }
      walk(a[key], b[key], childPath, sceneId, out);
    }
    return;
  }

  out.push({ path: path === '' ? '(root)' : path, sceneId, kind: 'set', before: a, after: b });
}

const sceneIdOf = (value: unknown): string | null => {
  if (!isPlainObject(value)) return null;
  return typeof value['id'] === 'string' ? value['id'] : null;
};

/* ─────────────── formatting ─────────────── */

const show = (value: unknown): string => {
  if (value === undefined) return '(absent)';
  const json = JSON.stringify(value);
  if (json === undefined) return String(value);
  return json.length > 96 ? `${json.slice(0, 95)}…` : json;
};

const SIGIL: Record<ChangeKind, string> = { set: '~', add: '+', remove: '-' };

export function formatChanges(changes: Change[]): string[] {
  if (changes.length === 0) return ['  (no change — the patched draft is byte-identical)'];
  return changes.map(c => {
    const where = c.sceneId ? `${c.sceneId} ` : '';
    const body =
      c.kind === 'set'
        ? `${show(c.before)} → ${show(c.after)}`
        : c.kind === 'add'
          ? `+ ${show(c.after)}`
          : `- ${show(c.before)}`;
    return `  ${SIGIL[c.kind]} ${where}${c.path}: ${body}`;
  });
}

/* ─────────────── the gate ─────────────── */

export interface SingleNodeVerdict {
  ok: boolean;
  problems: string[];
  /** Distinct scene ids the diff touched. */
  scenesTouched: string[];
  /** Paths the diff touched, in encounter order. */
  pathsTouched: string[];
}

/**
 * Checks a diff against what the operation was allowed to change.
 *
 * `allowedPaths` is the operation's *intended* path set, not a wildcard: one
 * entry for `set-text`, `set-weight`, `set-emphasis` and `set-footage-prompt`;
 * two for `set-vo`, which by design moves both the scene's `vo` line and the text
 * of the generation request that speaks it — a `vo` changed without its avatar
 * script is a caption that no longer matches the audio.
 */
export function checkSingleNode(
  changes: Change[],
  expected: { sceneId: string; allowedPaths: string[] },
): SingleNodeVerdict {
  const problems: string[] = [];
  const scenesTouched = [...new Set(changes.map(c => c.sceneId ?? '(storyboard)'))];
  const pathsTouched = changes.map(c => c.path);
  const allowed = new Set(expected.allowedPaths);

  if (changes.length === 0) {
    problems.push('the patch changed nothing; the value is already what was asked for');
  }

  for (const change of changes) {
    if (change.sceneId === null) {
      problems.push(`${change.path} is outside any scene (edits may not touch meta or the root)`);
      continue;
    }
    if (change.sceneId !== expected.sceneId) {
      problems.push(`${change.path} is in scene ${change.sceneId}, not the targeted ${expected.sceneId}`);
      continue;
    }
    if (!allowed.has(change.path)) {
      problems.push(
        `${change.path} was not the intended field path ` +
        `(intended: ${expected.allowedPaths.join(', ')})`,
      );
    }
  }

  return { ok: problems.length === 0, problems, scenesTouched, pathsTouched };
}
