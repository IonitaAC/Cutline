# Architecture

How Cutline is put together, why the seams are where they are, and the
non-obvious things that will cost you an hour if you rediscover them.

---

## The shape of it

A brief becomes a video in seven stages. Each is a separate module with a
schema-checked handoff, so any one can be replaced without touching the others.

```
brief ──► plan ──► storyboard ──► generate ──► retime ──► compose ──► render ──► verify
           │           │              │           │           │          │
       src/plan/   src/plan/    src/adapters/  src/retime/ src/compose/ src/render/
       src/beats/  templates/                              (HTML)     (Chrome+FFmpeg)
```

**The load-bearing separation is `src/adapters/` and everything else.** The
adapter layer is the only code that knows a provider exists. Swapping `mock` for
Runway changes one entry in `src/adapters/registry.ts` and nothing else — that
was the entire point of building it before any provider existed.

The second separation is **storyboard logic vs. rendering**. `src/plan`,
`src/beats` and `src/retime` never touch a pixel; `src/compose` and `src/render`
never make an editorial decision. Keep it that way.

---

## The beat model

This is what makes Cutline an *editor* rather than a clip generator.

A brief is decomposed into **distinct claims**, and the claim count — not the
duration slider — decides the structure. Nine beat types exist
(`src/beats/library.ts`):

| Beat | Role | Shot band |
|---|---|---|
| `hook` | opens, must land fast | 2–4 shots @ 0.8–1.5s |
| `tension` | the problem | 4–8 @ 1.5–2.5s |
| `reveal` | the turn | 1–2 @ 3.0–5.0s |
| `proof` | evidence, repeatable | 4–8 @ 0.6–1.2s |
| `breath` | a pause | 1–2 @ 4.0–5.0s |
| `social-proof` | third-party evidence | 4–8 @ 0.6–1.2s |
| `re-hook` | re-engages past 75s | 2–4 @ 0.8–1.5s |
| `escalation` | builds to the close | 6–12 @ 0.4–0.8s |
| `cta` | the close | 1 @ 2.5–4.0s |

`src/beats/allocator.ts` sizes each beat from the runtime and a weight, then
drops or repeats beats until the sequence fits. **If the script cannot support
the requested duration it refuses** rather than padding — a two-claim brief asked
to fill 120 seconds is told "your script supports 45 seconds".

`src/retime/retime.ts` turns that allocation into real durations against
*measured* media, quantises cuts to the music grid, and lands act boundaries on
the beat. `src/retime/repair.ts` then fixes rule violations while holding total
runtime constant.

---

## Verification, and why there is so much of it

Four independent harnesses, because each catches what the others cannot.

| Harness | Command | Catches |
|---|---|---|
| Lint (35 rules, 3 phases) | runs inside compose | unreadable captions, off-grid cuts, transition spam, overflow |
| Adapter conformance | `npm run adapter-check` | a provider that would double-charge, hang, or ignore a spend ceiling |
| Golden frames | `npm run golden` | pixels moving when they should not |
| Rubric + baseline | `npm run eval-run` | editorial regressions across ten briefs |

**Every check has a control that fails in the opposite direction.** A golden
harness here once reported `0 passed · 0 failed` and looked green for weeks
because it was checking nothing. A check that cannot fail is not a check.

Golden frames compare on **four metrics at once** — SSIM, peak deviation, mean
deviation, changed-pixel ratio — because each of four measured regressions was
caught by a different one and missed by at least one other.

---

## Design rules

These are constraints, not preferences. They were each learned expensively.

1. **Never write an adapter against a contract you have not read.** Not a
   summary, not a third-party guide — the provider's own reference. Two vendors'
   published docs contradicted popular write-ups; the docs were right.
2. **Real endpoints are called only with a key the user supplied, and never
   from the test harness.** `mock` is the shipping default. `adapter-check`,
   `golden` and `eval-run` must never reach a paid provider or spend a credit.
3. **A key reaches an adapter through `keyFor(provider)` and leaves the machine
   no other way.** It is stored in the OS config directory, never the working
   tree. No route returns one.
4. **A job left `pending` at process death must never be resubmitted.** It was
   once, and a real provider would have billed twice.
5. **Draft plus human approval is the target workflow.** Do not design around
   unattended end-to-end runs.
6. **Label every placeholder clearly** — `// PLACEHOLDER: swap for …` — so they
   are greppable and removable.

---

## Traps

Things that look like bugs and are not, or vice versa.

- **`npm run golden` exits `2` on any machine but the one that approved the
  frames.** That is "not evaluated", not a failure. Goldens are bound to
  platform, arch, Chrome and HyperFrames build — a Chrome update moves text
  antialiasing, and reporting that as a regression wastes more time than
  reporting nothing. The *plan* is not bound: `eval-run` reproduces a
  Windows-approved baseline exactly on Linux.

- **Approving goldens writes new frame files.** Run any orphan cleanup *after*
  `git add`, never before — until the new frames are staged, `git clean` cannot
  tell an approval from junk.

- **Adding a field to `PlanConstraints` reshuffles every draft.** The planner
  seeds itself with `sha256` of the whole constraints object, so a field nothing
  reads still changes every draw. Put shared constants in
  `src/plan/constraints.ts` and import them instead.

- **The eval prompts are frozen.** `src/plan/evalset.ts` defines the ten briefs
  that the golden set and the rubric baseline were approved against. Editing one
  invalidates both. (They reference a digital-identity product because that is
  what they were written for; they are fixtures, not branding.)

- **`.gitignore` patterns without a leading slash match at every depth.** An
  unanchored `index.html` once swallowed the entire UI markup, and every commit
  for a whole phase shipped an app with no page to load it. It worked locally
  because the file was on disk. `npm run clone-check` now asserts that every
  shipped file is tracked; run it before you trust a release.

- **Line endings are load-bearing.** `.gitattributes` sets `* -text` because the
  QA story is byte-identical reproduction. A handful of files are CRLF; a script
  that rewrites one in LF produces a whole-file diff. Check `git diff --stat`
  before committing.

- **Killing a render means killing a process tree.** The chain is server → tsx →
  script → tsx → npx → HyperFrames → FFmpeg. On Windows that needs `taskkill /T`;
  on POSIX it needs the process *group*, which is why children are spawned
  detached.

- **Mock media is a measuring instrument, not content.** It is flat colour cards
  with the scene id burned in. Any contrast, legibility or grading figure taken
  from a mock render measures the harness, not the edit.

---

## Where things live

| Path | What |
|---|---|
| `src/plan/` | brief → storyboard; constraints, prompts, the eval set |
| `src/beats/` | the beat library, tiers, and the allocator |
| `src/retime/` | measured media → timeline; quantise and repair |
| `src/compose/` | timeline → a single self-contained HTML document |
| `src/render/` | HTML → MP4 via headless Chrome and FFmpeg; grade and mix |
| `src/adapters/` | the provider layer — submit/poll/fetch, cache, resume, ceilings |
| `src/lint/`, `src/qa/` | the rules and the golden / rubric harnesses |
| `src/ui/` | the local web UI and its job queue |
| `templates/` | the six shot templates, each with a manifest and styles |
| `styles/` | four editorial profiles — pacing, type, grade, audio |
| `tools/local-gen/` | offline bakers for the optional fixture libraries |
