# Cutline

**A written brief in, a finished promo video out.** Type what the video should
say; the tool storyboards it, paces the edit, writes the captions, places the
transitions and the sound, renders it, and refuses to ship a frame it cannot
verify.

Brief → `1920×1080` or `1080×1920`, H.264 + AAC, mixed to broadcast‑standard
−14 LUFS.

```
"Launch of a verified digital identity product. Every avatar is tied to a
 real person, every use is recorded, and the talent is paid automatically."
                                   │
                                   ▼
        a 60‑second cut: hook, three proof beats, a close — with
        on‑beat cuts, legible captions, ducked voice‑over and a
        normalised mix, as a single MP4.
```

> **Status — honest version.** The whole pipeline works today, end to end, over
> clearly‑labelled placeholder media, and is verified on Windows and Linux.
> Seven real provider adapters are written against each vendor's published API —
> but **none has been called live yet**, so `mock` is the shipping default and
> the UI marks every provider that has never authenticated. See
> [What is not done](#what-is-not-done). This is a bring‑your‑own‑key tool: you
> point it at your own provider account, and keys never leave your machine.

>I am open to collaborations and suggestions on continuing the developement of
>this tool. 

---

## What makes it different

Most prompt‑to‑video tools hand you a clip and hope you like it. This one is
built around **a draft a person approves**, and around **not lying about
quality**:

- **It edits, it doesn't just generate.** A brief becomes a *beat structure* —
  hook, tension, proof, reveal, escalation, close — and shot lengths come from
  that structure, cut to a musical grid, not from a fixed template.
- **It refuses what it can't stand behind.** A caption that would flash by too
  fast to read, a cut that lands off the beat, a mix that clips, a script too
  thin for the requested duration — each is caught *before* a credit is spent,
  with the rule and the scene named.
- **Every render is reproducible and checked.** The same brief produces a
  byte‑identical composition, compared against approved reference frames on four
  independent image metrics at once.
- **Draft, then approve.** A scrubbing preview, prompt‑based edits with undo, and
  a review screen where the two things no machine can score — "does the hook
  land" and "does it read as one piece" — get answered beside the video.

---

## How it works

The pipeline is seven stages, each a separate, swappable concern:

```
  brief
    │  ┌─────────────────────────────────────────────────────────────┐
    ▼  ▼                                                              │
  1. PLAN        distinct claims → a beat sequence sized to the       │
                 runtime the script can actually support (refuses     │
                 "two ideas across two minutes")                      │
    │                                                                 │
  2. STORYBOARD  each beat → shots, from 6 templates: title‑card,     │
                 stat‑punch, b‑roll caption, split‑focus, talking‑    │
                 head, outro‑CTA                                      │
    │                                                                 │
  3. GENERATE    each shot's media, through the adapter layer —       │
                 mock by default, a real provider with your key       │
    │                                                                 │
  4. RETIME      measured media → a timeline: shot lengths from the   │
                 beat allocation, cuts quantised to the music grid,   │
                 act boundaries landed on the beat                    │
    │                                                                 │
  5. COMPOSE     timeline → one self‑contained HTML document, driven  │
                 seek‑by‑seek (deterministic, 0 external requests)    │
    │                                                                 │
  6. RENDER      headless Chrome + FFmpeg → frames → MP4, then a      │
                 grade and a loudness‑normalised mix with ducked VO   │
    │                                                                 │
  7. VERIFY      35 lint rules across 3 phases, golden‑frame          │
                 regression, and a rubric scored against a baseline   │
    ▼
  MP4 (+ a review screen for the parts no rule can score)
```

The storyboard/prompt logic and the HyperFrames/FFmpeg render pipeline are kept
strictly separate, so either can be replaced without touching the other.

---

## Quick start

```bash
npm install          # Node 22+; ffmpeg and ffprobe must be on PATH
npm run ui           # then open http://127.0.0.1:4300
```

`npm install` also synthesises the four placeholder music beds (about three
seconds, pure Node): they are generated rather than carried in git, being 44 MB
of audio that every manifest already tells you to replace.

The UI gives you a job queue, a cost estimate *before* anything is spent, a
scrubbing preview, prompt‑based edits with undo, and a review screen. It binds
to `127.0.0.1` and answers only its own page — no other site or machine can
reach it.

Or drive it from the command line:

```bash
# brief → index.html + a resolved storyboard
npm run compose -- --prompt "…" --style hype-trailer --duration 60 --aspect 9:16

# that storyboard → renders/<run-id>.mp4
npm run build-video -- --run <run-id>
```

Render cost is dominated by the machine — budget roughly **3 seconds of wall
clock per second of video** on a desktop, more in a constrained container.

---

## Results

Everything below is measured, on a clean clone, and reproducible with the
command shown. This is what "refuses to ship a frame it cannot verify" means in
practice.

| Check | Command | Result |
|---|---|---|
| **Type safety** | `npm run typecheck` | clean |
| **Deterministic compose** | `npm run compose` | same brief → **byte‑identical** composition, on Windows *and* Linux |
| **Provider conformance** | `npm run adapter-check:all` | **11 / 11** adapter sets · 19 checks each · 0 failed |
| **Golden‑frame regression** | `npm run golden` | **10 / 10** cases · SSIM `1.000000` · 0 pixels changed |
| **Rendered output** | `npm run build-video` | `1920×1080 · 32.000s · H.264 + AAC · −14.0 LUFS` (independently probed) |
| **Rubric vs. baseline** | `npm run eval-run` | 42 pass · 2 fail · 8/10 clean · **"no change"** vs. the approved baseline |
| **Clone integrity** | `npm run clone-check` | 255 / 255 shipped files reach a fresh clone |

Two things worth calling out:

- **The plan is platform‑independent; only the pixels are bound.** `eval-run`
  reproduces a Windows‑approved baseline *exactly* on Linux. Golden frames are
  bound to the exact Chrome/HyperFrames/OS that approved them and report "not
  evaluated" elsewhere — deliberately, because a Chrome update moves text
  antialiasing and that is not a regression.
- **Every quality check has a control that fails in the opposite direction.** A
  test suite that silently checks nothing is impossible here by construction —
  the lesson of a golden harness that once read "0 passed · 0 failed" and looked
  green for weeks.

---

## Provider API keys

The **Settings** tab stores keys for eight providers, grouped by what they make.
Keys are written to your OS config directory — **never into this repository** —
and this tool never transmits them: it runs on your machine and has no server to
send them to. No route returns a stored key, so the screen shows only whether a
provider is configured and its last four characters. An environment variable
(`RUNWAY_API_KEY` and friends) takes precedence, so you can avoid writing a key
to disk at all.

Seven have adapters, each written against the provider's **own published API
reference** and proved against a conformance suite:

| Kind | Providers |
|---|---|
| Footage | Runway · Luma · Kling · Seedance · Google Veo |
| Voice | ElevenLabs |
| Avatar (talking head) | HeyGen |

Pick them per asset kind in the new‑job form — footage from one provider and
speech from another is a normal thing to want, so it is a normal thing to
select. **Settings marks every provider that has never been called with a real
key**, because none has been; making the first live call is expected, and the
tool says so rather than pretending.

*Higgsfield stores a key but has no adapter, by design: its API offers
image‑to‑video and no text‑to‑video, which this pipeline has no asset kind for.*

---

## What is not done

Honesty is the point of this section.

- **No adapter has ever authenticated.** All seven are written against published
  contracts and proved against stub providers; not one has made a live call, so
  no response shape has been seen in the wild. `mock` stays the default and
  produces synthetic colour cards with the scene id burned in.
- **Per‑call pricing is mostly estimated.** Only Seedance publishes a per‑second
  rate; the rest carry a clearly‑marked placeholder cost, so the dollar estimate
  is shown as a floor (`$12.32+`) with a count of what could not be priced. The
  spend guard is real either way — a credit ceiling *and* a $25 money ceiling
  both refuse before anything is submitted.
- **Music is four synthesised tone beds.** Nothing infringing, and clearly
  placeholder‑quality; replace with licensed beds for anything shipped.
- **macOS is unrun.** Windows and Linux are verified end to end; the macOS code
  paths exist and have not been exercised.
- **Unattended, end‑to‑end automation is deliberately out of scope.** The target
  workflow is a draft a person approves — not a fire‑and‑forget generator.

---

## Verifying it

```bash
npm run typecheck            # types
npm run clone-check          # every shipped file is tracked by git
npm run adapter-check        # the runner's money rules + per‑adapter conformance
npm run adapter-check:all    # …across every registered adapter set
npm run golden               # golden‑frame regression (exits 2 off the approving machine — by design)
npm run eval-run             # rubric over ten briefs, diffed against an approved baseline
npm run capture -- 5.2       # a still from the current composition, to actually look at it
```

---

## Repository map

| | |
|---|---|
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | how it fits together, the design rules, and the traps |
| [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) | bundled files that are not MIT, and what to do about them |
| `src/plan/`, `src/beats/` | brief → storyboard, and the editorial beat model |
| `src/retime/`, `src/compose/` | measured media → timeline → HTML composition |
| `src/adapters/` | the provider layer — submit/poll/fetch, caching, resume, spend ceilings |
| `src/lint/`, `src/qa/` | 35 rules across three phases, plus the golden and rubric harnesses |
| `src/ui/` | the local web UI |

The source comments are unusually thorough and carry most of the reasoning —
`src/beats/allocator.ts`, `src/retime/retime.ts` and `src/adapters/runner.ts` are
the three worth reading first.

---

## Licence

**MIT** — see [`LICENSE`](LICENSE).

Some bundled files are **not** MIT and carry their own terms; they are listed in
[`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md). One is worth reading before
any public release: **GSAP** is vendored under the GreenSock Standard License,
which is free for commercial use but does not clearly address redistribution
inside a public repository. A fetch‑at‑install alternative is built and ready
(`npm run vendor-gsap`) — its npm copy is byte‑identical to the vendored file, so
it changes no rendered pixel — and asking GreenSock for written consent is the
better long‑term answer; either takes GSAP off the critical path.

Originally built for Humans.ai.
