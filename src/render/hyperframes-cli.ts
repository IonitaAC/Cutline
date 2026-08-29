/**
 * The one place that knows how to invoke the HyperFrames CLI on this machine.
 *
 * `src/render/render.ts` still carries its own private copy of `npxCommand()`
 * from Phase 1. It is not imported from here on purpose: that file is the render
 * hot path and was not in scope for Phase 6, so it keeps working untouched. When
 * someone next edits it, the five lines there should be deleted in favour of this
 * module — the Windows `.cmd` quirk below is the kind of knowledge that must have
 * exactly one home.
 *
 * ## Why npx and not a dependency
 *
 * HyperFrames is pinned by version string in `package.json`'s scripts rather than
 * installed, so the renderer, the preview server, the gates and the snapshot
 * capture all agree on one build without a lockfile entry. `HYPERFRAMES_VERSION`
 * below is the fourth copy of that string; it cannot be read from `package.json`
 * without parsing the script lines, and a wrong guess would be silent, so it is
 * asserted against the version the CLI reports on every JSON invocation.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fromRoot } from '../util/paths.js';

/**
 * The pinned HyperFrames build.
 *
 * Must match `package.json`'s `dev` / `check` / `render` / `publish` scripts and
 * the default in `src/render/render.ts`. Golden frames are only valid for one
 * HyperFrames version (see `src/qa/environment.ts`), so this string is part of
 * the golden manifest's environment fingerprint.
 */
export const HYPERFRAMES_VERSION = '0.7.70';

/**
 * How to invoke npx without a shell.
 *
 * On Windows `npx` is `npx.cmd`, and since the CVE-2024-27980 fix Node refuses to
 * spawn `.cmd` without `shell: true` (EINVAL). Turning the shell on would mean
 * quoting every argument, and this project's own path contains spaces — precisely
 * where that goes wrong.
 *
 * npm ships `npx-cli.js` next to the node binary, so running it with the current
 * interpreter sidesteps both problems and keeps arguments literal.
 */
export function npxCommand(): { command: string; prefix: string[] } {
  const bundled = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  if (existsSync(bundled)) return { command: process.execPath, prefix: [bundled] };
  return { command: process.platform === 'win32' ? 'npx.cmd' : 'npx', prefix: [] };
}

export interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Raised when the CLI itself could not be run or did not answer in a usable
 * shape — as opposed to running fine and reporting problems with the composition.
 *
 * The distinction is the whole point. `hyperframes check` exits non-zero when the
 * composition has errors, which is a *result*; a missing binary, an npx failure or
 * unparseable output is an *absence of result*, and Phase 6 requires that an
 * absent gate be loud rather than treated as a pass. Same reasoning as
 * `src/plan/llm-planner.ts` throwing instead of falling back to the mock.
 */
export class HyperframesUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HyperframesUnavailableError';
  }
}

/** Runs `hyperframes <args>` from the project root. Never throws on a non-zero exit. */
export function runHyperframes(args: string[], options: { cwd?: string; timeoutMs?: number } = {}): CliResult {
  const npx = npxCommand();
  const result = spawnSync(
    npx.command,
    [...npx.prefix, '--yes', `hyperframes@${HYPERFRAMES_VERSION}`, ...args],
    {
      encoding: 'utf-8',
      maxBuffer: 1 << 26,
      cwd: options.cwd ?? fromRoot('.'),
      ...(options.timeoutMs ? { timeout: options.timeoutMs } : {}),
      // No GEMINI_API_KEY scrubbing here: the callers that could trigger vision
      // analysis pass `--describe false` explicitly. See src/qa/frames.ts.
      env: process.env,
    },
  );

  if (result.error) {
    throw new HyperframesUnavailableError(
      `Could not run hyperframes@${HYPERFRAMES_VERSION}: ${result.error.message}\n` +
      `  command: ${npx.command} ${[...npx.prefix, '--yes', `hyperframes@${HYPERFRAMES_VERSION}`, ...args].join(' ')}`,
    );
  }

  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/**
 * Runs a HyperFrames subcommand that supports `--json` and returns the parsed
 * document alongside the exit status.
 *
 * A non-zero exit is *not* an error here — `check` exits non-zero precisely when
 * it found something, which is the answer we came for. What is an error is
 * finishing without a JSON document, because then nothing was checked and the
 * caller must not be allowed to interpret that as "clean".
 */
export function runHyperframesJson(
  args: string[],
  options: { cwd?: string; timeoutMs?: number } = {},
): { json: unknown; status: number | null; stderr: string } {
  const result = runHyperframes(args, options);
  const json = extractJson(result.stdout);

  if (json === null) {
    throw new HyperframesUnavailableError(
      `hyperframes ${args.join(' ')} produced no JSON document (exit ${result.status}).\n\n` +
      `Nothing was checked. This is not a pass.\n\n` +
      `  stdout (last 800 chars): ${result.stdout.slice(-800) || '(empty)'}\n` +
      `  stderr (last 800 chars): ${result.stderr.slice(-800) || '(empty)'}\n\n` +
      `Most likely causes: no network on the first run of a pinned npx package, a corrupt\n` +
      `npx cache, or a HyperFrames release that changed the flag. Try:\n` +
      `  npx --yes hyperframes@${HYPERFRAMES_VERSION} ${args.join(' ')}`,
    );
  }

  return { json, status: result.status, stderr: result.stderr };
}

/**
 * Pulls the JSON document out of stdout.
 *
 * The CLI sometimes appends an upgrade notice after the document, so a bare
 * `JSON.parse` of the whole stream is not safe. Falls back to the outermost
 * brace pair, which is unambiguous because the notice contains no braces.
 */
function extractJson(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (trimmed === '') return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    /* fall through */
  }

  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first === -1 || last <= first) return null;

  try {
    return JSON.parse(trimmed.slice(first, last + 1));
  } catch {
    return null;
  }
}

/**
 * The Chrome build HyperFrames renders and snapshots with.
 *
 * Read from `hyperframes browser path`, whose answer embeds the version in the
 * puppeteer cache directory name (`…/chrome-headless-shell/win64-146.0.7680.153/…`).
 * There is no `--version` flag and launching the binary to ask costs a process;
 * the path is authoritative because it is the binary that will be launched.
 *
 * Returns null rather than throwing: a missing Chrome is fatal to a *render*, and
 * the render will say so with a better message than this could. Here it only
 * weakens the golden fingerprint, and a null is recorded as a null.
 */
export function chromeVersion(): string | null {
  let result: CliResult;
  try {
    result = runHyperframes(['browser', 'path'], { timeoutMs: 60_000 });
  } catch {
    return null;
  }
  if (result.status !== 0) return null;

  const match = /chrome-headless-shell[\\/](?:[a-z0-9]+-)?(\d+\.\d+\.\d+\.\d+)/i.exec(result.stdout)
    ?? /[\\/](?:[a-z0-9]+-)?(\d+\.\d+\.\d+\.\d+)[\\/]/.exec(result.stdout);
  return match ? match[1]! : null;
}
