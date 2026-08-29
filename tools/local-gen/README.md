# `tools/local-gen/` — testing scaffolding, not part of the tool

**Everything in this directory is deleted before handoff.** Nothing under `src/`
or `scripts/` imports it, and the pipeline never executes it. Removing the
directory must leave a working tool.

Written in English, like the session logs, because it is working scaffolding
rather than project documentation. `README.md` and `HANDOFF.md` stay Romanian and
remain the record of project state.

## What this is for

The pipeline has only ever been driven by `src/adapters/mock.ts`: a flat ffmpeg
colour card with `FOOTAGE` burned in at roughly 90px, and a gated sine wave
standing in for speech. That is a good stand-in for provider *semantics* — async
jobs, durations that differ from the request, a 5% failure rate — and a useless
one for provider *output*. Every legibility, contrast and grading gate in this
project has been measured against a background that has one luminance, no detail
and nothing moving under the text.

These scripts bake **real** media into `assets/fixtures/<provider>/`, which
`src/adapters/fixture.ts` then serves deterministically.

## The rule that shapes everything here

**Models run here, offline, once. They are never called from the pipeline.**

An adapter that POSTs to a local Stable Diffusion or TTS server is the obvious
design and it is wrong for this project, for three separate reasons:

- **Golden frames.** Plan §13 regression rests on the pipeline being a pure
  function of the request. A diffusion model is not bit-reproducible across
  driver and library versions even at a fixed seed. A file on disk is.
- **The handoff.** These models are not part of what gets delivered to
  Humans.ai. An adapter that calls `localhost:7860` cannot run at the other end.
  A fixture adapter reading files from a directory still can.
- **Honesty.** With a model in the render loop, "the tool produced this" and
  "the model produced this" stop being separable. Plan §16 already names that as
  a risk to manage, not one to create.

So: generate here, freeze the output, and let the pipeline read files.

## Scripts

| script | needs | produces |
|---|---|---|
| `bake-selftest.mjs` | ffmpeg only | `assets/fixtures/fixture-selftest/` — 8 synthetic clips |
| `fetch-models.py` | network | the weights below, into `Local-Hosted Models/` |
| `bake-voice.py` | Piper | speech for `fixture-kenburns`, matched on `contentKey` |
| `bake-footage-kenburns.py` | FLUX + 12 GB VRAM | 55 stills given motion by an ffmpeg pan/zoom |
| `bake-footage-ltx.py` | LTX-Video + 12 GB VRAM | a 12-clip pool of real text-to-video |
| `bake-sfx.mjs` | ffmpeg + the raw SFX drop | `assets/sfx/curated/` — **this output ships** |

Two of these have constraints that are not obvious and cost an afternoon each if
rediscovered.

**Neither footage bake may use `enable_model_cpu_offload()`.** The FLUX bake did,
and **segfaulted after the first image**: the loader does not survive quantised
weights being paged between host and device per call. Both scripts therefore run
in two phases — embed every prompt, drop the encoder, then load the transformer
and generate. For LTX this is not merely a workaround but arithmetic: its text
encoder is **17.74 GB** and its transformer **7.17 GB**, and 12 GB of VRAM holds
one at a time.

**`bake-voice.py` merges on `contentKey`, not on `kind`.** An earlier version
kept `footage` and replaced all speech, so baking the single clip that
`examples/trailer-ro.storyboard.json` needs silently dropped the 18 baked from
the eval set. The media survived on disk and only the manifest lost them.

**`bake-footage-ltx.py` writes its prompts in English on purpose.** Measured:
same model, same settings, a Romanian prompt produces an illegible pseudo-text
rectangle and a English one produces usable footage. See `HANDOFF.md` §8 — it is
a Phase 8 risk, not a local quirk.

```bash
node tools/local-gen/bake-selftest.mjs
npx tsx scripts/generate.ts --draft examples/trailer-ro.storyboard.json \
  --run selftest --adapters fixture-selftest
```

`bake-selftest.mjs` is not a stand-in for real footage and does not pretend to
be. It exists so the fixture *seam* is provable before a GPU environment is
installed — a CUDA setup that takes an afternoon is a bad place to first
discover that the deterministic pick is not deterministic. Two of its eight
clips are chosen to be actively hostile to a caption (mandelbrot detail, and
SMPTE bars carrying 100% white and 0% black in one frame).

Further bake scripts (image + Ken Burns, LTX-Video, TTS) land here in Step 2 of
the plan.

## Environment, for the GPU scripts

Measured on this machine, 5 August 2026:

| | |
|---|---|
| GPU | NVIDIA GeForce RTX 5070, 12 GB VRAM, driver 610.62 |
| CPU / RAM | Intel Core Ultra 7 265K, 20 cores · 31.4 GB |
| Python | 3.12.10 |
| Disk | **C: 24.6 GB free · D: 803 GB free** |

Two things that cost an afternoon each if missed:

**The 5070 is Blackwell, compute capability sm_120.** PyTorch wheels built for
cu121 or cu124 install fine and then fail at the first kernel launch with *"no
kernel image is available for execution on the device"*. Install the **cu128 or
later** build.

**Put the model cache on D:.** Checkpoints run 7–25 GB each and Hugging Face
defaults to `C:\Users\<user>\.cache\huggingface`, which has under 25 GB free.
Set `HF_HOME` to a path on D: *before* the first download.

## Licences

Model weights are not all permissive, and this is an internal tool that will be
handed to a company — §16 already treats "what is this built on" as a question
to have an answer ready for. Non-commercial weights are defensible for testing
that never ships, but the fact has to be written down rather than discovered in
a meeting.

Every entry in a `library.json` records `producedBy`, `licence` and
`nonCommercial`, and `describeLibrary()` reports the non-commercial count on
every run that uses the library. Prefer a permissive equivalent where one exists:

| task | permissive | non-commercial |
|---|---|---|
| image | **Flux.1-schnell** (Apache-2.0) | SDXL-Turbo |
| voice | **Piper** (MIT) | XTTS-v2, F5-TTS weights, MMS-TTS |

## A note on Romanian voices

Seven of the ten eval prompts are Romanian, and plan §16 names Romanian text
metrics as a live risk. **The mainstream GPU voice-cloning models do not support
Romanian** — XTTS-v2 lists 17 languages and `ro` is not among them, and neither
F5-TTS base, Chatterbox Multilingual nor Zonos officially list it either.

So `bake-voice.py` takes a per-language backend map rather than one model, with
Piper `ro_RO` (CPU, ONNX, ~60 MB, MIT) as the guaranteed Romanian fallback.
Decide the Romanian backend by baking one sentence carrying `ă â î ș ț` through
each candidate and listening, not by reading a feature table.
