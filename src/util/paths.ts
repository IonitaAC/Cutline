import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** Repo root, resolved from this module rather than from process.cwd(). */
export const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);

export const fromRoot = (...segments: string[]): string =>
  path.join(PROJECT_ROOT, ...segments);

/**
 * Asset paths must be relative and forward-slashed: the composed HTML is loaded
 * by headless Chrome from the project root, and Windows backslashes are not
 * valid in a URL.
 */
export const toWebPath = (p: string): string => p.split(path.sep).join('/');
