/**
 * The job server.
 *
 *   npm run ui
 *   npm run ui -- --port 4400
 *
 * Phase 7 step 1: a queue that survives a restart. No screens yet — see
 * `PHASE-7-SPEC.md` §7 for why the order is server first.
 *
 * Try it:
 *
 *   curl -s localhost:4300/api/health
 *   curl -s localhost:4300/api/jobs
 *   curl -s -X POST localhost:4300/api/jobs -H 'content-type: application/json' \
 *        -d '{"prompt":"...","styleProfile":"hype-trailer","durationSec":30}'
 *   curl -s -X POST localhost:4300/api/jobs/<id>/retry
 *   curl -s localhost:4300/api/jobs/<id>/log
 */
import { startServer } from '../src/ui/server.js';
import { killAll } from '../src/ui/runner.js';

const DEFAULT_PORT = 4300;

function parsePort(argv: string[]): number {
  const index = argv.indexOf('--port');
  if (index < 0) return DEFAULT_PORT;
  const value = Number(argv[index + 1]);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`--port needs a number between 1 and 65535, got "${argv[index + 1]}"`);
  }
  return value;
}

const server = startServer(parsePort(process.argv.slice(2)));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    // Children do not go when the parent does. Left alone, a render kept going
    // against a run the next start would offer to retry — two of them writing
    // one directory. See `killAll`.
    const killed = killAll();
    console.log(
      `\nstopping${killed > 0 ? `, and stopping ${killed} running child process(es)` : ''}. ` +
      'Jobs still running will be marked interrupted on the next start.',
    );
    server.close(() => process.exit(0));
  });
}
