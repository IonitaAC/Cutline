"""
LOCAL TESTING ONLY - not part of the shipped pipeline.
See tools/local-gen/README.md.

Bakes the picture half of a fixture library: one still per footage prompt, given
motion by an FFmpeg pan/zoom, encoded to native 1920x1080.

    npx tsx scripts/fixture-plan.ts
    python tools/local-gen/bake-footage-kenburns.py
    python tools/local-gen/bake-footage-kenburns.py --limit 6   # a quick look

## Why a still plus a camera move, rather than a video model

Two reasons, and the second is the one that matters.

**Resolution.** The pipeline renders 1920x1080 and every template uses
`object-fit: cover`. A 768x512 video-model output upscales to fill that frame,
which softens exactly the high-frequency detail that makes a caption hard to
read - so the legibility question comes back easier than it really is. A
1024x1024 still cropped and panned across 1080 lines stays sharp.

**Controllability.** `FootageRequest.options.motion` is `static | slow |
dynamic`, and an adapter that ignores it is lying about honouring the request.
A pan/zoom maps onto those three honestly, in a way a text-to-video prompt does
not: asking a model for "slow" motion and getting a whip-pan is not something
the adapter can detect, and a `static` scene handed a whip-pan is a layout bug
nobody can trace back.

`bake-footage-ltx.py` is the other half of the answer - a real video model, with
real artifacts, closer to what Kling will hand back. Neither replaces the other:
this one is the sharp, controlled case, that one is the honest-demo case.

## The model, and why not FLUX proper

`black-forest-labs/FLUX.1-schnell` is Apache-2.0 but the repo is **gated** - any
file fetch returns GatedRepoError until an HF account has accepted the terms.
Requiring a personal access token to run a test suite is a bad trade for
something that is not part of the handoff.

So: the ungated `city96/FLUX.1-schnell-gguf` transformer at Q4_K_S (6.8 GB,
fits 12 GB of VRAM without CPU offload, which matters across ~55 images) on top
of `shuttleai/shuttle-3-diffusion`'s encoders and VAE - Apache-2.0, ungated, and
FLUX-schnell architecture, so they are precisely the components that transformer
expects.

## Determinism

Seeded per prompt from the content key, so the same prompt always produces the
same image. The output is then frozen to disk and the pipeline only ever reads
files - see the header of src/adapters/fixture.ts for why the model is never in
the render loop.
"""

import argparse
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

# Romanian prompts and copy go through stdout, and Windows still defaults the
# console to cp1252, which has no code point for `ț` (U+021B). Printing a
# progress line then kills the run *after* the image was generated - the work is
# done and thrown away. Same family as the PowerShell UTF-8 trap in HANDOFF 3.
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.stderr.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parents[2]
MODELS = ROOT / "Local-Hosted Models"
os.environ.setdefault("HF_HOME", str(MODELS / "hf"))
os.environ.setdefault("TORCH_HOME", str(MODELS / "torch"))

import torch  # noqa: E402
from diffusers import FluxPipeline, FluxTransformer2DModel, GGUFQuantizationConfig  # noqa: E402

W, H, FPS = 1920, 1080, 30
GEN = 1024                # square generation, cropped and panned to 16:9
STEPS = 4                 # schnell is a 4-step model; more does nothing
SECONDS = 6.0             # trim headroom over the 2-5s a request asks for

# Part of the library version, hence part of every cache key. Bump on a model,
# step-count or motion-curve change.
BAKE_VERSION = "1"

GGUF = MODELS / "flux-gguf" / "flux1-schnell-Q4_K_S.gguf"
PIPE_DIR = MODELS / "flux"

# `motion` is a request option, so it has to mean something. These are the
# zoompan endpoints that make it mean something.
MOTION = {
    "static":  {"zoom_from": 1.02, "zoom_to": 1.04, "drift": 0.01},
    "slow":    {"zoom_from": 1.00, "zoom_to": 1.14, "drift": 0.06},
    "dynamic": {"zoom_from": 1.00, "zoom_to": 1.34, "drift": 0.18},
}

STYLE_SUFFIX = (
    "cinematic still, shallow depth of field, natural light, "
    "photographic, high detail, no text, no watermark"
)


def ffmpeg(args: list[str]) -> None:
    result = subprocess.run(["ffmpeg", *args], capture_output=True, text=True)
    if result.returncode != 0:
        raise SystemExit(f"ffmpeg failed:\n{result.stderr[-1500:]}")


def encode_all(prompts: list[str]) -> list[tuple[torch.Tensor, torch.Tensor]]:
    """
    Phase one: every prompt embedded, then the encoders dropped.

    The tidy version of this script called `enable_model_cpu_offload()` and
    generated in one pass. It **segfaulted after the first image** - Q4 tensors
    being shuffled between host and device on every call, which is a code path
    the GGUF loader does not survive here.

    Splitting the work removes the swap rather than working around it: T5-XXL
    (9.5 GB) and the Q4 transformer (6.8 GB) never need to be resident at the
    same time, so neither has to move mid-run. It is also faster - the encoders
    load once for 55 prompts instead of being paged in 55 times.
    """
    print(f"phase 1    embedding {len(prompts)} prompt(s) ...")
    pipe = FluxPipeline.from_pretrained(
        str(PIPE_DIR), transformer=None, vae=None, torch_dtype=torch.bfloat16
    )
    pipe.to("cuda")

    embeds = []
    with torch.no_grad():
        for prompt in prompts:
            prompt_embeds, pooled, _ = pipe.encode_prompt(
                prompt=prompt, prompt_2=None, max_sequence_length=256
            )
            embeds.append((prompt_embeds.to("cpu"), pooled.to("cpu")))

    del pipe
    torch.cuda.empty_cache()
    print(f"           encoders released, {torch.cuda.memory_allocated() / 1e9:.2f} GB still held")
    return embeds


def load_generator() -> FluxPipeline:
    """Phase two: transformer plus VAE, resident, nothing swapping."""
    if not GGUF.exists() or not PIPE_DIR.exists():
        raise SystemExit(
            "Weights missing. Fetch them:\n"
            "  python tools/local-gen/fetch-models.py --only flux"
        )
    print("phase 2    loading GGUF transformer + VAE ...")
    # `config` points at shuttle-3's transformer/config.json rather than at the
    # FLUX repo, which is gated. Same architecture, ~2 KB, no token needed.
    transformer = FluxTransformer2DModel.from_single_file(
        str(GGUF),
        quantization_config=GGUFQuantizationConfig(compute_dtype=torch.bfloat16),
        torch_dtype=torch.bfloat16,
        config=str(PIPE_DIR),
        subfolder="transformer",
    )
    pipe = FluxPipeline.from_pretrained(
        str(PIPE_DIR),
        transformer=transformer,
        text_encoder=None,
        text_encoder_2=None,
        tokenizer=None,
        tokenizer_2=None,
        torch_dtype=torch.bfloat16,
    )
    pipe.to("cuda")
    print(f"           {torch.cuda.memory_allocated() / 1e9:.2f} GB resident")
    return pipe


def ken_burns(image: Path, dest: Path, motion: str) -> None:
    """Crop 1:1 -> 16:9 and push a slow move across it. Deterministic."""
    spec = MOTION.get(motion, MOTION["slow"])
    frames = int(SECONDS * FPS)
    z0, z1, drift = spec["zoom_from"], spec["zoom_to"], spec["drift"]

    # zoompan works on an upscaled source so the move does not reveal softness.
    zoom = f"{z0}+({z1}-{z0})*on/{frames}"
    x = f"iw/2-(iw/zoom/2)+(iw*{drift})*(on/{frames}-0.5)"
    y = f"ih/2-(ih/zoom/2)"
    chain = (
        f"scale={GEN * 2}:{GEN * 2}:flags=lanczos,"
        f"zoompan=z='{zoom}':x='{x}':y='{y}':d={frames}:s={W}x{H}:fps={FPS},"
        f"format=yuv420p,setsar=1"
    )
    ffmpeg([
        "-y", "-v", "error", "-loop", "1", "-i", str(image),
        "-t", f"{SECONDS:.3f}", "-vf", chain,
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
        "-g", str(FPS * 2), "-an", str(dest),
    ])


def brightness_of(video: Path) -> str:
    """Tag from the real pixels, not from the prompt. See the tags note below."""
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


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--provider", default="fixture-kenburns")
    parser.add_argument("--plan", default=str(ROOT / "runs" / "fixture-plan.json"))
    parser.add_argument("--limit", type=int, default=0, help="bake only the first N prompts")
    args = parser.parse_args()

    plan_file = Path(args.plan)
    if not plan_file.exists():
        raise SystemExit(f"No plan at {plan_file}. Run: npx tsx scripts/fixture-plan.ts")
    plan = json.loads(plan_file.read_text(encoding="utf-8"))

    wanted = [r for r in plan["requests"] if r["kind"] == "footage"]
    if args.limit:
        wanted = wanted[: args.limit]

    out_dir = ROOT / "assets" / "fixtures" / args.provider
    out_dir.mkdir(parents=True, exist_ok=True)

    print(f"provider   {args.provider}")
    print(f"prompts    {len(wanted)} footage request(s)")

    embeds = encode_all([f"{r['source']}, {STYLE_SUFFIX}" for r in wanted])
    pipe = load_generator()
    print()

    entries = []
    for index, request in enumerate(wanted):
        key = request["contentKey"]
        motion = request["motion"] or "slow"
        stem = f"footage-{motion}-{key[:12]}"
        png = out_dir / f"{stem}.png"
        mp4 = out_dir / f"{stem}.mp4"

        # Seeded from the content key: same prompt, same image, every time.
        seed = int(hashlib.sha256(key.encode()).hexdigest()[:8], 16)
        prompt_embeds, pooled = embeds[index]

        image = pipe(
            prompt_embeds=prompt_embeds.to("cuda"),
            pooled_prompt_embeds=pooled.to("cuda"),
            width=GEN, height=GEN,
            num_inference_steps=STEPS,
            guidance_scale=0.0,                       # schnell is guidance-free
            generator=torch.Generator("cpu").manual_seed(seed),
        ).images[0]
        image.save(png)

        ken_burns(png, mp4, motion)
        png.unlink(missing_ok=True)

        entries.append({
            "file": mp4.name,
            "kind": "footage",
            "durationSec": SECONDS,
            "width": W,
            "height": H,
            "hasAudio": False,
            "tags": {"motion": motion, "aspect": "16:9", "brightness": brightness_of(mp4)},
            "contentKey": key,
            "producedBy": f"flux.1-schnell-gguf-Q4_K_S+shuttle-3-encoders+ffmpeg zoompan",
            "licence": "Apache-2.0",
            "nonCommercial": False,
            "source": request["source"],
        })

        preview = request["source"][:46] + ("..." if len(request["source"]) > 46 else "")
        print(f"  [{index + 1:>2}/{len(wanted)}] {motion:<7} {mp4.name:<34} {preview}")

    # Merge: the voice bake writes the same file, and whichever runs second must
    # not delete the first.
    manifest = out_dir / "library.json"
    if manifest.exists():
        library = json.loads(manifest.read_text(encoding="utf-8"))
        keep = [e for e in library.get("entries", []) if e["kind"] != "footage"]
        library["entries"] = keep + entries
        suffix = library.get("version", "0").split("+", 1)
        tail = f"+{suffix[1]}" if len(suffix) > 1 else ""
        library["version"] = f"kb{BAKE_VERSION}{tail}"
    else:
        library = {
            "schemaVersion": 1,
            "providerId": args.provider,
            "version": f"kb{BAKE_VERSION}",
            "note": "Footage only so far; run bake-voice.py to complete this library.",
            "entries": entries,
        }
    library["note"] = (
        "Baked by tools/local-gen/. Footage: FLUX.1-schnell GGUF stills given motion "
        "by an ffmpeg pan/zoom. Speech: see per-entry producedBy."
    )

    manifest.write_text(json.dumps(library, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print()
    print(f"wrote assets/fixtures/{args.provider}/library.json  "
          f"({len(library['entries'])} entries, version {library['version']})")
    print(f"next:  npx tsx scripts/fixture-check.ts --provider {args.provider}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
