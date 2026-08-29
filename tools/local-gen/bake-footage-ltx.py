"""
LOCAL TESTING ONLY - not part of the shipped pipeline.
See tools/local-gen/README.md.

Bakes `assets/fixtures/fixture-ltx/`: real text-to-video from LTX-Video 2B,
upscaled to 1920x1080.

    npx tsx scripts/fixture-plan.ts
    python tools/local-gen/bake-footage-ltx.py
    python tools/local-gen/bake-footage-ltx.py --limit 1     # one clip, to look at it

## Why this exists beside bake-footage-kenburns.py

The Ken Burns bake is the *flattering* case: a sharp 1024px still, cropped and
panned, with motion the pipeline chose. Nothing in it is wrong, and nothing in it
resembles what Kling or Seedance will hand back.

This one does. It is a real video model, at a real video model's resolution, with
a real video model's artifacts — including the cross-shot character
inconsistency plan §16 says must be stated to the company before anyone is
surprised by it. Composing against both is how a legibility or grading finding
can be attributed to *the footage being real* rather than to one generator's
quirks.

## A pool, not one clip per prompt

Twelve clips: four each of `static`, `slow` and `dynamic`. `selectEntry` in
`src/adapters/fixture.ts` filters the footage pool on `tags.motion` and
`tags.aspect` only, and falls back to the whole pool when nothing matches — so
twelve serve all 55 footage requests, deterministically, without generating 55
videos at roughly a minute each.

The Ken Burns library is the one baked prompt-by-prompt. This one is the pool.

## Two phases, and it is not optional

LTX's `text_encoder` is **17.74 GB** and its transformer **7.17 GB**. They do not
both fit in 12 GB of VRAM, so the encoder is loaded, every prompt is embedded,
the encoder is dropped, and only then is the transformer loaded.

The FLUX bake reached the same wall from the other side and
`enable_model_cpu_offload()` **segfaulted after the first image** — the loader
does not survive quantised weights being paged per call. Removing the swap
rather than working around it is what fixed it there, and the same shape is used
here. It is also simply faster: the encoder loads once for twelve prompts
instead of twelve times.
"""

import argparse
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

# Romanian prompts go through stdout and Windows defaults the console to cp1252,
# which cannot encode `ț` (U+021B). Printing a progress line would otherwise kill
# the run *after* a minute of generation had already been spent on the clip.
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.stderr.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parents[2]
MODELS = ROOT / "Local-Hosted Models"
os.environ.setdefault("HF_HOME", str(MODELS / "hf"))
os.environ.setdefault("TORCH_HOME", str(MODELS / "torch"))

import torch  # noqa: E402
from diffusers import LTXPipeline  # noqa: E402
from diffusers.utils import export_to_video  # noqa: E402

PIPE_DIR = MODELS / "ltx-video"
PROVIDER = "fixture-ltx"
OUT = ROOT / "assets" / "fixtures" / PROVIDER

W, H, FPS = 1920, 1080, 30

# LTX wants dimensions divisible by 32 and frames of the form 8k+1.
GEN_W, GEN_H = 704, 512
NUM_FRAMES = 121          # 121 / 25fps ~= 4.84s, trim headroom over a 2-5s request
GEN_FPS = 25
STEPS = 40
GUIDANCE = 3.0

# Part of the library version, hence part of every cache key it produces.
# 2: one clip per corpus contentKey with the item-22 look lock, replacing the
# 12-clip tag pool. Every cache key this provider produces changes with it,
# which is the point — the old clips answered a different question.
BAKE_VERSION = "2"

# Four per motion tag. `selectEntry` filters on nothing else, so this is exactly
# the axis that needs covering.
PER_MOTION = 4

NEGATIVE = (
    "worst quality, inconsistent motion, blurry, jittery, distorted, "
    "watermark, text, letterboxing"
)


def ffmpeg(args):
    result = subprocess.run(["ffmpeg", *args], capture_output=True, text=True)
    if result.returncode != 0:
        raise SystemExit(f"ffmpeg failed:\n{result.stderr[-1500:]}")


def probe_duration(file):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=nw=1:nk=1", str(file)],
        capture_output=True, text=True, check=True,
    )
    return float(out.stdout.strip())


"""
## The pool prompts are written in English, deliberately, and that is a finding

The first bake fed this model the eval set's own footage prompts, which the
planner emits in the storyboard's language. Seven of the ten eval cases are
Romanian. The result was unusable: a garbled pseudo-text rectangle filling the
frame and figures appearing and vanishing between frames.

Re-run with an English prompt at identical settings — same model, same 40 steps,
same seed derivation — the output is coherent, moody macro footage with real
motion. **Only the prompt language differed.**

That matters well beyond this script. `FootageRequest.prompt` is an *instruction
to a generative model*, while `AvatarRequest.script` is *words a person will
say*. Only the second has to be in the storyboard's language, and the pipeline
currently treats both the same. In Phase 8 that would send Romanian prompts to
Kling or Seedance, which are English-first for the same reason LTX is. See
HANDOFF §8.

So the pool below is written in English on purpose. It is a **pool**, not a
per-prompt bake — `selectEntry` filters on `tags.motion` and `tags.aspect` only —
so it does not need to mirror the corpus, and writing it in English keeps the
library useful as a test fixture instead of testing the pipeline against a
degradation that has a known cause.
"""

POOL = [
    # static — the camera does not move; the subject barely does.
    ("static", "Close-up of a glass display panel, faint light reflections, shallow depth of field, static camera, cinematic"),
    ("static", "A quiet modern office at dawn, empty desks, soft window light, locked-off camera, cinematic"),
    ("static", "Macro shot of a circuit board, fine detail, cool light, static camera, shallow depth of field"),
    ("static", "A single desk lamp lighting a dark room, warm pool of light, motionless camera, cinematic"),

    # slow — a gentle push, drift or reveal.
    ("slow", "Slow dolly across a modern workspace, screens glowing, warm afternoon light, cinematic, shallow depth of field"),
    ("slow", "Macro shot of a glass surface with fine light particles drifting, slow camera move, dark background, cinematic"),
    ("slow", "Slow push toward a window at sunset, city skyline beyond, soft haze, cinematic"),
    ("slow", "Gentle drift over a desk with a keyboard and notebook, natural light, shallow depth of field, cinematic"),

    # dynamic — visible motion in the frame or the camera.
    ("dynamic", "Fast camera move through a corridor of light, motion blur, dark background, cinematic"),
    ("dynamic", "Abstract particles streaming toward the camera, deep blue and warm highlights, energetic motion, cinematic"),
    ("dynamic", "Handheld shot walking through a busy modern office, people moving, natural light, cinematic"),
    ("dynamic", "Rapid aerial move over a city at dusk, lights streaking, cinematic, high contrast"),
]


def select_prompts(plan, limit):
    """
    One clip per footage request in the corpus. The pool above is the fallback.

    This is workbook item 5 — "the text should match what the environment shows,
    meaning the context of the text should also show footage of the same context
    asset". A tag-filtered pool cannot do that: it picks a clip that is merely
    the right *kind* of motion, so a caption about royalties plays over whatever
    dynamic shot the seed happened to land on. Baking per `contentKey` is what
    makes the adapter's exact-match tier hit instead of its pool tier.

    `bakePrompt` rather than `source`, because `scripts/fixture-plan.ts` has
    already appended the item-22 lock — focal length, time of day, palette, taken
    from the style profile that asked for the shot. Locking the look in the
    prompt is what stops the model drifting shot to shot, and it is applied at
    plan time so it is inside the content key and a re-bake reproduces it.

    The pool remains for `--pool`, because it is still the honest way to get
    coverage when there is no corpus to bake against.
    """
    requests = [r for r in plan["requests"] if r["kind"] == "footage"]
    if not requests:
        raise SystemExit(
            "The plan contains no footage requests. Re-run:\n"
            "  npx tsx scripts/fixture-plan.ts --adapters fixture-ltx"
        )

    # Deduplicate on the content key. Several scenes legitimately ask for the
    # same prompt, and the adapter serves one file to all of them.
    seen = set()
    chosen = []
    for request in requests:
        key = request["contentKey"]
        if key in seen:
            continue
        seen.add(key)
        chosen.append({
            "kind": "footage",
            "motion": request.get("motion") or "slow",
            "source": request.get("bakePrompt") or request["source"],
            "contentKey": key,
        })
    return chosen[:limit] if limit else chosen


def select_pool_prompts(plan, limit):
    """The original tag-filtered pool. Kept for `--pool`; see `select_prompts`."""
    chosen = []
    for motion in ("static", "slow", "dynamic"):
        donors = [r for r in plan["requests"]
                  if r["kind"] == "footage" and (r.get("motion") or "slow") == motion]
        prompts = [p for m, p in POOL if m == motion][:PER_MOTION]
        for index, prompt in enumerate(prompts):
            donor = donors[index] if index < len(donors) else None
            chosen.append({
                "kind": "footage",
                "motion": motion,
                "source": prompt,
                # Fall back to hashing the prompt when the corpus has no request
                # with this motion tag to borrow a key from.
                "contentKey": (donor or {}).get("contentKey")
                or hashlib.sha256(prompt.encode()).hexdigest()[:32],
            })
    return chosen[:limit] if limit else chosen


def encode_all(prompts):
    """Phase one. See the module header on why this is split."""
    print(f"phase 1    embedding {len(prompts)} prompt(s) with the 17.7 GB encoder ...")
    pipe = LTXPipeline.from_pretrained(
        str(PIPE_DIR), transformer=None, vae=None, torch_dtype=torch.bfloat16
    )
    pipe.to("cuda")

    embeds = []
    with torch.no_grad():
        for prompt in prompts:
            pe, pm, ne, nm = pipe.encode_prompt(
                prompt=prompt, negative_prompt=NEGATIVE, do_classifier_free_guidance=True
            )
            embeds.append((pe.to("cpu"), pm.to("cpu"), ne.to("cpu"), nm.to("cpu")))

    del pipe
    torch.cuda.empty_cache()
    print(f"           encoder released, {torch.cuda.memory_allocated() / 1e9:.2f} GB still held")
    return embeds


def load_generator():
    """Phase two: transformer plus VAE, resident, nothing swapping."""
    print("phase 2    loading transformer + VAE ...")
    pipe = LTXPipeline.from_pretrained(
        str(PIPE_DIR), text_encoder=None, tokenizer=None, torch_dtype=torch.bfloat16
    )
    pipe.to("cuda")
    print(f"           {torch.cuda.memory_allocated() / 1e9:.2f} GB resident")
    return pipe


def to_1080p(source, dest):
    """
    Upscale 704x512 to 1920x1080 and normalise to 30fps.

    Same `scale`/`crop` shape `src/adapters/fixture.ts` forces on every fixture
    at fetch time, done here so the committed manifest describes what the
    pipeline will actually see. LTX output is soft after this — that is a real
    property of a 2B video model at this resolution, not something to hide, and
    it is half the point of comparing this library against the Ken Burns one.
    """
    ffmpeg([
        "-y", "-v", "error", "-i", str(source),
        "-vf", (f"scale={W}:{H}:force_original_aspect_ratio=increase:flags=lanczos,"
                f"crop={W}:{H},fps={FPS},format=yuv420p,setsar=1"),
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
        "-g", str(FPS * 2), "-an", str(dest),
    ])


def brightness_of(video):
    """Tagged from the pixels, not from the prompt."""
    result = subprocess.run(
        ["ffmpeg", "-v", "info", "-i", str(video), "-vf",
         "select='eq(n\\,15)',signalstats,metadata=print:key=lavfi.signalstats.YAVG",
         "-frames:v", "1", "-f", "null", "-"],
        capture_output=True, text=True,
    )
    yavg = 128.0
    for line in result.stderr.splitlines():
        if "YAVG" in line:
            try:
                yavg = float(line.split("=")[-1].strip())
            except ValueError:
                pass
    return "dark" if yavg < 80 else ("bright" if yavg > 170 else "mid")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--plan", default=str(ROOT / "runs" / "fixture-plan.json"))
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument(
        "--pool", action="store_true",
        help="Bake the built-in tag pool instead of one clip per corpus request. "
             "Coverage without a corpus; loses the prompt/caption match of item 5.",
    )
    parser.add_argument(
        "--resume", action="store_true",
        help="Skip content keys whose .mp4 is already on disk. An 80-minute bake "
             "should not restart from zero because one clip failed.",
    )
    args = parser.parse_args()

    if not PIPE_DIR.exists():
        raise SystemExit(
            "LTX weights missing. Fetch them:\n"
            "  python tools/local-gen/fetch-models.py --only ltx"
        )
    plan_file = Path(args.plan)
    if not plan_file.exists():
        raise SystemExit(f"No plan at {plan_file}. Run: npx tsx scripts/fixture-plan.ts")

    plan = json.loads(plan_file.read_text(encoding="utf-8"))
    wanted = (select_pool_prompts if args.pool else select_prompts)(plan, args.limit)
    OUT.mkdir(parents=True, exist_ok=True)

    def clip_path(request):
        motion = request.get("motion") or "slow"
        return OUT / f"ltx-{motion}-{request['contentKey'][:12]}.mp4"

    # `--resume` splits the plan; it never shrinks it.
    #
    # The first version filtered `wanted` down to the clips still missing, which
    # loses the ones already made: they are skipped at generation *and* absent
    # from `entries`, so the manifest written at the end would not mention them
    # and 2.5 hours of GPU would sit on disk unreferenced. Resume means "do not
    # regenerate", not "do not record" — so the existing files are probed and
    # catalogued exactly as if this run had produced them.
    already = []
    if args.resume:
        pending = []
        for request in wanted:
            (already if clip_path(request).exists() else pending).append(request)
        print(f"resume     {len(already)} clip(s) already on disk, {len(pending)} to go")
        wanted = pending


    print(f"provider   {PROVIDER}")
    print(f"source     {'built-in pool' if args.pool else 'corpus, one clip per contentKey'}")
    print(f"clips      {len(wanted)}  ({GEN_W}x{GEN_H}, {NUM_FRAMES} frames @ {GEN_FPS}fps, {STEPS} steps)")
    print("")

    entries = []

    for request in already:
        mp4 = clip_path(request)
        duration = probe_duration(mp4)
        entries.append({
            "file": mp4.name,
            "kind": "footage",
            "durationSec": round(duration, 3),
            "width": W, "height": H,
            "hasAudio": False,
            "tags": {
                "motion": request.get("motion") or "slow",
                "aspect": "16:9",
                "brightness": brightness_of(mp4),
            },
            "contentKey": request["contentKey"],
            "producedBy": f"ltx-video-2b ({GEN_W}x{GEN_H}, {STEPS} steps) + ffmpeg upscale",
            "licence": "LTXV Open Weights",
            "nonCommercial": False,
            "source": request["source"],
        })
    if already:
        print(f"catalogued {len(already)} clip(s) from a previous run")

    if not wanted:
        print("nothing left to generate")

    embeds = encode_all([r["source"] for r in wanted]) if wanted else []
    # Loading the 7.17 GB transformer to generate nothing is pure cost; a fully
    # resumed run has every clip already and only needs to write the manifest.
    pipe = load_generator() if wanted else None
    print("")

    # NOT re-initialised here: `entries` already holds the clips a previous run
    # made, catalogued above. Resetting it was how the first version of --resume
    # dropped them, which is the bug this whole path exists to avoid.
    for index, request in enumerate(wanted):
        motion = request.get("motion") or "slow"
        key = request["contentKey"]
        stem = f"ltx-{motion}-{key[:12]}"
        raw = OUT / f"{stem}.raw.mp4"
        mp4 = OUT / f"{stem}.mp4"

        pe, pm, ne, nm = embeds[index]
        seed = int(hashlib.sha256(key.encode()).hexdigest()[:8], 16)

        frames = pipe(
            prompt_embeds=pe.to("cuda"),
            prompt_attention_mask=pm.to("cuda"),
            negative_prompt_embeds=ne.to("cuda"),
            negative_prompt_attention_mask=nm.to("cuda"),
            width=GEN_W, height=GEN_H,
            num_frames=NUM_FRAMES, frame_rate=GEN_FPS,
            num_inference_steps=STEPS, guidance_scale=GUIDANCE,
            generator=torch.Generator("cpu").manual_seed(seed),
        ).frames[0]

        export_to_video(frames, str(raw), fps=GEN_FPS)
        to_1080p(raw, mp4)
        raw.unlink(missing_ok=True)

        duration = probe_duration(mp4)
        entries.append({
            "file": mp4.name,
            "kind": "footage",
            "durationSec": round(duration, 3),
            "width": W, "height": H,
            "hasAudio": False,
            "tags": {"motion": motion, "aspect": "16:9", "brightness": brightness_of(mp4)},
            "contentKey": key,
            "producedBy": f"ltx-video-2b ({GEN_W}x{GEN_H}, {STEPS} steps) + ffmpeg upscale",
            "licence": "LTXV Open Weights",
            "nonCommercial": False,
            "source": request["source"],
        })

        preview = request["source"][:44] + ("..." if len(request["source"]) > 44 else "")
        print(f"  [{index + 1:>2}/{len(wanted)}] {motion:<7} {mp4.name:<30} {duration:.2f}s  {preview}")

    manifest = OUT / "library.json"

    # Merge, never replace.
    #
    # This used to write `entries` straight out, which is only correct for a run
    # that bakes the whole library in one go. It is wrong twice over now:
    # `--resume` bakes a subset, so a resumed run would drop every clip an
    # earlier run had made; and `bake-voice.py` merges its speech entries into
    # this same file, so a footage bake would silently delete the voice-overs the
    # corpus needs — leaving a library that looks complete and throws at the
    # first speech request. Same merge-on-(kind, contentKey) discipline
    # `bake-voice.py` already uses, and for the same reason it was given one.
    kept = []
    if manifest.exists():
        existing = json.loads(manifest.read_text(encoding="utf-8"))
        fresh = {(e["kind"], e.get("contentKey")) for e in entries}
        for entry in existing.get("entries", []):
            if (entry["kind"], entry.get("contentKey")) in fresh:
                continue          # re-baked this run; the new one wins
            if not (OUT / entry["file"]).exists():
                continue          # the media is gone; do not advertise it
            kept.append(entry)

    merged = kept + entries
    merged.sort(key=lambda e: (e["kind"], e.get("contentKey") or "", e["file"]))

    library = {
        "schemaVersion": 1,
        "providerId": PROVIDER,
        "version": f"ltx{BAKE_VERSION}",
        "note": (
            "Real text-to-video from LTX-Video 2B, upscaled from 704x512. One clip per "
            "corpus contentKey, generated from that request's own prompt with the item-22 "
            "look lock applied at plan time, so the fixture adapter's exact-match tier "
            "hits and footage matches the caption it plays under (workbook item 5). Speech "
            "entries are merged in by bake-voice.py. The soft look is a property of a 2B "
            "model at this resolution and is deliberately not hidden; comparing against "
            "fixture-kenburns is the point."
        ),
        "entries": merged,
    }
    manifest.write_text(json.dumps(library, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    print("")
    print(
        f"wrote assets/fixtures/{PROVIDER}/library.json  "
        f"({len(merged)} entries: {len(entries)} baked now, {len(kept)} kept)"
    )
    print(f"next:  npx tsx scripts/fixture-check.ts --provider {PROVIDER}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
