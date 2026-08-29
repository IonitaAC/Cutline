"""
LOCAL TESTING ONLY - not part of the shipped pipeline.
See tools/local-gen/README.md.

Downloads exactly the weights the bake scripts need, and nothing else.

    python tools/local-gen/fetch-models.py            # everything
    python tools/local-gen/fetch-models.py --only piper
    python tools/local-gen/fetch-models.py --list     # sizes, download nothing

## Why this is targeted rather than `snapshot_download(repo)`

`Lightricks/LTX-Video` carries every checkpoint the project has ever shipped -
0.9.0 through 0.9.8, 2B and 13B, several in more than one precision. A blanket
snapshot is well over 100 GB, and 90% of it is versions nothing here loads.
Same story, less dramatically, for FLUX: the official repo holds a 23.8 GB
bf16 transformer that is pointless to fetch when the GGUF build below replaces
it at 6.8 GB and fits in 12 GB of VRAM without offloading.

So every entry pins its files. The cost is that a version bump is a code change
here; that is the correct cost, because the checkpoint identity is part of the
fixture library's `version` and therefore part of every cache key it produces.

## Where things land

Everything under `Local-Hosted Models/`, never the user profile: this machine has
~25 GB free on C: and ~800 GB on D:. `HF_HOME` is set below before any HF import
reads it, which is why the env assignment sits above those imports rather than in
a tidy block at the top.
"""

import argparse
import os
import sys
from pathlib import Path

# Repo root, from this file, rather than from cwd.
ROOT = Path(__file__).resolve().parents[2]
MODELS = ROOT / "Local-Hosted Models"

# Must precede the huggingface_hub import: the cache location is read at import.
os.environ.setdefault("HF_HOME", str(MODELS / "hf"))
os.environ.setdefault("TORCH_HOME", str(MODELS / "torch"))

from huggingface_hub import hf_hub_download, snapshot_download  # noqa: E402


# --------------------------------------------------------------------------
# What each bake script needs.
#
# `licence` and `nonCommercial` are carried through into every library.json
# entry the bake writes. This is an internal tool that gets handed to a company;
# "what is this built on" should be answerable from the repo rather than from
# somebody's memory of which checkpoint was loaded that afternoon.
# --------------------------------------------------------------------------

# The image stack, and why it is assembled from two repos.
#
# `black-forest-labs/FLUX.1-schnell` is Apache-2.0 but the repo is **gated**:
# metadata reads fine and every file fetch returns GatedRepoError until an HF
# account has accepted the terms. Verified 5 August 2026. Requiring a personal
# access token to run the test suite is a bad trade for a testing convenience
# that is not part of the handoff, so nothing here needs one.
#
# `shuttleai/shuttle-3-diffusion` is Apache-2.0, ungated, and a FLUX-schnell
# architecture model - so its CLIP-L, T5-XXL and VAE are exactly the ones the
# GGUF transformer below expects, and it doubles as the fallback if the GGUF
# assembly ever stops working (pull `transformer/**` and drop the GGUF).
IMAGE_REPO = "shuttleai/shuttle-3-diffusion"
FLUX_GGUF_REPO = "city96/FLUX.1-schnell-gguf"
FLUX_GGUF_FILE = "flux1-schnell-Q4_K_S.gguf"
LTX_REPO = "Lightricks/LTX-Video"
PIPER_REPO = "rhasspy/piper-voices"

# Romanian, and the fallback that makes the whole per-language map safe.
# Piper is MIT and CPU-only ONNX, so it needs none of the CUDA stack above.
PIPER_FILES = [
    "ro/ro_RO/mihai/medium/ro_RO-mihai-medium.onnx",
    "ro/ro_RO/mihai/medium/ro_RO-mihai-medium.onnx.json",
    "en/en_US/lessac/medium/en_US-lessac-medium.onnx",
    "en/en_US/lessac/medium/en_US-lessac-medium.onnx.json",
]

TARGETS = {
    "piper": {
        "what": "Piper voices (ro_RO-mihai, en_US-lessac), CPU ONNX",
        "approx_gb": 0.13,
        "licence": "MIT",
        "non_commercial": False,
    },
    "flux": {
        "what": "FLUX.1-schnell GGUF Q4_K_S transformer + shuttle-3 T5/CLIP/VAE",
        "approx_gb": 17.0,
        "licence": "Apache-2.0",
        "non_commercial": False,
    },
    "ltx": {
        "what": "LTX-Video 2B, diffusers format (repo total is 254 GB; this pins ~16)",
        "approx_gb": 16.0,
        "licence": "LTXV Open Weights (see repo)",
        "non_commercial": False,
    },
}


def fetch_piper() -> None:
    dest = MODELS / "piper"
    dest.mkdir(parents=True, exist_ok=True)
    for name in PIPER_FILES:
        path = hf_hub_download(
            repo_id=PIPER_REPO,
            filename=name,
            local_dir=str(dest),
        )
        print(f"    {name}  ->  {Path(path).stat().st_size / 1e6:.1f} MB")


def fetch_flux() -> None:
    # 6.8 GB, and it fits in 12 GB of VRAM without CPU offload - which matters
    # when the bake is 55 images rather than one.
    path = hf_hub_download(
        repo_id=FLUX_GGUF_REPO,
        filename=FLUX_GGUF_FILE,
        local_dir=str(MODELS / "flux-gguf"),
    )
    print(f"    {FLUX_GGUF_FILE}  ->  {Path(path).stat().st_size / 1e9:.2f} GB")

    # Encoders, tokenizers, VAE and configs. `transformer/**` (24 GB across three
    # shards) and the redundant 23.8 GB single-file checkpoint are both excluded:
    # the GGUF above replaces them. Pull `transformer/**` instead of the GGUF if
    # the assembly ever needs to fall back to native bf16.
    snapshot_download(
        repo_id=IMAGE_REPO,
        local_dir=str(MODELS / "flux"),
        allow_patterns=[
            "model_index.json",
            "scheduler/**",
            "tokenizer/**",
            "tokenizer_2/**",
            "text_encoder/**",
            "text_encoder_2/**",
            "vae/**",
            # The architecture description, ~2 KB. `from_single_file` needs it to
            # know what the GGUF tensors mean; the 24 GB of weights beside it are
            # exactly what the GGUF replaces.
            "transformer/config.json",
        ],
        ignore_patterns=["*.pth", "*.ckpt", "transformer/*.safetensors",
                         "shuttle-3-diffusion.safetensors"],
    )
    print("    encoders + vae + transformer config ok")


def fetch_ltx() -> None:
    # The repo holds every checkpoint the project has shipped - 13B and 2B, dev
    # and distilled, bf16 and fp8, versions 0.9.0 to 0.9.8. 254 GB in total.
    # This pins the 2B diffusers layout and nothing else; the bare top-level
    # `.safetensors` files are single-file variants of what the folders hold.
    snapshot_download(
        repo_id=LTX_REPO,
        local_dir=str(MODELS / "ltx-video"),
        allow_patterns=[
            "model_index.json",
            "scheduler/**",
            "tokenizer/**",
            "text_encoder/**",
            "vae/**",
            "transformer/**",
        ],
        ignore_patterns=["*.pth", "*.ckpt", "*.safetensors.index.json.bak"],
    )
    print("    ltx-video 2b ok")


FETCHERS = {"piper": fetch_piper, "flux": fetch_flux, "ltx": fetch_ltx}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--only", action="append", choices=sorted(TARGETS), default=None)
    parser.add_argument("--list", action="store_true")
    args = parser.parse_args()

    wanted = args.only or sorted(TARGETS)

    print(f"cache      {MODELS}")
    total = sum(TARGETS[name]["approx_gb"] for name in wanted)
    print(f"targets    {', '.join(wanted)}  (~{total:.1f} GB)")
    for name in wanted:
        spec = TARGETS[name]
        flag = "  NON-COMMERCIAL" if spec["non_commercial"] else ""
        print(f"  {name:<8} {spec['what']}  [{spec['licence']}]{flag}")
    print()

    if args.list:
        return 0

    for name in wanted:
        print(f"fetching {name} ...")
        FETCHERS[name]()
        print()

    print("done. Weights are gitignored (see .gitignore, 'Local-Hosted Models/').")
    return 0


if __name__ == "__main__":
    sys.exit(main())
