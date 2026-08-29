/**
 * The job server — Phase 7, step 1.
 *
 * No UI yet, deliberately. `PHASE-7-SPEC.md` §7 ends step 1 at "prove a job
 * survives a restart", because that property is the one the whole state model
 * rests on and it is far cheaper to get right before there are screens depending
 * on it.
 *
 * Node's own `http`, no framework. This project has exactly one runtime
 * dependency and `CLAUDE.md` asks before adding another; a JSON API over six
 * routes does not need one.
 *
 * ## Local only, and that is not laziness
 *
 * It binds to 127.0.0.1. The server spawns processes and writes into the repo,
 * so exposing it on a network interface would be handing anyone on that network
 * a shell. If it ever needs to be reachable from another machine, that is a
 * deliberate piece of work with authentication in it, not a change of host
 * string.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fromRoot } from '../util/paths.js';
import { JobRequest, isTerminal, type Job } from './job.js';
import { getJob, loadQueue, nextQueued, reconcileOnStartup, removeJob, removeFinished, upsert } from './queue.js';
import { activeCount, cancel, isBusy, MAX_CONCURRENT, runJob } from './runner.js';
import { checkFixtureCoverage } from './coverage.js';
import { clearKey, isKnownProvider, setKey, status as credentialStatus, credentialsPath } from './credentials.js';
import { clearSelection, selectionStatus, setSelection } from './preferences.js';
import { CATALOGUES, CatalogueError, catalogueFor, listCatalogue } from '../adapters/catalogue.js';

/**
 * Credential status plus the per-account selections the Settings screen offers
 * a picker for.
 *
 * Composed here rather than inside `credentials.status()` because
 * `preferences.ts` imports `configDir` from `credentials.ts`, and having
 * credentials import preferences back would make that pair circular. The server
 * is the one place that already depends on both.
 *
 * None of this is secret - a voice id names a voice, not a way in - so unlike
 * the keys it is returned in full.
 */
function credentialView(): unknown[] {
  return credentialStatus().map(provider => ({
    ...provider,
    selections: CATALOGUES
      .filter(c => c.providerId === provider.id)
      .map(c => ({ ...selectionStatus(provider.id, c.field), label: c.label, emptyHint: c.emptyHint })),
  }));
}
import { formOptions, suggestFor, suggestStyle, validateChoices } from './options.js';
import { applyEdit, history, undoEdit, versionsOf, type EditOutcome } from './edit.js';
import { recordVerdict, reviewCases } from './review.js';
import { estimateJob } from './estimate.js';

const HOST = '127.0.0.1';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mp4': 'video/mp4',
  '.json': 'application/json; charset=utf-8',
};

/**
 * Serve one file, refusing anything outside the directory it was asked about.
 *
 * The path comes from a URL, so `../` in it would otherwise read any file the
 * server user can — and this server already spawns processes, so it is not a
 * place to be relaxed about that. Resolving both sides and comparing prefixes is
 * the check that actually holds, rather than filtering the string for '..'.
 */
function serveFile(
  res: http.ServerResponse,
  root: string,
  relative: string,
  rangeHeader?: string,
): boolean {
  const full = path.resolve(root, relative);
  if (!full.startsWith(path.resolve(root) + path.sep) && full !== path.resolve(root)) return false;
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return false;

  const type = MIME[path.extname(full).toLowerCase()] ?? 'application/octet-stream';
  const size = fs.statSync(full).size;

  /*
   * Range requests, without which the preview cannot scrub.
   *
   * A browser seeking inside a `<video>` asks for a byte range and expects 206.
   * Answering 200 with the whole file every time means `currentTime = 7` does
   * nothing at all — the element loads, reports its duration, and then refuses
   * to move. That is exactly what happened here on the first pass, and it is a
   * good example of a defect a screenshot would have passed: the player looked
   * right, the scrubber looked right, and the one thing the screen exists for
   * was broken.
   */
  const match = rangeHeader ? /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim()) : null;
  if (match) {
    const startRaw = match[1];
    const endRaw = match[2];
    // `bytes=-500` means the *last* 500 bytes, not "from 0 to 500".
    const start = startRaw ? Number(startRaw) : Math.max(0, size - Number(endRaw || 0));
    const end = startRaw ? (endRaw ? Math.min(Number(endRaw), size - 1) : size - 1) : size - 1;

    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
      res.writeHead(416, { 'content-range': `bytes */${size}` });
      res.end();
      return true;
    }
    res.writeHead(206, {
      'content-type': type,
      'content-length': end - start + 1,
      'content-range': `bytes ${start}-${end}/${size}`,
      'accept-ranges': 'bytes',
    });
    fs.createReadStream(full, { start, end }).pipe(res);
    return true;
  }

  res.writeHead(200, { 'content-type': type, 'content-length': size, 'accept-ranges': 'bytes' });
  fs.createReadStream(full).pipe(res);
  return true;
}

/**
 * Start the next queued job if there is room.
 *
 * Called after anything that could change the queue. Serial by default — see
 * `MAX_CONCURRENT` in the runner for the measurements behind that.
 */
function pump(): void {
  if (isBusy()) return;
  const job = nextQueued(loadQueue());
  if (!job) return;
  // Deliberately not awaited: the request that triggered this returns
  // immediately, which is the whole point of a queue.
  void runJob(job.id).finally(pump);
}

/**
 * A run id a person can read in a directory listing, and that sorts by time.
 *
 * The timestamp is to the second and the slug comes from the prompt, so two jobs
 * from the same brief in the same second collided — and a collision here is not
 * cosmetic. `runs/<runId>/` is where the storyboard, every version, the reports
 * and `job.log` live, so the second job would overwrite the first's record while
 * the first was still being judged by it. Rare by hand; not rare at all if
 * anyone ever scripts against this API. So the id is checked against the disk and
 * against the queue, and given a suffix rather than being allowed to land twice.
 */
function makeRunId(request: JobRequest): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  const slug = request.prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32) || 'job';

  const base = `ui-${stamp}-${slug}`;
  const taken = new Set(loadQueue().jobs.map(j => j.runId));
  const free = (id: string): boolean => !taken.has(id) && !fs.existsSync(fromRoot('runs', id));

  if (free(base)) return base;
  for (let n = 2; n < 100; n++) {
    if (free(`${base}-${n}`)) return `${base}-${n}`;
  }
  return `${base}-${randomUUID().slice(0, 8)}`;
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(json),
  });
  res.end(json);
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf-8'));
}

function createJob(request: JobRequest): Job {
  const job: Job = {
    id: randomUUID(),
    runId: makeRunId(request),
    request,
    status: 'queued',
    stage: 'waiting',
    createdAt: new Date().toISOString(),
    startedAt: null,
    endedAt: null,
    error: null,
    provenance: null,
    output: null,
    outputStale: false,
    version: 1,
    durationSec: null,
    attempts: 1,
    credits: null,
  };
  upsert(job);
  return job;
}

/**
 * Write an edit's result onto the job.
 *
 * The interesting case is the third one. An edit can land and still leave a cut
 * the linter refuses — that is the ordinary state of affairs while someone is
 * editing *towards* unblocking one — so the status follows the recomposed
 * result rather than staying wherever the job happened to be, and `error` is
 * replaced with what the recompose said. Keeping the old error would show the
 * findings of a composition that no longer exists.
 */
function recordEdit(job: Job, outcome: EditOutcome, verb: 'edited' | 'undone'): void {
  const version = outcome.version ?? job.version;
  const wasBlocked = job.status === 'blocked';

  // The recompose is a fresh verdict on a composition that now exists, so it
  // replaces the old one rather than sitting beside it. A job that was blocked
  // and now composes clean stops being blocked; one that still refuses keeps
  // the refusal, but the *new* one.
  const status = outcome.blocked ? 'blocked' : wasBlocked ? 'done' : job.status;

  const stage = outcome.blocked
    ? `${verb} to v${version} — the new cut is still refused by post-retime lint`
    : wasBlocked
      ? `${verb} to v${version} — this composes clean now; re-render to watch it`
      : `${verb} to v${version} — re-render to see it`;

  upsert({
    ...job,
    status,
    stage,
    outputStale: true,
    version,
    /*
     * The findings follow the status, and only the status they describe.
     *
     * Clearing this unconditionally left a job that had *failed its render* with
     * a red FAILED pill and nothing under it saying why — the edit replaced a
     * blocked composition's findings, which this job never had, and threw away
     * the render error, which is still the true account of the last run. So the
     * old message survives whenever the status it explains does.
     */
    error: outcome.blocked ? tailOf(outcome.log) : status === job.status ? job.error : null,
  });
}

/** Same window the runner keeps on a job, for the same reason: the rest is on disk. */
const tailOf = (log: string): string => log.split('\n').slice(-60).join('\n');

/**
 * Refuse a request that a *website* made on the user's behalf.
 *
 * Binding to 127.0.0.1 keeps other machines out. It does not keep out the
 * browser already running on this one: any page the user visits while the UI is
 * open can issue a cross-origin request to `http://127.0.0.1:4300`.
 *
 * CORS stops such a page **reading** the reply, which is why no key has ever
 * been at risk here — `/api/credentials` returns fingerprints and never a
 * secret. It does not stop the request being *made*. A `POST` with a plain
 * content type is a CORS "simple request": no preflight, sent and acted on.
 *
 * `POST /api/jobs` is the one that matters. Any site could queue a render on
 * this machine — spawning a process tree, and once a paid provider is
 * configured, **spending the user's credits**. The credential writes were
 * already safe by accident rather than design: they are `PUT` and `DELETE`,
 * which browsers preflight and CORS then blocks.
 *
 * Two checks, no dependency:
 *
 * - **`Host` must be one of ours.** This is the DNS-rebinding defence: a page on
 *   `evil.example` whose DNS is re-pointed at 127.0.0.1 becomes same-origin with
 *   this server and CORS stops applying, but the `Host` header still carries the
 *   attacker's name.
 * - **`Origin`, when present, must be ours.** Browsers send it on every
 *   state-changing request, so a cross-site `POST` is identifiable. Absent means
 *   a non-browser client — curl, the test harness — which is not the threat and
 *   stays working.
 */
function refuseCrossSite(req: http.IncomingMessage, port: number): string | null {
  const allowed = new Set([
    `${HOST}:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
  ]);

  const host = req.headers.host;
  if (!host || !allowed.has(host.toLowerCase())) {
    return `Host "${host ?? '(none)'}" is not this server. Open it at http://${HOST}:${port}.`;
  }

  const origin = req.headers.origin;
  if (origin) {
    let originHost: string;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return `Origin "${origin}" is not a URL.`;
    }
    if (!allowed.has(originHost)) {
      return `Origin "${origin}" is another site. This server only answers its own page.`;
    }
  }
  return null;
}

async function route(req: http.IncomingMessage, res: http.ServerResponse, port: number): Promise<void> {
  const refusal = refuseCrossSite(req, port);
  if (refusal) {
    send(res, 403, { error: refusal });
    return;
  }

  const url = new URL(req.url ?? '/', `http://${HOST}`);
  const parts = url.pathname.split('/').filter(Boolean);
  const method = req.method ?? 'GET';

  if (parts[0] !== 'api') {
    // The finished MP4s, so "Open MP4" is a link rather than a file path to
    // copy. Read-only and confined to renders/.
    if (parts[0] === 'renders' && parts[1]) {
      if (serveFile(res, fromRoot('renders'), parts.slice(1).join('/'), req.headers.range)) return;
      send(res, 404, { error: 'No such render' });
      return;
    }
    const asset = parts.length === 0 ? 'index.html' : parts.join('/');
    if (serveFile(res, fromRoot('src', 'ui', 'public'), asset)) return;
    send(res, 404, { error: `No route for ${method} ${url.pathname}` });
    return;
  }

  // GET /api/health
  if (parts[1] === 'health' && method === 'GET') {
    send(res, 200, { ok: true, running: activeCount(), maxConcurrent: MAX_CONCURRENT });
    return;
  }

  // GET /api/options — every choice the form may offer, read from its real owner
  if (parts[1] === 'options' && method === 'GET') {
    send(res, 200, formOptions());
    return;
  }

  // POST /api/suggest-duration — what the brief actually supports
  if (parts[1] === 'suggest-duration' && method === 'POST') {
    const body = (await readBody(req)) as { prompt?: string };
    send(res, 200, suggestFor(body?.prompt ?? ''));
    return;
  }

  /*
   * POST /api/suggest-style — which profile the brief is asking for.
   *
   * Beside `/api/suggest-duration` and with the same contract: a suggestion the
   * user overrides, never a decision taken for them. The bed comes back with it
   * because the two have to agree structurally, not because the prompt mentions
   * music.
   */
  if (parts[1] === 'suggest-style' && method === 'POST') {
    const body = (await readBody(req)) as { prompt?: string; language?: string; styleProfile?: string };
    send(res, 200, suggestStyle(body?.prompt ?? '', body?.language ?? 'en', body?.styleProfile ?? null));
    return;
  }

  /*
   * POST /api/estimate — what it would cost, before anything is queued.
   *
   * Runs the same submit-time refusals first, so the estimate never prices a
   * job the form would reject anyway, and the two screens cannot disagree about
   * what is acceptable.
   */
  if (parts[1] === 'estimate' && method === 'POST') {
    const parsed = JobRequest.safeParse(await readBody(req));
    if (!parsed.success) {
      send(res, 400, { ok: false, error: 'Fill the form in first.', issues: parsed.error.issues });
      return;
    }
    const badChoice = validateChoices(parsed.data);
    if (badChoice) {
      send(res, 200, { ok: false, error: badChoice });
      return;
    }
    send(res, 200, await estimateJob(parsed.data));
    return;
  }

  // GET /api/review — the ten eval cases, their renders and their standing verdicts
  if (parts[1] === 'review' && method === 'GET') {
    send(res, 200, { cases: reviewCases() });
    return;
  }

  /*
   * /api/credentials — whether a provider key is configured, never what it is.
   *
   * GET returns `status()`, which carries `configured`, where it came from, and
   * a last-four fingerprint. It does not carry the key, and there is no route
   * that returns one: a key leaves `credentials.ts` only through `keyFor`, for
   * an adapter about to authenticate. A settings screen that can display a
   * secret is a settings screen that can leak one over a shared screen, a
   * screenshot or a support request.
   */
  if (parts[1] === 'credentials') {
    if (parts.length === 2 && method === 'GET') {
      send(res, 200, { providers: credentialView(), storedAt: credentialsPath() });
      return;
    }
    const provider = parts[2];

    /*
     * `/api/credentials/<provider>/catalogue/<field>` — what this account holds.
     *
     * A GET that reaches out to the provider, which is unusual, and deliberate:
     * listing voices is read-only and unbilled, so it is safe the moment a key
     * exists. It is the answer to "what do I put in this box", which used to be
     * "go and read the provider's docs, then set an environment variable".
     */
    if (provider && isKnownProvider(provider) && parts[3] === 'catalogue' && method === 'GET') {
      const field = parts[4];
      if (field !== 'voiceId' && field !== 'avatarId') {
        send(res, 400, { error: 'field must be voiceId or avatarId.' });
        return;
      }
      if (!catalogueFor(provider, field)) {
        send(res, 404, { error: `${provider} has nothing to list for ${field}.` });
        return;
      }
      try {
        send(res, 200, { items: await listCatalogue(provider, field) });
      } catch (error) {
        // A CatalogueError carries something a person can act on; anything else
        // is a bug and should read like one rather than be dressed up.
        const message = error instanceof CatalogueError
          ? error.message
          : `Could not list: ${(error as Error).message}`;
        send(res, 200, { items: [], error: message });
      }
      return;
    }

    /* `/api/credentials/<provider>/selection/<field>` — store or clear a choice. */
    if (provider && isKnownProvider(provider) && parts[3] === 'selection') {
      const field = parts[4];
      if (field !== 'voiceId' && field !== 'avatarId') {
        send(res, 400, { error: 'field must be voiceId or avatarId.' });
        return;
      }
      if (method === 'PUT') {
        const body = (await readBody(req)) as { value?: unknown };
        if (typeof body.value !== 'string') {
          send(res, 400, { error: 'Send { "value": "…" }.' });
          return;
        }
        const problem = setSelection(provider, field, body.value);
        if (problem) {
          send(res, 400, { error: problem });
          return;
        }
        send(res, 200, { providers: credentialView() });
        return;
      }
      if (method === 'DELETE') {
        clearSelection(provider, field);
        send(res, 200, { providers: credentialView() });
        return;
      }
    }

    if (provider && isKnownProvider(provider)) {
      if (method === 'PUT') {
        const body = (await readBody(req)) as { key?: unknown; field?: unknown };
        if (typeof body.key !== 'string') {
          send(res, 400, { error: 'Send { "key": "…" }.' });
          return;
        }
        // `field` names which half of a key pair this is. Absent means the
        // primary, so every existing caller keeps working unchanged.
        if (body.field !== undefined && body.field !== 'key' && body.field !== 'secret') {
          send(res, 400, { error: 'field must be "key" or "secret".' });
          return;
        }
        const problem = setKey(provider, body.key, body.field ?? 'key');
        if (problem) {
          send(res, 400, { error: problem });
          return;
        }
        send(res, 200, { providers: credentialView() });
        return;
      }
      if (method === 'DELETE') {
        clearKey(provider);
        send(res, 200, { providers: credentialView() });
        return;
      }
    }
    if (provider) {
      send(res, 404, { error: `Unknown provider "${provider}".` });
      return;
    }
  }

  // POST /api/review — record one verdict, append-only
  if (parts[1] === 'review' && method === 'POST') {
    const body = (await readBody(req)) as Record<string, string>;
    const result = recordVerdict({
      caseId: body?.caseId ?? '',
      criterion: body?.criterion ?? '',
      verdict: body?.verdict ?? '',
      reviewer: body?.reviewer ?? '',
      note: body?.note ?? null,
    });
    send(res, result.ok ? 200 : 400, result);
    return;
  }

  /*
   * DELETE /api/jobs — drop every finished job.
   *
   * The queue is a work list, not a history: `runs/<runId>/` keeps the storyboard,
   * the reports and the log, and `renders/` keeps the MP4, so forgetting a row
   * here loses no artifact. Without this the list only ever grows and the thing
   * you are working on sinks under a month of finished work.
   */
  if (parts[1] === 'jobs' && parts.length === 2 && method === 'DELETE') {
    const removed = removeFinished();
    send(res, 200, { removed });
    return;
  }

  // GET /api/jobs · POST /api/jobs
  if (parts[1] === 'jobs' && parts.length === 2) {
    if (method === 'GET') {
      send(res, 200, loadQueue());
      return;
    }
    if (method === 'POST') {
      const parsed = JobRequest.safeParse(await readBody(req));
      if (!parsed.success) {
        send(res, 400, { error: 'Invalid job request', issues: parsed.error.issues });
        return;
      }
      // Cheapest gate first: a name that does not exist costs nothing to catch
      // here and two minutes to discover inside the pipeline.
      const badChoice = validateChoices(parsed.data);
      if (badChoice) {
        send(res, 400, { error: badChoice, issues: [] });
        return;
      }
      /*
       * Then the one that has to plan to answer.
       *
       * A fixture library matches speech on an exact `contentKey` and throws on
       * a miss, so a brief it was never baked for fails *after* planning,
       * linting and fetching footage. That is the same shape as the refusals
       * above and wants the same answer; it just costs a ~200 ms in-process
       * plan to ask. Free for `mock`, which is the common path — see
       * `src/ui/coverage.ts`.
       */
      const uncovered = await checkFixtureCoverage(parsed.data);
      if (uncovered) {
        send(res, 400, { error: uncovered, issues: [] });
        return;
      }
      const job = createJob(parsed.data);
      pump();
      send(res, 201, job);
      return;
    }
  }

  // /api/jobs/:id[/action]
  if (parts[1] === 'jobs' && parts[2]) {
    const job = getJob(parts[2]);
    if (!job) {
      send(res, 404, { error: `No job ${parts[2]}` });
      return;
    }
    const action = parts[3];

    if (!action && method === 'GET') {
      send(res, 200, job);
      return;
    }

    // The full child output, which is the thing worth not swallowing.
    if (action === 'log' && method === 'GET') {
      const file = fromRoot('runs', job.runId, 'job.log');
      const log = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
      send(res, 200, { runId: job.runId, log });
      return;
    }

    if (action === 'retry' && method === 'POST') {
      if (!isTerminal(job.status)) {
        send(res, 409, { error: `Job is ${job.status}; only a finished job can be retried.` });
        return;
      }
      /*
       * A retry is a new attempt at the same request, not a resumption.
       *
       * Same reasoning as `reconcileOnStartup`: partial work is not trusted, it
       * is redone. Assets come from the content-addressed cache, so redoing a
       * compose costs seconds and no credits.
       */
      const body = (await readBody(req)) as { force?: boolean } | null;
      const force = body?.force ?? job.request.force;
      const next: Job = {
        ...job,
        status: 'queued',
        stage: 'waiting',
        startedAt: null,
        endedAt: null,
        error: null,
        attempts: job.attempts + 1,
        request: { ...job.request, force },
      };
      upsert(next);
      pump();
      send(res, 200, next);
      return;
    }

    /*
     * An edit is applied to the *draft* and recomposes; the MP4 is stale until
     * the job is rendered again. Saying so is the point — src/edit/ is explicit
     * that resolved storyboards are build output, so a patch there is lost on
     * the next recompose, and the same logic makes a rendered file a stale view
     * of an edited draft.
     */
    if (action === 'edit' && method === 'POST') {
      if (!isTerminal(job.status)) {
        send(res, 409, { error: `Job is ${job.status}; wait for it to finish before editing.` });
        return;
      }
      const body = (await readBody(req)) as { instruction?: string };
      const instruction = (body?.instruction ?? '').trim();
      if (!instruction) {
        send(res, 400, { error: 'An edit needs an instruction, e.g. `at 0:07 change the text to "X"`.' });
        return;
      }
      const outcome = await applyEdit(job.runId, instruction, job.request.adapters);
      if (outcome.ok) recordEdit(job, outcome, 'edited');
      send(res, outcome.ok ? 200 : 422, outcome);
      return;
    }

    if (action === 'undo' && method === 'POST') {
      const outcome = await undoEdit(job.runId, job.request.adapters);
      // Undo is append-only: it adds a version whose draft is a byte copy of an
      // older one, so the number goes *up* here even though the cut goes back.
      if (outcome.ok) recordEdit(job, outcome, 'undone');
      send(res, outcome.ok ? 200 : 422, outcome);
      return;
    }

    /*
     * The version chain, and only sometimes the narrated form of it.
     *
     * `versionsOf` is a readdir. `history()` spawns tsx and runs `edit.ts
     * --history`, which is worth about half a second — and on a job nobody has
     * edited it prints one row that the version list already carried. So the
     * child only runs when there is a chain to narrate, which is also the only
     * case where its extra column (the op and the instruction that produced each
     * version) says anything the UI cannot work out for itself.
     */
    if (action === 'history' && method === 'GET') {
      const versions = versionsOf(job.runId);
      if (versions.length < 2) {
        send(res, 200, { ok: true, log: '', versions });
        return;
      }
      send(res, 200, { ...(await history(job.runId)), versions });
      return;
    }

    if (!action && method === 'DELETE') {
      if (!isTerminal(job.status)) {
        send(res, 409, { error: `Job is ${job.status}; cancel it before removing it.` });
        return;
      }
      removeJob(job.id);
      send(res, 200, { removed: 1 });
      return;
    }

    if (action === 'cancel' && method === 'POST') {
      const killed = cancel(job.id);
      const next: Job = {
        ...job,
        status: 'cancelled',
        stage: killed ? 'cancelled mid-run' : 'cancelled before it started',
        endedAt: new Date().toISOString(),
      };
      upsert(next);
      pump();
      send(res, 200, next);
      return;
    }
  }

  send(res, 404, { error: `No route for ${method} ${url.pathname}` });
}

export function startServer(port: number): http.Server {
  const { interrupted } = reconcileOnStartup();
  if (interrupted.length > 0) {
    console.log(`\n⚠ ${interrupted.length} job(s) were running when the server last stopped.`);
    for (const job of interrupted) console.log(`  ${job.runId} — ${job.status}, retry to run it again`);
    console.log('  None were resumed: a partially rendered file can look like a finished one.\n');
  }

  const server = http.createServer((req, res) => {
    route(req, res, port).catch(err => {
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    });
  });

  server.listen(port, HOST, () => {
    console.log(`open         http://${HOST}:${port}`);
    console.log(`queue        runs/queue.json · ${loadQueue().jobs.length} job(s)`);
    console.log(`concurrency  ${MAX_CONCURRENT} (see src/ui/runner.ts for why)`);
    console.log('');
    pump();
  });

  return server;
}
