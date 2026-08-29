/**
 * The queue screen.
 *
 * Polling, not websockets. A render is minutes long and its stage changes maybe
 * a dozen times, so a two-second poll is a few hundred bytes and needs no
 * reconnection logic, no heartbeat and no second failure mode to reason about
 * when a job is already misbehaving. Revisit if a screen ever needs sub-second
 * feedback; none of them do.
 */

const $ = (id) => document.getElementById(id);
const POLL_MS = 2000;

/* ─────────────── form ─────────────── */

async function loadOptions() {
  const res = await fetch('/api/options');
  const opt = await res.json();

  // `title` carries the blurb, so hovering a profile says what it is for. The
  // labels come from the JSON now rather than from the filename.
  $('styleProfile').innerHTML = opt.styleProfiles
    .map((s) => `<option value="${escape(s.id)}" title="${escape(s.blurb)}">${escape(s.label)}</option>`).join('');

  // "no bed" is a real choice, not an absence: two eval cases run musicBedId
  // null, and without a bed there is no grid to quantise cuts to.
  $('musicBedId').innerHTML = '<option value="">no music</option>' +
    opt.musicBeds.map((m) => `<option value="${m.id}">${m.label}</option>`).join('');

  // The reason comes from the server, because "why can't I pick this" has more
  // than one answer now: a fixture set wants 626 MB of media, a provider set
  // wants an API key, and telling someone to find the wrong one costs them an
  // afternoon.
  const optionHtml = (o) =>
    `<option value="${o.id}" ${o.available ? '' : 'disabled'}>${o.id}${o.available ? '' : ` — ${o.reason || 'unavailable'}`}</option>`;

  $('adapterPreset').innerHTML = opt.adapters.map(optionHtml).join('');
  $('adapterPreset').value = opt.defaultAdapters;

  for (const { kind, providers } of opt.kindProviders) {
    $(kindSelectId(kind)).innerHTML = providers.map(optionHtml).join('');
  }
  applyPreset(opt, opt.defaultAdapters);

  /*
   * The preset is a shortcut, not a separate setting: choosing one fills the
   * three per-kind controls and then stops mattering. Only the three are read
   * when the job is submitted, so there is exactly one source of truth for what
   * will generate — a preset that stayed live alongside them would be a second,
   * and the two would disagree the moment anyone touched a single kind.
   */
  $('adapterPreset').addEventListener('change', () => {
    applyPreset(opt, $('adapterPreset').value);
    describeAdapters(opt);
    warnQuality();
  });

  $('durationSec').min = opt.durationRange.min;
  $('durationSec').max = opt.durationRange.max;

  describeAdapters(opt);

  // `--quality high` is the one setting the pipeline hard-refuses over mock
  // media, so the form says why before the render does.
  const quality = $('quality');
  function warnQuality() {
    const high = quality.value === 'high';
    // Every kind mocked, not the word "mock": a selection that takes real
    // speech and mock picture is still a colour card in a deliverable, and the
    // old string comparison stopped being able to see that.
    const mocked = currentAdapterSpec() === 'mock';
    $('qualityHint').className = high && mocked ? 'hint warn' : 'hint';
    $('qualityHint').textContent = high && mocked
      ? 'The pipeline refuses to publish mock media at high quality — it would be colour cards in a deliverable. Pick real media, or drop to draft.'
      : 'Draft is right for judging pacing, copy and hook — none of them change with encoder effort.';
  }
  quality.addEventListener('change', warnQuality);

  for (const { kind } of opt.kindProviders) {
    $(kindSelectId(kind)).addEventListener('change', () => {
      describeAdapters(opt);
      warnQuality();
    });
  }
  warnQuality();
}

const kindSelectId = (kind) => `provider${kind[0].toUpperCase()}${kind.slice(1)}`;

/** Sets the three per-kind controls to whatever a named preset is made of. */
function applyPreset(opt, presetId) {
  const preset = opt.adapters.find((a) => a.id === presetId);
  if (!preset) return;
  for (const { kind } of opt.kindProviders) {
    const wanted = preset.composition[kind];
    const select = $(kindSelectId(kind));
    if (wanted && [...select.options].some((o) => o.value === wanted)) select.value = wanted;
  }
}

/**
 * What actually gets sent as `adapters`.
 *
 * All three on the mocks collapses to the bare name `mock` rather than
 * `avatar=mock,footage=mock,voice=mock`. The two resolve identically, but
 * `mock` is the string every approved golden already carries in its
 * environment fingerprint, and spelling it the long way would move that field
 * on all ten of them for no gain.
 */
function currentAdapterSpec() {
  const pick = (kind) => $(kindSelectId(kind)).value || 'mock';
  const footage = pick('footage');
  const voice = pick('voice');
  const avatar = pick('avatar');
  if (footage === 'mock' && voice === 'mock' && avatar === 'mock') return 'mock';
  // Sorted by kind, matching `canonicalAdapterSpec` on the server, so the job
  // record and the golden fingerprint have one spelling per selection.
  return `avatar=${avatar},footage=${footage},voice=${voice}`;
}

function describeAdapters(opt) {
  const spec = currentAdapterSpec();

  /*
   * Matched on what is selected, not on the spec string.
   *
   * `avatar=fixture-ltx,footage=fixture-ltx,voice=mock` *is* the `fixture-ltx`
   * preset, and comparing ids could never see that — it showed the raw spec
   * where a sentence describing the media belongs.
   */
  /*
   * Computed before the preset branch, and appended to both.
   *
   * Every paid provider has a named preset — `runway` is
   * `footage=runway, voice=mock, avatar=mock` — so choosing one from the Preset
   * dropdown is the *likeliest* way anyone reaches a real API, and it is the one
   * path that returns early. Building the caution after that branch left the
   * warning showing only for hand-assembled per-kind combinations, which is
   * nobody's first route.
   */
  const untested = opt.kindProviders
    .map(({ kind, providers }) => {
      const found = providers.find((p) => p.id === $(kindSelectId(kind)).value);
      return found && !found.liveVerified ? found.id : null;
    })
    .filter(Boolean);
  const unique = [...new Set(untested)];
  const caution = unique.length > 0
    ? ` — ${unique.join(', ')} ${unique.length === 1 ? 'has' : 'have'} never been called with a real key; ` +
      'this run would be the first.'
    : '';

  const preset = opt.adapters.find((a) =>
    opt.kindProviders.every(({ kind }) => a.composition[kind] === $(kindSelectId(kind)).value));
  if (preset) {
    $('adapterHint').textContent = preset.label + caution;
    return;
  }
  const unavailable = opt.kindProviders
    .map(({ kind, providers }) => {
      const chosen = $(kindSelectId(kind)).value;
      const found = providers.find((p) => p.id === chosen);
      return found && !found.available ? `${kind}: ${found.reason}` : null;
    })
    .filter(Boolean);

  /*
   * Unavailable wins: it is a refusal, and the caution is only a caution. Shown
   * on this screen as well as in Settings because this is where the choice costs
   * money, and whoever pasted the key last week is not necessarily whoever is
   * queueing the job now.
   */
  $('adapterHint').textContent = unavailable.length > 0 ? unavailable.join(' · ') : spec + caution;
}

/**
 * Ask the pipeline what duration this brief supports.
 *
 * Debounced, and never overrides what the user typed — it is a suggestion, per
 * spec §4.1. The allocator throws ContentTooThin rather than stretching two
 * ideas across two minutes, so showing the number here turns a refusal after
 * planning into a hint before it.
 */
/*
 * A pick the user has made is never overwritten.
 *
 * The style and the bed follow the prompt only while nobody has said otherwise.
 * The moment either dropdown is touched by hand it stops moving on its own —
 * a form that keeps undoing your choice as you type is worse than one that
 * suggests nothing, and §4.1's whole contract is "a suggestion the user
 * overrides".
 */
let styleTouched = false;
let musicTouched = false;
$('styleProfile').addEventListener('change', () => { styleTouched = true; });
$('musicBedId').addEventListener('change', () => { musicTouched = true; });

let suggestTimer;
$('prompt').addEventListener('input', () => {
  clearTimeout(suggestTimer);
  suggestTimer = setTimeout(async () => {
    const prompt = $('prompt').value.trim();
    if (prompt.length < 20) return;
    const headers = { 'content-type': 'application/json' };
    const body = JSON.stringify({ prompt, language: $('language').value });
    // The style you have actually chosen goes with the request, so the bed comes
    // back matched to the profile that will run rather than to the one this
    // would have suggested.
    const styleBody = JSON.stringify({
      prompt,
      language: $('language').value,
      styleProfile: styleTouched ? $('styleProfile').value : null,
    });

    const [durationRes, styleRes] = await Promise.all([
      fetch('/api/suggest-duration', { method: 'POST', headers, body }),
      fetch('/api/suggest-style', { method: 'POST', headers, body: styleBody }),
    ]);

    const { suggested } = await durationRes.json();
    const hint = $('suggestHint');
    if (suggested === null) {
      hint.className = 'hint warn';
      hint.textContent = 'This script does not carry enough distinct claims for even 30s. Add material rather than shortening the video.';
    } else {
      hint.className = 'hint';
      hint.innerHTML = `This script supports about <b>${suggested}s</b>. Override it if you disagree.`;
    }

    const style = await styleRes.json();
    const styleHint = $('styleHint');
    if (style.suggested && !styleTouched) $('styleProfile').value = style.suggested;
    // The bed follows the profile because the two must agree structurally, not
    // because the prompt mentioned music. See suggestStyle.
    if (style.musicBedId && !musicTouched) $('musicBedId').value = style.musicBedId;
    styleHint.className = 'hint';
    styleHint.textContent = styleTouched && style.suggested
      ? `This brief reads as ${style.why} You picked one, so it was left alone.`
      : style.why;
  }, 400);
});

/** Exactly the body `POST /api/jobs` takes, so the estimate prices the real job. */
function formBody() {
  return {
    prompt: $('prompt').value.trim(),
    styleProfile: $('styleProfile').value,
    durationSec: Number($('durationSec').value),
    musicBedId: $('musicBedId').value || null,
    adapters: currentAdapterSpec(),
    language: $('language').value,
    aspect: $('aspect').value,
    quality: $('quality').value,
  };
}

/**
 * What it will cost, asked for deliberately — spec §4.1.
 *
 * On a button rather than on every keystroke. Answering means running the
 * planner, which is 224 ms and no spend, but it is still a real piece of work and
 * this is the question you ask once, immediately before committing to it.
 *
 * The two numbers are kept apart on purpose. **Credits to spend** is what
 * `runAdapters` will count and what its ceiling will refuse; **cold** is what the
 * same piece costs with an empty cache. They differ by the whole value of the
 * content-addressed cache, and on a warm cache the first is routinely 0 while the
 * second is in the hundreds. Showing only one of them would either hide the bill
 * or invent it.
 */
$('estimateBtn').addEventListener('click', async () => {
  const btn = $('estimateBtn');
  const box = $('estimate');
  if (!$('prompt').value.trim()) { $('prompt').focus(); return; }
  btn.disabled = true;
  box.innerHTML = '<div class="est">Planning it to find out…</div>';
  try {
    const res = await fetch('/api/estimate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(formBody()),
    });
    box.innerHTML = estimateHtml(await res.json());
  } catch {
    box.innerHTML = '<div class="est">The server did not answer.</div>';
  } finally {
    btn.disabled = false;
  }
});

function estimateHtml(e) {
  if (!e.ok) {
    return `<div class="est"><b>Nothing to price yet.</b><div class="why">${escape(e.error ?? 'The planner refused this brief.')}</div></div>`;
  }

  const free = e.credits === 0;
  // Either ceiling refuses the run, so either one makes this "over".
  const over = e.overCeiling || e.overUsdCeiling;
  const tone = over ? 'over' : free ? 'free' : 'spend';

  /*
   * `$X+` when part of the run could not be priced.
   *
   * Several providers publish no per-call price, so their generations
   * contribute nothing to the dollar total. Showing that partial sum as a plain
   * figure is how someone reads "$2.05" for a run that also contains four
   * unpriced shots and concludes the run costs two dollars.
   */
  const money = e.usd === null
    ? ''
    : ` · $${e.usd}${e.unpricedGenerations > 0 ? '+' : ''}`;

  const headline = e.overUsdCeiling
    ? `$${e.usd} — over the $${e.usdCeiling} ceiling`
    : e.overCeiling
      ? `${e.credits} credits — over the ${e.ceiling} ceiling`
      : free ? 'Free to run' : `${e.credits} credits${money}`;

  const unpricedNote = e.unpricedGenerations > 0 && e.usd !== null
    ? ` ${e.unpricedGenerations} of them come from a provider that publishes no per-call price, so the real total is higher than $${e.usd}.`
    : '';

  const why = e.overUsdCeiling
    ? `The generation runner refuses above $${e.usdCeiling} rather than trimming, so this would stop before submitting anything. Shorten the piece, or pick a cheaper provider.`
    : e.overCeiling
    ? `The generation runner refuses above ${e.ceiling} rather than trimming, so this would stop before submitting anything. Shorten the piece.`
    : free
      ? e.cached === e.requests
        ? 'Every asset this needs is already in the content-addressed cache, so nothing would be generated and nothing would be spent. Only the render costs time.'
        : 'This adapter set generates locally and prices at zero. The render still costs time.'
      : `${e.generate} asset(s) would be generated. The same piece from an empty cache is ${e.creditsIfCold} credits.${unpricedNote}`;

  const kinds = e.byKind.length
    ? e.byKind.map((k) => `<dt>${escape(k.kind)}</dt><dd>${k.generate} × · ${k.credits} credits</dd>`).join('')
    : '';

  return `<div class="est">
    <div class="big ${tone}">${escape(headline)}</div>
    <dl>
      <dt>scenes</dt><dd>${e.scenes}</dd>
      <dt>assets</dt><dd>${e.requests} needed · ${e.cached} cached · ${e.generate} to generate</dd>
      ${kinds}
      <dt>cold cache</dt><dd>${e.creditsIfCold} credits</dd>
    </dl>
    <div class="why">${escape(why)}${e.attempts > 1 ? ` The planner needed ${e.attempts} attempts, correcting itself against the schema — normal, and free.` : ''}</div>
  </div>`;
}

$('jobForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('submitBtn');
  btn.disabled = true;
  try {
    const body = formBody();
    const res = await fetch('/api/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await res.json();
      alert(`Rejected: ${err.error}\n\n${(err.issues || []).map((i) => `${i.path.join('.')}: ${i.message}`).join('\n')}`);
      return;
    }
    await refresh();
  } finally {
    btn.disabled = false;
  }
});

/* ─────────────── queue ─────────────── */

const RUNNING = ['composing', 'rendering'];
const escape = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function elapsed(job) {
  if (!job.startedAt) return '';
  const end = job.endedAt ? new Date(job.endedAt) : new Date();
  const s = Math.max(0, Math.round((end - new Date(job.startedAt)) / 1000));
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

/**
 * An estimate, labelled as one.
 *
 * 3.10s of wall clock per second of video, measured on the rendering machine,
 * plus about a quarter again for gates, audio and mux. Spec §2: show the stage
 * and an honest range, never a percentage — a made-up bar over a six-minute
 * render teaches the user the estimate is a lie.
 */
function estimate(job) {
  const secs = job.request.durationSec;
  if (!secs) return '';
  const total = Math.round(secs * 3.1 * 1.25);
  return `~${Math.floor(total / 60)}m ${String(total % 60).padStart(2, '0')}s`;
}

/**
 * Failures this project has already diagnosed, said in one sentence.
 *
 * The pipeline's own messages are good and are never replaced — the full log is
 * always one click below. What they are not is *short*: the frame-extraction
 * abort arrives wrapped in sixty lines of HyperFrames trace JSON, and the one
 * line that matters ("captured 0 of expected 33 frames") is somewhere in the
 * middle of it. This is the most common failure on the rendering machine, it has
 * been reproduced three times across two session logs, and an identical retry
 * cleared it every time. A person who does not already know that reads the trace
 * and concludes the tool is broken.
 *
 * Matching on a message is a thing that rots, so it degrades to the generic
 * heading rather than to a wrong one.
 */
const KNOWN_FAILURES = [
  {
    match: /captured \d+ of expected \d+ frames/,
    title: 'Frame extraction came up short — this is memory, not your cut.',
    body:
      'HyperFrames refuses to encode a clip whose frames it could not extract, because the ' +
      'MP4 would render that clip blank while every check still passed. On this machine that ' +
      'has meant memory pressure every time it has happened, and an identical retry has ' +
      'cleared it every time. Press Retry — nothing needs changing first.',
  },
  {
    match: /picture and sound are different versions/,
    title: 'The picture on disk was built from a different version than the sound.',
    body:
      'This run has been edited, and the composition and the storyboard have drifted apart. ' +
      'Retry recomposes the version the job is actually on, which is the fix — the pipeline ' +
      'refuses rather than shipping the mismatch, because an edit to caption text leaves the ' +
      'duration identical and no other check would catch it.',
  },
];

/**
 * Pull the linter's own findings back out of the log.
 *
 * Spec §6 asks the blocked screen for the rule and the scene, and for warnings
 * to be "a separate, quieter list" that does not look like errors. The log has
 * all of that and destroys the distinction: on a 75s piece the one blocking line
 * arrives after sixty lines of repair accounting and is followed by eight
 * warnings in the same grey, so the thing to act on is the least visible thing
 * on screen.
 *
 * Reading the pipeline's format is a thing that rots, so a miss degrades to the
 * raw log — which is still there, one fold down — rather than to a wrong list.
 */
function lintFindings(text) {
  const errors = [];
  const warnings = [];
  const seen = new Set();
  for (const line of String(text ?? '').split('\n')) {
    const m = /^\s*([✗⚠])\s+([a-z][\w.-]*)\s+(s\d+):\s*(.+)$/.exec(line);
    if (!m) continue;
    const key = `${m[1]}${m[2]}${m[3]}`;
    if (seen.has(key)) continue;   // pre-generation and post-retime both report
    seen.add(key);
    (m[1] === '✗' ? errors : warnings).push({ rule: m[2], scene: m[3], message: m[4] });
  }
  return { errors, warnings };
}

function findingList(items) {
  const ul = document.createElement('ul');
  ul.className = 'findings';
  for (const f of items) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="rule">${escape(f.rule)}</span> <span class="scene">${escape(f.scene)}</span><br>${escape(f.message)}`;
    ul.appendChild(li);
  }
  return ul;
}

function explainFailure(job) {
  const known = job.error ? KNOWN_FAILURES.find((k) => k.match.test(job.error)) : null;
  if (job.status === 'blocked') {
    return {
      title: 'The linter refused this cut.',
      body:
        'The storyboard and the picture were written, so there is something to look at and a ' +
        'decision to make. Most blocked jobs are a rhythm nit nobody watching would notice.',
    };
  }
  if (known) return known;
  return { title: 'This did not finish.', body: '' };
}

function render(job) {
  const running = RUNNING.includes(job.status);
  const el = document.createElement('div');
  el.className = 'job';

  const bits = [job.request.styleProfile, `${job.request.durationSec}s`];
  if (job.durationSec) bits.push(`landed ${job.durationSec}s`);
  if (job.attempts > 1) bits.push(`attempt ${job.attempts}`);
  // Zero today on mock and fixtures. Shown anyway — a number that first appears
  // on the day real credentials arrive is one nobody has seen be correct.
  if (job.credits !== null) bits.push(`${job.credits} credit${job.credits === 1 ? '' : 's'}`);

  el.innerHTML = `
    <div class="job-top">
      <div class="job-title">${escape(job.request.prompt.slice(0, 90))}${job.request.prompt.length > 90 ? '…' : ''}</div>
      <span class="pill ${job.status}">${job.status}</span>
    </div>
    <div class="job-meta">${escape(bits.join(' · '))}</div>
    <div class="job-stage">${escape(job.stage)}${running ? ` — ${elapsed(job)} of ${estimate(job)}` : (job.endedAt ? ` — took ${elapsed(job)}` : '')}</div>
    ${job.provenance ? `<div class="job-meta" style="margin-top:5px">media: ${escape(job.provenance)}</div>` : ''}
  `;

  // An edited job is `done` and its file is real — it is just a view of a cut
  // that has moved on. Saying which is the difference between "watch this" and
  // "watch this, knowing it is not what you just changed".
  if (job.outputStale && job.output) {
    const note = document.createElement('div');
    note.className = 'notice stale';
    note.innerHTML =
      `<b>The MP4 is one edit behind.</b> The draft is on v${job.version}; the file you can watch ` +
      'was rendered before that. Re-render to catch it up — the assets are cached, so it costs no credits.';
    el.appendChild(note);
  }

  if (job.error) {
    const { title, body } = explainFailure(job);
    const notice = document.createElement('div');
    notice.className = `notice ${job.status === 'blocked' ? 'blocked' : 'failed'}`;

    const head = document.createElement('div');
    head.innerHTML = `<b>${escape(title)}</b>${body ? ` ${escape(body)}` : ''}`;
    notice.appendChild(head);

    const { errors, warnings } = lintFindings(job.error);
    if (errors.length > 0) notice.appendChild(findingList(errors));
    if (warnings.length > 0) {
      // Folded, and counted rather than listed, because there are legitimately a
      // lot: `text.readable-after-entrance` alone fires on a dozen shots in a
      // long piece. Spec §6 — they must not look like errors.
      const d = document.createElement('details');
      d.innerHTML = `<summary>${warnings.length} warning(s) — none of these blocked anything</summary>`;
      d.appendChild(findingList(warnings));
      notice.appendChild(d);
    }

    // The pipeline's own message, kept whole and folded away.
    const raw = document.createElement('details');
    raw.innerHTML = '<summary>What the pipeline said</summary>';
    const pre = document.createElement('pre');
    pre.textContent = job.error;
    raw.appendChild(pre);
    notice.appendChild(raw);

    el.appendChild(notice);
  }

  const actions = document.createElement('div');
  actions.className = 'job-actions';

  if (running || job.status === 'queued') {
    actions.appendChild(button('Cancel', 'ghost', () => post(`/api/jobs/${job.id}/cancel`)));
  } else {
    // Same endpoint either way; the word changes because the intent does. After
    // an edit this is the button that shows you the edit, and "Retry" reads like
    // something went wrong.
    const label = job.outputStale ? 'Re-render' : 'Retry';
    actions.appendChild(button(label, job.outputStale ? '' : 'ghost', () => post(`/api/jobs/${job.id}/retry`, {})));
  }
  if (job.status === 'blocked') {
    // The spec calls this out by name: forcing is one click and says what it is.
    actions.appendChild(button('Render it anyway', 'ghost', () => post(`/api/jobs/${job.id}/retry`, { force: true })));
  }
  if (!running && job.status !== 'queued') {
    actions.appendChild(button('Remove', 'ghost', async () => {
      await fetch(`/api/jobs/${job.id}`, { method: 'DELETE' });
    }));
    const b = document.createElement('button');
    // A blocked job has no MP4 and is not a failure, so neither existing label
    // fitted it: spec §6 wants "edit the storyboard" to be reachable from here.
    b.textContent = job.output ? 'Preview & edit'
      : job.status === 'blocked' ? 'Look at it & edit'
        : 'What happened';
    // One accent button per card. On a stale job "Re-render" is the thing to do
    // next, so this steps back rather than competing with it.
    b.className = (job.output && !job.outputStale) || job.status === 'blocked' ? '' : 'ghost';
    b.addEventListener('click', () => openPreview(job));
    actions.appendChild(b);
    if (job.output) actions.appendChild(downloadLink(job));
  }
  el.appendChild(actions);
  return el;
}

/* ─────────────── preview and edit ─────────────── */

const dlg = $('previewDlg');
$('dlgClose').addEventListener('click', () => dlg.close());
// Pause the video on close, or it keeps playing behind the backdrop.
dlg.addEventListener('close', () => { const v = dlg.querySelector('video'); if (v) v.pause(); });

const stamp = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

/**
 * Preview the rendered MP4, not the composition.
 *
 * Spec §4.3 pointed at the HyperFrames preview, and that turned out to be the
 * wrong tool for this screen: it drives one project directory, not one run, so
 * previewing a specific job would mean recomposing to the project root first.
 * More importantly the MP4 *is* the deliverable — a timestamp picked here is the
 * timestamp an edit will act on, and it is what a reviewer is judging.
 *
 * A blocked job has no MP4 but did write index.html, so it gets the linter's
 * message and the full child log instead. That is the thing worth reading.
 */
/*
 * One at a time. This function clears the dialog and then awaits two fetches, so
 * a second call landing in that window clears the body out from under the first
 * and both then append into it — leaving two edit boxes sharing one id, of which
 * `querySelector` reads the one the user is not typing in. A double click is all
 * it takes, and the button is not disabled anywhere.
 */
let previewToken = 0;

async function openPreview(job) {
  const token = ++previewToken;
  $('dlgTitle').textContent = job.request.prompt.slice(0, 70) + (job.request.prompt.length > 70 ? '…' : '');
  const body = $('dlgBody');
  body.textContent = '';
  delete dlg.dataset.caseId;   // this is a job, not a review case
  // Open first. Everything below reads from disk or spawns a child, and a button
  // that does nothing for half a second reads as a button that did not work.
  if (!dlg.open) dlg.showModal();
  const stale = () => token !== previewToken;

  let video = null;

  if (job.output) {
    if (job.outputStale) {
      const warn = document.createElement('div');
      warn.className = 'notice stale';
      warn.style.margin = '0 0 12px';
      warn.innerHTML =
        `<b>This is the previous render.</b> The draft has since moved to v${job.version}. ` +
        'Nothing below is wrong to look at — it is just the cut you edited, not the cut you edited it into.';
      body.appendChild(warn);
    }
    video = document.createElement('video');
    video.src = `/${job.output}`;
    video.controls = true;
    video.preload = 'metadata';
    body.appendChild(video);

    const scrub = document.createElement('div');
    scrub.className = 'scrub';
    const range = document.createElement('input');
    range.type = 'range'; range.min = 0; range.step = 0.04; range.value = 0;
    const label = document.createElement('span');
    label.className = 'stamp'; label.textContent = '0:00';
    scrub.append(label, range);
    body.appendChild(scrub);

    video.addEventListener('loadedmetadata', () => { range.max = video.duration; });
    video.addEventListener('timeupdate', () => {
      if (document.activeElement !== range) range.value = video.currentTime;
      label.textContent = stamp(video.currentTime);
    });
    range.addEventListener('input', () => {
      video.currentTime = Number(range.value);
      label.textContent = stamp(video.currentTime);
    });
    // Pre-fill the edit box with wherever the scrubber was left, once there is
    // an edit box to pre-fill. Wired below, after the history call decides.
    range.addEventListener('change', () => setStampInto(body, video));

    // Here as well as on the card, because this is where the decision is made:
    // you have just watched it, and approving a draft means taking it away.
    const take = document.createElement('div');
    take.className = 'takeit';
    take.appendChild(downloadLink(job));
    const where = document.createElement('span');
    where.className = 'cost';
    where.style.margin = '0';
    where.textContent = job.output;
    take.appendChild(where);
    body.appendChild(take);
  }

  /*
   * The version chain, and whether there is anything here to edit at all.
   *
   * Cheap now — the server only spawns `edit.ts --history` when there is more
   * than one version, and the readdir it always does is the answer to the
   * question this line is really asking: does a storyboard exist on disk?
   */
  const hist = await (await fetch(`/api/jobs/${job.id}/history`)).json();
  if (stale()) return;
  const versions = hist.versions ?? [];

  /*
   * The edit box, for anything with a storyboard behind it.
   *
   * It used to require an MP4, which quietly excluded the one state spec §6 is
   * entirely about: a `blocked` job has a draft, a resolved storyboard and an
   * index.html, and "edit the storyboard" is the first of the two buttons that
   * section asks for. It also meant an edited job — which drops its output until
   * it is rendered again — could not be edited a second time or undone at all.
   *
   * scripts/edit.ts parses a plain sentence and refuses rather than guessing, so
   * the instruction is passed through verbatim; the UI does not try to build a
   * structured command out of it.
   */
  if (versions.length > 0) {
    const editWrap = document.createElement('div');
    editWrap.innerHTML = `
      <label style="margin-top:16px"><span>Edit at a timestamp</span></label>
      <div class="editrow">
        <input id="editInput" placeholder='at 0:07 change the text to "X"'>
        <button id="editBtn">Apply</button>
        <button id="undoBtn" class="ghost">Undo</button>
      </div>
      <div class="cost" id="editCost">A text change invalidates no cache keys. Changing a VO line or a footage prompt invalidates one.</div>
      <div id="editLog"></div>`;
    body.appendChild(editWrap);

    /*
     * Where a refusal goes.
     *
     * `edit.ts` refuses precisely — "the scene is already at weight short; there
     * is nothing below it" — and the first version of this screen threw that
     * away, showing the word "Refused." and appending the reason as an untitled
     * block at the very bottom of the dialog, *below* the pipeline log from the
     * original render. So the answer to "why not?" was the furthest thing on
     * screen from the box that asked. It replaces itself, too: three rejected
     * attempts used to leave three stacked logs with nothing saying which was
     * which.
     */
    const showEditLog = (text) => {
      const box = body.querySelector('#editLog');
      box.textContent = '';
      if (!text) return;
      const pre = document.createElement('pre');
      pre.className = 'log';
      pre.style.marginTop = '10px';
      pre.textContent = String(text).trim();
      box.appendChild(pre);
    };

    body.querySelector('#editInput').addEventListener('focus', () => setStampInto(body, video));

    body.querySelector('#editBtn').addEventListener('click', async (e) => {
      const input = body.querySelector('#editInput');
      const cost = body.querySelector('#editCost');
      e.target.disabled = true;
      cost.textContent = 'applying…';
      const res = await fetch(`/api/jobs/${job.id}/edit`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ instruction: input.value }),
      });
      const out = await res.json();
      cost.innerHTML = editMessage(out);
      // A landed edit whose recompose is still blocked has a log worth reading:
      // it holds the findings for the cut that now exists.
      showEditLog(out.ok && out.clean ? '' : out.log);
      e.target.disabled = false;
      await refresh();
    });

    body.querySelector('#undoBtn').addEventListener('click', async (e) => {
      e.target.disabled = true;
      const res = await fetch(`/api/jobs/${job.id}/undo`, { method: 'POST' });
      const out = await res.json();
      body.querySelector('#editCost').innerHTML = editMessage(out, 'Undone');
      showEditLog(out.ok && out.clean ? '' : out.log);
      e.target.disabled = false;
      await refresh();
    });
  }

  /*
   * The chain itself, in the pipeline's own words.
   *
   * `edit.ts --history` names the op and the instruction behind every version —
   * "set-text on s4" and the sentence that produced it — and this screen used to
   * fetch exactly that and throw it away, keeping only the count. It is the one
   * place the append-only design is legible: undo does not remove v2, it adds a
   * v3 whose draft is a byte copy of v1.
   */
  if (versions.length > 1) {
    const h = document.createElement('div');
    h.className = 'cost';
    h.style.marginTop = '14px';
    h.innerHTML = `Draft versions on disk: <b>v${versions.slice().reverse().join(', v')}</b>.`;
    body.appendChild(h);
    if (hist.log) appendLog(body, hist.log.trim(), 'Edit history');
  }

  // The full child output, always available — this is the thing render-review.ts
  // used to swallow.
  const logRes = await fetch(`/api/jobs/${job.id}/log`);
  const { log } = await logRes.json();
  if (stale()) return;
  if (log) appendLog(body, log, job.output ? 'Pipeline log' : 'What the pipeline said');
}

/**
 * Put the scrubber's timestamp into an empty edit box.
 *
 * Only when empty — half-typed text is not something to overwrite. A job with no
 * render to scrub (a blocked one) still gets the sentence shape, just from 0:00,
 * because the shape is most of what the box is teaching.
 */
/**
 * Three outcomes, said as three different things.
 *
 * The middle one is the one that used to be missing. An edit that lands and
 * leaves a cut the linter still refuses is not a refused edit — it is progress
 * on a blocked job, which is the exact situation §6 sends you here for — and
 * reporting it as "Refused, nothing was changed" was false about a file that
 * had already been written.
 */
function editMessage(out, verb = 'Applied') {
  if (!out.ok) return '<span style="color:var(--bad)">Refused — nothing was changed.</span>';
  const cost = `<b>${out.invalidated ?? 0}</b> cache key(s) invalidated`;
  const draft = `the draft is on <b>v${out.version ?? '?'}</b>`;
  if (out.blocked) {
    return `${verb}, and ${draft} — ${cost}. The recomposed cut is still refused by the linter; ` +
      'the findings below are for that new cut, not the old one.';
  }
  if (!out.clean) {
    return `${verb}, and ${draft} — ${cost}. The recompose that follows an edit did not finish, ` +
      'though, so what is on disk is the new draft over the old picture. The log is below.';
  }
  return `${verb}. Now ${draft}, ${cost}. Close this and press Re-render to see it.`;
}

function setStampInto(body, video) {
  const input = body.querySelector('#editInput');
  if (!input || input.value) return;
  input.value = `at ${stamp(video ? video.currentTime : 0)} change the text to ""`;
}

function appendLog(body, text, title) {
  if (title) {
    const h = document.createElement('label');
    h.style.marginTop = '16px';
    h.innerHTML = `<span>${title}</span>`;
    body.appendChild(h);
  }
  const pre = document.createElement('pre');
  pre.className = 'log';
  pre.textContent = text;
  body.appendChild(pre);
  pre.scrollTop = pre.scrollHeight;
}

/**
 * Take the file away — the last item in `implementation_plan.md` §15's own
 * sentence for this phase, and in `documentare_tool_editare_ai.md`'s.
 *
 * The server has served `/renders/` since step 1 and `server.ts` even carries a
 * comment about *"'Open MP4' is a link rather than a file path to copy"*, but
 * nothing ever rendered that link. The only ways out were the `<video>` context
 * menu and knowing the URL, which is a file path to copy wearing a hat.
 *
 * An `<a download>` rather than a fetch-and-blob: the file is same-origin, it is
 * already streamed with Range support, and letting the browser do it means a
 * 90 MB render never lands in a tab's memory on a machine that has none spare.
 *
 * The label tells the truth when the draft has moved on. Offering it anyway is
 * right — the previous render is the only thing there is to show anyone until
 * the next one finishes — but it must not be offered as the current cut.
 */
function downloadLink(job) {
  const a = document.createElement('a');
  a.className = 'btn ghost';
  a.href = `/${job.output}`;
  a.download = job.output.split('/').pop();
  a.textContent = job.outputStale ? 'Download (previous render)' : 'Download';
  return a;
}

function button(text, cls, onClick) {
  const b = document.createElement('button');
  b.textContent = text;
  if (cls) b.className = cls;
  b.addEventListener('click', async () => { b.disabled = true; await onClick(); await refresh(); });
  return b;
}

async function post(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) alert((await res.json()).error);
}

async function refresh() {
  try {
    const [queueRes, healthRes] = await Promise.all([fetch('/api/jobs'), fetch('/api/health')]);
    const { jobs } = await queueRes.json();
    const health = await healthRes.json();
    $('serverInfo').textContent = `${health.running} running · ${health.maxConcurrent} at a time`;

    const list = $('queue');
    $('queueCount').textContent = jobs.length ? `(${jobs.length})` : '';
    if (jobs.length === 0) {
      list.innerHTML = '<div class="empty">Nothing queued yet.</div>';
      return;
    }
    list.textContent = '';

    // The queue is a work list, not a history — runs/ and renders/ keep
    // everything, so clearing a row loses nothing that took minutes to make.
    const finished = jobs.filter((j) => !RUNNING.includes(j.status) && j.status !== 'queued').length;
    if (finished > 1) {
      const bar = document.createElement('div');
      bar.className = 'toolbar';
      bar.appendChild(button(`Clear ${finished} finished`, 'ghost', async () => {
        await fetch('/api/jobs', { method: 'DELETE' });
      }));
      list.appendChild(bar);
    }

    for (const job of [...jobs].reverse()) list.appendChild(render(job));
  } catch {
    $('serverInfo').textContent = 'server unreachable';
  }
}

/* ─────────────── review ─────────────── */

/**
 * The two criteria nothing can measure.
 *
 * This screen exists because the CLI makes you hold the video and the verdict in
 * different places: the render is in a media player, the case id is in a report,
 * and the two are joined by retyping. Putting the video next to the two buttons
 * is the whole value. The ledger underneath is unchanged — same append-only
 * file, same subject hash, same stale detection.
 */
const CRITERION_LABEL = {
  'style-consistent': 'Reads as one piece',
  'hook-lands': 'The hook lands',
};

let showing = 'queue';
$('tabQueue').addEventListener('click', () => switchTo('queue'));
$('tabReview').addEventListener('click', () => switchTo('review'));
$('tabSettings').addEventListener('click', () => switchTo('settings'));
// Which tab you are on survives a reload, and is a link you can send someone.
// A review pass is twenty verdicts long and a refresh used to drop you back on
// the queue every time.
const screenFor = hash => (hash === '#review' ? 'review' : hash === '#settings' ? 'settings' : 'queue');
window.addEventListener('hashchange', () => switchTo(screenFor(location.hash)));

function switchTo(which) {
  showing = which;
  for (const [tab, panel] of [['tabQueue', 'queue'], ['tabReview', 'review'], ['tabSettings', 'settings']]) {
    $(tab).classList.toggle('on', panel === which);
    $(tab).setAttribute('aria-selected', String(panel === which));
    $(panel).hidden = panel !== which;
  }
  if (location.hash !== `#${which}`) history.replaceState(null, '', `#${which}`);
  // Coming back to a queue that has been running for a minute should not show a
  // minute-old picture of it while the next poll comes round.
  if (which === 'review') loadReview();
  else if (which === 'settings') loadCredentials();
  else refresh();
}

/* ─────────────── settings: provider API keys ─────────────── */

/*
 * The panel never receives a key, so it cannot show one. `GET /api/credentials`
 * answers whether each provider is configured, which of the two sources
 * answered, and the last four characters — enough to tell your own keys apart
 * and no more.
 */
async function loadCredentials() {
  const res = await fetch('/api/credentials');
  const data = await res.json();
  $('credHint').textContent =
    `Keys are stored on this machine only, at ${data.storedAt}. They are never sent anywhere by this tool, ` +
    'and are not shown again after saving. An environment variable, where one is set, wins over the stored file.';
  renderCredentials(data.providers);
}

/*
 * Grouped by the pipeline's three asset kinds, in the order a brief consumes
 * them, rather than listed flat.
 *
 * Eight vendor names in a column does not answer the question a person actually
 * arrives with, which is "which of these do I need for what I am making". The
 * kinds do: someone who only wants real speech can find the one field that
 * matters and ignore the other seven.
 */
const CREDENTIAL_GROUPS = [
  ['footage', 'Footage — text to video'],
  ['voice', 'Voice — text to speech'],
  ['avatar', 'Avatar — talking head'],
];

/*
 * Said once, with weight, above the cards.
 *
 * Every adapter here was written against the provider's own published reference
 * and proved against stubs. That catches shape errors and money-rule violations;
 * it cannot catch a field the provider renamed last month. A settings screen
 * that lists eight providers identically implies all eight have been used, and
 * the first person to paste a key finds out otherwise while spending their own
 * credits.
 *
 * Informs, never blocks: somebody has to make the first call, and a gate here
 * would make that impossible.
 */
function unverifiedNotice(providers) {
  const unverified = providers.filter(p => !p.liveVerified);
  if (unverified.length === 0) return null;

  const note = document.createElement('p');
  note.className = 'hint warn';
  const who = unverified.length === providers.length
    ? 'None of these providers has'
    : `${unverified.map(p => p.label).join(', ')} ${unverified.length === 1 ? 'has' : 'have'}`;
  note.textContent =
    `${who} ever been called with a real key. Each adapter is written against the provider's ` +
    'published API reference and tested against stubs, so the request shape is right — but nothing ' +
    'has confirmed it against the live service. Whoever goes first should start with a short piece ' +
    'and watch the spend.';
  return note;
}

function renderCredentials(providers) {
  const list = $('credList');
  list.textContent = '';

  const notice = unverifiedNotice(providers);
  if (notice) list.append(notice);

  const shown = new Set();
  for (const [kind, heading] of CREDENTIAL_GROUPS) {
    const inKind = providers.filter(p => (p.kinds || []).includes(kind));
    if (inKind.length === 0) continue;

    const h = document.createElement('h3');
    h.className = 'credGroup';
    h.textContent = heading;
    list.append(h);

    for (const p of inKind) {
      shown.add(p.id);
      list.append(credentialCard(p));
    }
  }

  /*
   * A provider whose `kinds` matches no group must not silently vanish. A key
   * field that does not render is indistinguishable from a provider nobody
   * supports, and this repo has already shipped one file that was missing for a
   * whole phase precisely because nothing said so.
   */
  const ungrouped = providers.filter(p => !shown.has(p.id));
  if (ungrouped.length > 0) {
    const h = document.createElement('h3');
    h.className = 'credGroup';
    h.textContent = 'Other';
    list.append(h);
    for (const p of ungrouped) list.append(credentialCard(p));
  }
}

/*
 * One card per provider, and one input row per field it needs.
 *
 * Most providers are a single bearer token. Higgsfield is not — it authenticates
 * as `Key <id>:<secret>` — so the card renders a row per field
 * rather than assuming one. `Remove` stays a single button because the halves
 * are removed together: an orphan Secret Key on disk is a secret nothing can
 * use.
 */
function credentialCard(p) {
    const row = document.createElement('div');
    row.className = 'card';

    const head = document.createElement('div');
    head.className = 'credHead';
    const title = document.createElement('strong');
    title.textContent = p.label;
    const state = document.createElement('span');
    state.className = 'hint';
    state.textContent = p.configured ? 'configured' : 'not configured yet';

    /*
     * A badge, not a paragraph.
     *
     * The reasoning belongs once, at the top of the panel — `unverifiedNotice`.
     * Repeating forty words on all eight cards was tried and looked exactly like
     * what it was: wallpaper, unread after the second one. What each card needs
     * is a marker that survives skimming and pairs with the notice above.
     */
    if (!p.liveVerified) {
      const badge = document.createElement('span');
      badge.className = 'hint warn';
      badge.textContent = ' · never called live';
      state.append(badge);
    }

    head.append(title, state);
    row.append(head);

    const fields = [
      { field: 'key', label: p.label, hint: p.hint, envVar: p.envVar, source: p.source, fingerprint: p.fingerprint },
    ];
    if (p.secret) {
      fields.push({
        field: 'secret',
        label: p.secret.label,
        hint: p.secret.hint,
        envVar: p.secret.envVar,
        source: p.secretSource ?? null,
        fingerprint: p.secretFingerprint ?? null,
      });
    }

    for (const f of fields) {
      const controls = document.createElement('div');
      controls.className = 'credControls';

      const input = document.createElement('input');
      input.type = 'password';
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.placeholder = f.source
        ? `${f.label} — stored${f.fingerprint ? ` (${f.fingerprint})` : ''}, paste to replace`
        : f.hint;
      input.disabled = f.source === 'environment';

      const save = document.createElement('button');
      save.textContent = 'Save';
      save.disabled = f.source === 'environment';
      save.addEventListener('click', async () => {
        const problem = await putCredential(p.id, input.value, f.field);
        input.value = '';
        if (problem) state.textContent = problem;
      });

      controls.append(input, save);

      // One Remove, on the first row, because it clears every field at once.
      if (f.field === 'key') {
        const remove = document.createElement('button');
        remove.textContent = 'Remove';
        remove.disabled = !(p.source === 'stored' || p.secretSource === 'stored');
        remove.addEventListener('click', async () => {
          const res = await fetch(`/api/credentials/${p.id}`, { method: 'DELETE' });
          renderCredentials((await res.json()).providers);
        });
        controls.append(remove);
      } else {
        /*
         * A spacer the same width as the Remove button above it. An empty span
         * has no width, so the `1fr auto auto` grid gave the second row a wider
         * input and put its Save button somewhere the first row's is not.
         */
        const spacer = document.createElement('span');
        spacer.className = 'credSpacer';
        spacer.textContent = 'Remove';
        controls.append(spacer);
      }

      row.append(controls);

      // An environment variable cannot be edited from a web page, and a disabled
      // field with no reason beside it reads as a bug.
      if (f.source === 'environment') {
        const why = document.createElement('p');
        why.className = 'hint';
        why.textContent = `${f.envVar} is set in this shell, so it is used and this field is not. Unset it to manage the key here.`;
        row.append(why);
      }
    }

    for (const selection of p.selections ?? []) row.append(selectionPicker(p, selection));
    return row;
}

/*
 * A voice or avatar chooser, filled from the provider's own account listing.
 *
 * This replaces the worst thing in the install path. Before it, a person who had
 * pasted a working key was told at submit time to go and set an environment
 * variable whose value they had no way to look up - so the tool refused, and the
 * only route forward was the provider's API docs.
 *
 * "List" is a real request to the provider, which is why it is a button rather
 * than something that happens on load: it is free and read-only, but it is still
 * someone's network and someone's rate limit, and a Settings tab that quietly
 * calls three providers every time it opens is a Settings tab nobody trusts.
 */
function selectionPicker(provider, selection) {
  const wrap = document.createElement('div');
  wrap.className = 'credPicker';

  const label = document.createElement('span');
  label.className = 'hint';
  label.textContent = selection.value
    ? `${selection.label}: ${selection.value}` +
      (selection.source === 'environment' ? ` (from ${selection.envVar})` : '')
    : `${selection.label}: not chosen yet`;

  const select = document.createElement('select');
  select.disabled = true;
  select.innerHTML = '<option>— list to choose —</option>';

  const list = document.createElement('button');
  list.className = 'ghost';
  list.textContent = 'List';
  list.disabled = !provider.configured;
  list.title = provider.configured ? '' : 'Save an API key first';

  list.addEventListener('click', async () => {
    list.disabled = true;
    list.textContent = 'Listing…';
    try {
      const res = await fetch(`/api/credentials/${provider.id}/catalogue/${selection.field}`);
      const data = await res.json();
      if (data.error) {
        label.textContent = `${selection.label}: ${data.error}`;
        return;
      }
      if (!(data.items || []).length) {
        label.textContent = `${selection.label}: ${selection.emptyHint}`;
        return;
      }
      select.innerHTML = data.items
        .map((i) => `<option value="${escape(i.id)}">${escape(i.label)}${i.detail ? ` — ${escape(i.detail)}` : ''}</option>`)
        .join('');
      if (selection.value) select.value = selection.value;
      select.disabled = selection.source === 'environment';
      label.textContent = `${selection.label}: ${data.items.length} available`;
    } catch (error) {
      label.textContent = `${selection.label}: could not list (${error.message})`;
    } finally {
      list.textContent = 'List';
      list.disabled = false;
    }
  });

  select.addEventListener('change', async () => {
    const res = await fetch(`/api/credentials/${provider.id}/selection/${selection.field}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: select.value }),
    });
    const data = await res.json();
    if (!res.ok) { label.textContent = `${selection.label}: ${data.error || 'could not save'}`; return; }
    renderCredentials(data.providers);
  });

  wrap.append(label, select, list);
  return wrap;
}

async function putCredential(id, key, field) {
  const res = await fetch(`/api/credentials/${id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key, field: field || 'key' }),
  });
  const data = await res.json();
  if (!res.ok) return data.error || 'Could not save that key.';
  renderCredentials(data.providers);
  return null;
}

// Remembered so a reviewer types their name once, not twenty times. It is a
// "who to ask about this later" field, not an identity claim.
const reviewerName = () => localStorage.getItem('reviewer') || '';

async function loadReview() {
  const { cases } = await (await fetch('/api/review')).json();
  const box = $('review');
  box.textContent = '';

  const filled = cases.reduce((n, c) => n + c.slots.filter((s) => s.verdict && !s.stale).length, 0);
  const total = cases.reduce((n, c) => n + c.slots.length, 0);
  $('reviewCount').textContent = `(${filled}/${total})`;

  const who = document.createElement('label');
  who.innerHTML = '<span>Your name — recorded with each verdict, so there is someone to ask later</span>';
  const whoInput = document.createElement('input');
  whoInput.value = reviewerName();
  whoInput.placeholder = 'e.g. Andrei';
  whoInput.addEventListener('change', () => localStorage.setItem('reviewer', whoInput.value.trim()));
  who.appendChild(whoInput);
  box.appendChild(who);

  for (const c of cases) box.appendChild(renderCase(c, whoInput));
}

function renderCase(c, whoInput) {
  const el = document.createElement('div');
  el.className = 'rcase';
  el.innerHTML = `
    <h4>${escape(c.caseId)}</h4>
    <div class="job-meta">${escape(c.styleProfile)} · ${c.targetDurationSec}s</div>`;

  if (c.video) {
    const b = document.createElement('button');
    b.className = 'ghost';
    b.style.cssText = 'width:auto;margin-top:10px;padding:6px 12px;font-size:13px';
    b.textContent = 'Watch';
    b.addEventListener('click', () => openVideo(c));
    el.appendChild(b);
  } else {
    const p = document.createElement('div');
    p.className = 'job-meta';
    p.style.marginTop = '8px';
    p.textContent = 'no review render on disk — npm run review-renders';
    el.appendChild(p);
  }

  for (const slot of c.slots) el.appendChild(renderSlot(c, slot, whoInput));
  return el;
}

/**
 * Who is answering, wherever the question is being asked from.
 *
 * The name field lives at the top of the review list, which is behind the
 * backdrop while the video is open — focusing it from there would be focusing
 * something inert. So the dialog asks instead, and both paths write to the same
 * remembered value.
 */
function askReviewer(whoInput) {
  const known = (whoInput?.value ?? reviewerName()).trim();
  if (known) return known;
  if (whoInput && whoInput.isConnected && !dlg.open) { whoInput.focus(); return ''; }
  const typed = (prompt('Your name — recorded with the verdict, so there is someone to ask later') ?? '').trim();
  if (!typed) return '';
  localStorage.setItem('reviewer', typed);
  if (whoInput) whoInput.value = typed;
  return typed;
}

function renderSlot(c, slot, whoInput) {
  const row = document.createElement('div');
  row.className = 'rslot';

  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = CRITERION_LABEL[slot.criterion] || slot.criterion;
  row.appendChild(name);

  for (const verdict of ['pass', 'fail']) {
    const b = document.createElement('button');
    b.textContent = verdict;
    b.className = slot.verdict === verdict && !slot.stale ? '' : 'ghost';
    b.disabled = !c.hasStoryboard;
    b.addEventListener('click', async () => {
      const reviewer = askReviewer(whoInput);
      if (!reviewer) return;
      // Cancelling the reason means cancelling the verdict. It used to mean
      // recording one with an empty note, which made the dialog a trap: there
      // was no way to back out of a mis-click, and the ledger is append-only.
      const note = prompt(`Why "${verdict}"? (optional — but the reason is the useful part)`);
      if (note === null) return;
      const res = await fetch('/api/review', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ caseId: c.caseId, criterion: slot.criterion, verdict, reviewer, note }),
      });
      const out = await res.json();
      if (!out.ok) alert(out.error);
      await loadReview();
      // Re-read the case so the dialog's own copy of the slots is not stale,
      // when the verdict was given from inside it.
      const host = dlg.open && dlg.dataset.caseId === c.caseId ? $('dlgSlots') : null;
      if (host) {
        const fresh = (await (await fetch('/api/review')).json()).cases.find((k) => k.caseId === c.caseId);
        if (fresh) paintSlots(fresh, host);
      }
    });
    row.appendChild(b);
  }

  const state = document.createElement('span');
  if (!slot.verdict) {
    state.className = 'verdict none';
    state.textContent = c.hasStoryboard ? 'not answered' : 'no storyboard — run eval-run first';
  } else if (slot.stale) {
    // Neither trusted nor thrown away, which is the ledger's own rule.
    state.className = 'verdict stale';
    state.textContent = `was "${slot.verdict}" (${slot.reviewer}) — the cut has changed since`;
  } else {
    state.className = `verdict ${slot.verdict}`;
    state.textContent = `${slot.verdict} — ${slot.reviewer}${slot.note ? ` · ${slot.note}` : ''}`;
  }
  row.appendChild(state);
  return row;
}

/**
 * Watch it and answer, without closing anything in between.
 *
 * `src/ui/review.ts` says the whole value of this screen is putting the video
 * next to the two buttons, because the CLI's failing is that the render is in a
 * media player and the case id is in a report. The first version of this dialog
 * reproduced that failing one layer in: the video opened modally and the two
 * buttons stayed in the list *behind the backdrop*, so forming the judgement and
 * recording it were still two places. The slots come with it now.
 */
function openVideo(c) {
  $('dlgTitle').textContent = c.caseId;
  dlg.dataset.caseId = c.caseId;
  const body = $('dlgBody');
  body.textContent = '';

  const v = document.createElement('video');
  v.src = c.video;
  v.controls = true;
  v.preload = 'metadata';
  body.appendChild(v);

  const p = document.createElement('div');
  p.className = 'cost';
  p.style.margin = '10px 0 4px';
  p.textContent = c.prompt;
  body.appendChild(p);

  const heading = document.createElement('label');
  heading.style.marginTop = '14px';
  heading.innerHTML = '<span>The two nothing can measure</span>';
  body.appendChild(heading);

  const slots = document.createElement('div');
  slots.id = 'dlgSlots';
  body.appendChild(slots);
  paintSlots(c, slots);

  if (!dlg.open) dlg.showModal();
}

/** Only the rows, so recording a verdict does not restart the video under it. */
function paintSlots(c, host) {
  host.textContent = '';
  for (const slot of c.slots) host.appendChild(renderSlot(c, slot, null));
}

await loadOptions();
await refresh();
if (location.hash === '#review' || location.hash === '#settings') switchTo(screenFor(location.hash));
setInterval(() => { if (showing === 'queue') refresh(); }, POLL_MS);
