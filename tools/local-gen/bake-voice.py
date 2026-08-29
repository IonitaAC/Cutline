"""
LOCAL TESTING ONLY - not part of the shipped pipeline.
See tools/local-gen/README.md.

Bakes the speech half of a fixture library: every `avatar` and `voice` request
the corpus makes, synthesised once and frozen.

    npx tsx scripts/fixture-plan.ts                       # writes runs/fixture-plan.json
    python tools/local-gen/bake-voice.py                  # reads it, synthesises
    python tools/local-gen/bake-voice.py --provider fixture-kenburns

## Exact match, and why a miss is fatal

Footage is fungible - any clip tagged `dynamic` will do for a `dynamic` request.
Speech is not. A voice fixture is only correct if it says the words the scene
asks for, so `src/adapters/fixture.ts` matches on `contentKey` and **throws** on
a miss rather than substituting. Serving a sentence nobody wrote would corrupt
every vo_driven duration, every caption split and every ducking envelope
downstream - silently, and plausibly enough that nobody would look.

Which is why the keys come from `scripts/fixture-plan.ts` rather than being
recomputed here. Two implementations of that hash would drift, and the symptom
would surface days later as "no voice for contentKey ..." on some subset of
scenes, with nothing visibly wrong in either file.

## The per-language backend map

Seven of the ten eval prompts are Romanian, and plan 16 names Romanian text
metrics as a live risk. **The mainstream GPU voice-cloning models do not support
Romanian** - XTTS-v2 lists 17 languages and `ro` is not among them; neither
F5-TTS base, Chatterbox Multilingual nor Zonos officially list it. So this takes
a map rather than a model, and Piper (MIT, CPU ONNX, ~63 MB) is the guaranteed
Romanian backend rather than a fallback nobody expects to reach.

Swapping English onto a cloning model is a one-line change to BACKENDS below,
and the right way to decide is to bake one sentence through each candidate and
listen - not to read a feature table.

## Avatars are muxed video, and deliberately not lip-synced

`AvatarRequest` produces a talking-head clip, and `src/audio/graph.ts` picks the
VO with `kind == 'avatar' and hasAudio`, so an avatar entry without an audio
track silently drops the voice-over from the mix. These are a synthesised plate
with the speech muxed on: enough to exercise `hasAudio`, the avatar duration
path and the ducking envelope, and honest about being nothing more. Lip-sync is
out of scope - plan 42 already warns that Kling-class models will not hold
character consistency across shots either.
"""

import argparse
import json
import os
import subprocess
import sys
import wave
from pathlib import Path

# Romanian text goes through stdout and Windows defaults the console to cp1252,
# which cannot encode `ț` (U+021B). See the same note in bake-footage-kenburns.py.
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.stderr.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parents[2]
MODELS = ROOT / "Local-Hosted Models"
os.environ.setdefault("HF_HOME", str(MODELS / "hf"))

from piper import PiperVoice  # noqa: E402

W, H, FPS = 1920, 1080, 30

# Bump when a backend or a voice changes: it is part of the library `version`,
# and therefore part of every cache key the provider produces.
BAKE_VERSION = "1"

BACKENDS = {
    "ro": {
        "engine": "piper",
        "model": MODELS / "piper/ro/ro_RO/mihai/medium/ro_RO-mihai-medium.onnx",
        "id": "piper:ro_RO-mihai-medium",
        "licence": "MIT",
        "non_commercial": False,
    },
    "en": {
        # Swap to xtts-v2 / f5-tts here once one has been baked and listened to.
        # Both carry non-commercial weights; set non_commercial accordingly.
        "engine": "piper",
        "model": MODELS / "piper/en/en_US/lessac/medium/en_US-lessac-medium.onnx",
        "id": "piper:en_US-lessac-medium",
        "licence": "MIT",
        "non_commercial": False,
    },
}

_LOADED: dict[str, PiperVoice] = {}


def voice_for(language: str) -> tuple[PiperVoice, dict]:
    spec = BACKENDS.get(language)
    if spec is None:
        raise SystemExit(
            f"No voice backend for language {language!r}. "
            f"Known: {', '.join(sorted(BACKENDS))}. Add one to BACKENDS."
        )
    if not Path(spec["model"]).exists():
        raise SystemExit(
            f"Voice model missing: {spec['model']}\n"
            f"  Fetch it:  python tools/local-gen/fetch-models.py --only piper"
        )
    if language not in _LOADED:
        _LOADED[language] = PiperVoice.load(str(spec["model"]))
    return _LOADED[language], spec


def ffmpeg(args: list[str]) -> None:
    result = subprocess.run(["ffmpeg", *args], capture_output=True, text=True)
    if result.returncode != 0:
        raise SystemExit(f"ffmpeg failed:\n{result.stderr[-1500:]}")


def synth_wav(text: str, language: str, dest: Path) -> float:
    """Synthesise to 48 kHz mono PCM - what the pipeline normalises to anyway."""
    voice, _ = voice_for(language)
    raw = dest.with_suffix(".raw.wav")
    with wave.open(str(raw), "wb") as handle:
        voice.synthesize_wav(text, handle)

    ffmpeg(["-y", "-v", "error", "-i", str(raw),
            "-ac", "1", "-ar", "48000", "-c:a", "pcm_s16le", str(dest)])
    raw.unlink(missing_ok=True)

    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=nw=1:nk=1", str(dest)],
        capture_output=True, text=True, check=True,
    )
    return float(probe.stdout.strip())


def make_avatar(wav: Path, dest: Path, seconds: float, seed: int) -> None:
    """A slowly-drifting plate with the speech muxed on. Not a person, on purpose."""
    hue = (seed * 47) % 360
    ffmpeg([
        "-y", "-v", "error",
        "-f", "lavfi", "-i",
        f"gradients=size={W}x{H}:rate={FPS}:c0=0x101820:c1=0x2a3f66:speed=0.015:seed={seed}",
        "-i", str(wav),
        "-t", f"{seconds:.3f}",
        "-vf", f"format=yuv420p,fps={FPS},hue=h={hue}",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-g", str(FPS * 2),
        "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
        "-shortest", str(dest),
    ])


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--provider", default="fixture-kenburns")
    parser.add_argument("--plan", default=str(ROOT / "runs" / "fixture-plan.json"))
    args = parser.parse_args()

    plan_file = Path(args.plan)
    if not plan_file.exists():
        raise SystemExit(
            f"No plan at {plan_file}.\n"
            f"  Generate it:  npx tsx scripts/fixture-plan.ts"
        )
    plan = json.loads(plan_file.read_text(encoding="utf-8"))

    out_dir = ROOT / "assets" / "fixtures" / args.provider
    out_dir.mkdir(parents=True, exist_ok=True)

    speech = [r for r in plan["requests"] if r["kind"] in ("avatar", "voice")]
    print(f"provider   {args.provider}")
    print(f"plan       {plan_file.name}  ({len(speech)} speech request(s))")
    for language, spec in BACKENDS.items():
        print(f"backend    {language} -> {spec['id']}  [{spec['licence']}]")
    print()

    entries = []
    for index, request in enumerate(speech):
        language = request["language"] or "ro"
        key = request["contentKey"]
        stem = f"{request['kind']}-{language}-{key[:12]}"

        wav = out_dir / f"{stem}.wav"
        seconds = synth_wav(request["source"], language, wav)

        _, spec = voice_for(language)
        if request["kind"] == "avatar":
            mp4 = out_dir / f"{stem}.mp4"
            make_avatar(wav, mp4, seconds, seed=index + 1)
            wav.unlink(missing_ok=True)
            file_name, has_audio, width, height = mp4.name, True, W, H
        else:
            file_name, has_audio, width, height = wav.name, True, None, None

        entry = {
            "file": file_name,
            "kind": request["kind"],
            "durationSec": round(seconds, 3),
            "hasAudio": has_audio,
            "tags": {"language": language},
            "contentKey": key,
            "producedBy": spec["id"] + ("+ffmpeg plate" if request["kind"] == "avatar" else ""),
            "licence": spec["licence"],
            "nonCommercial": spec["non_commercial"],
            "source": request["source"],
        }
        if width:
            entry["width"], entry["height"] = width, height
        entries.append(entry)

        preview = request["source"][:52] + ("..." if len(request["source"]) > 52 else "")
        print(f"  [{index + 1:>2}/{len(speech)}] {language}  {seconds:>5.2f}s  {file_name:<34} {preview}")

    # Merge into an existing library rather than replacing it: the footage bake
    # writes the same file, and whichever runs second must not delete the first.
    #
    # **Merged per entry, keyed on contentKey — not per kind.** The first version
    # kept `footage` and replaced every speech entry with whatever this run
    # produced, which is right only when one plan covers the whole library. It
    # does not: `scripts/fixture-plan.ts` takes a `--draft`, so baking the one
    # clip `examples/trailer-ro.storyboard.json` needs silently dropped the 18
    # entries baked from the eval set. The media survived on disk and only the
    # manifest lost them, which is the quietest possible version of that failure
    # and the reason it is worth being explicit here.
    manifest = out_dir / "library.json"
    if manifest.exists():
        library = json.loads(manifest.read_text(encoding="utf-8"))
        previous = library.get("entries", [])

        merged = {}
        for entry in previous:
            if entry["kind"] == "footage":
                continue
            merged[(entry["kind"], entry.get("contentKey"))] = entry
        # This run wins on collision: a re-bake with a different voice should
        # replace the entry it re-made, and leave every other one alone.
        for entry in entries:
            merged[(entry["kind"], entry.get("contentKey"))] = entry

        footage = [e for e in previous if e["kind"] == "footage"]
        library["entries"] = footage + list(merged.values())
        library["version"] = f"{library.get('version', '1').split('+')[0]}+voice{BAKE_VERSION}"
    else:
        library = {
            "schemaVersion": 1,
            "providerId": args.provider,
            "version": f"0+voice{BAKE_VERSION}",
            "note": "Speech only so far; run a footage bake to complete this library.",
            "entries": entries,
        }

    manifest.write_text(json.dumps(library, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print()
    print(f"wrote assets/fixtures/{args.provider}/library.json  "
          f"({len(library['entries'])} entries, version {library['version']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
