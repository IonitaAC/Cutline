/**
 * Music beds — implementation plan §7.
 *
 * These are synthesised note by note in Node rather than assembled from ffmpeg
 * noise sources. The previous version used `anoisesrc=color=pink` under a gated
 * sine and, correctly, sounded like radio static: pink noise is noise, and a
 * kick pulse does not make it music.
 *
 * What is here now is a small subtractive synth and an arrangement: a chord
 * progression, a bass following the root, an arpeggio, and drums, layered per
 * section so the energy values in the manifest describe something real. It is
 * not a replacement for a licensed track, but it is music — you can tell the
 * chord changes apart, and cutting to it tells you whether the beat grid works.
 *
 * Still exact by construction: the first downbeat is at t=0 and the BPM is
 * whatever the table says, so `downbeatOffsetMs: 0` is true rather than
 * annotated by ear.
 *
 *   node scripts/make-music.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'assets', 'music');

const SR = 48000;

/* ─────────────── deterministic noise (percussion only) ─────────────── */

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  };
}

/* ─────────────── pitch ─────────────── */

const midiToHz = m => 440 * 2 ** ((m - 69) / 12);

/** Chord shapes as semitone offsets from the root. */
const MINOR = [0, 3, 7];
const MAJOR = [0, 4, 7];

/* ─────────────── oscillators ─────────────── */

const sine = p => Math.sin(2 * Math.PI * p);
const saw = p => 2 * (p - Math.floor(p + 0.5));
const triangle = p => 2 * Math.abs(2 * (p - Math.floor(p + 0.5))) - 1;

/** Attack/decay/sustain/release, all seconds. */
function adsr(t, dur, a, d, s, r) {
  if (t < 0 || t > dur + r) return 0;
  if (t < a) return t / a;
  if (t < a + d) return 1 - (1 - s) * ((t - a) / d);
  if (t < dur) return s;
  return s * Math.max(0, 1 - (t - dur) / r);
}

/* ─────────────── voices ─────────────── */

/** Detuned saw pair through a one-pole lowpass. Warm, sits behind everything. */
function addPad(buf, startSec, durSec, midi, gain) {
  const f = midiToHz(midi);
  const n0 = Math.floor(startSec * SR);
  const n1 = Math.min(buf.length, Math.ceil((startSec + durSec + 0.8) * SR));
  let lp = 0;
  for (let n = n0; n < n1; n++) {
    const t = (n - n0) / SR;
    const env = adsr(t, durSec, 0.35, 0.4, 0.75, 0.6);
    if (env <= 0) continue;
    const p = (f * t) % 1;
    const pDetune = (f * 1.005 * t) % 1;
    const raw = (saw(p) + saw(pDetune)) * 0.5;
    lp += (raw - lp) * 0.06;            // ~2 kHz one-pole
    buf[n] += lp * env * gain;
  }
}

/** Triangle with a short decay: the arpeggio and top line. */
function addPluck(buf, startSec, durSec, midi, gain) {
  const f = midiToHz(midi);
  const n0 = Math.floor(startSec * SR);
  const n1 = Math.min(buf.length, Math.ceil((startSec + durSec + 0.25) * SR));
  for (let n = n0; n < n1; n++) {
    const t = (n - n0) / SR;
    const env = adsr(t, durSec, 0.004, 0.12, 0.35, 0.18);
    if (env <= 0) continue;
    buf[n] += triangle((f * t) % 1) * env * gain;
  }
}

/** Filtered saw an octave or two down. */
function addBass(buf, startSec, durSec, midi, gain) {
  const f = midiToHz(midi);
  const n0 = Math.floor(startSec * SR);
  const n1 = Math.min(buf.length, Math.ceil((startSec + durSec + 0.15) * SR));
  let lp = 0;
  for (let n = n0; n < n1; n++) {
    const t = (n - n0) / SR;
    const env = adsr(t, durSec, 0.006, 0.09, 0.85, 0.1);
    if (env <= 0) continue;
    lp += (saw((f * t) % 1) - lp) * 0.035;
    buf[n] += lp * env * gain;
  }
}

/** Pitch-swept sine. The body of the beat. */
function addKick(buf, startSec, gain) {
  const n0 = Math.floor(startSec * SR);
  const n1 = Math.min(buf.length, n0 + Math.ceil(0.34 * SR));
  let phase = 0;
  for (let n = n0; n < n1; n++) {
    const t = (n - n0) / SR;
    const f = 42 + 115 * Math.exp(-t / 0.022);
    phase += f / SR;
    buf[n] += sine(phase) * Math.exp(-t / 0.14) * gain;
  }
}

/** Noise burst plus a tuned ring. */
function addSnare(buf, startSec, gain, rng) {
  const n0 = Math.floor(startSec * SR);
  const n1 = Math.min(buf.length, n0 + Math.ceil(0.22 * SR));
  for (let n = n0; n < n1; n++) {
    const t = (n - n0) / SR;
    const env = Math.exp(-t / 0.055);
    buf[n] += (rng() * 0.7 + sine(190 * t) * 0.3) * env * gain;
  }
}

function addHat(buf, startSec, gain, rng, open = false) {
  const decay = open ? 0.16 : 0.035;
  const n0 = Math.floor(startSec * SR);
  const n1 = Math.min(buf.length, n0 + Math.ceil((decay * 4) * SR));
  let hp = 0;
  let prev = 0;
  for (let n = n0; n < n1; n++) {
    const t = (n - n0) / SR;
    const raw = rng();
    hp = 0.85 * (hp + raw - prev);        // one-pole highpass, keeps it thin
    prev = raw;
    buf[n] += hp * Math.exp(-t / decay) * gain;
  }
}

/* ─────────────── arrangement ─────────────── */

const BEDS = [
  {
    id: 'bed-hype-01',
    bpm: 124,
    durationSec: 60,
    /** Root midi note per progression step, with chord quality. */
    progression: [
      { root: 57, chord: MINOR },   // Am
      { root: 53, chord: MAJOR },   // F
      { root: 48, chord: MAJOR },   // C
      { root: 55, chord: MAJOR },   // G
    ],
    sections: [
      { name: 'intro', start: 0.0, energy: 0.30 },
      { name: 'build', start: 8.0, energy: 0.60 },
      { name: 'drop', start: 16.0, energy: 1.00 },
      { name: 'outro', start: 44.0, energy: 0.40 },
    ],
    hits: [16.0, 24.0, 32.0, 40.0],
    endBehavior: 'resolve',
  },
  {
    id: 'bed-calm-01',
    bpm: 90,
    durationSec: 60,
    progression: [
      { root: 48, chord: MAJOR },   // C
      { root: 57, chord: MINOR },   // Am
      { root: 53, chord: MAJOR },   // F
      { root: 55, chord: MAJOR },   // G
    ],
    sections: [
      { name: 'intro', start: 0.0, energy: 0.20 },
      { name: 'body', start: 10.0, energy: 0.45 },
      { name: 'lift', start: 34.0, energy: 0.65 },
      { name: 'outro', start: 50.0, energy: 0.25 },
    ],
    hits: [10.0, 34.0],
    endBehavior: 'fade',
  },

  /*
   * The two beds below exist for one reason: **`downbeatOffsetMs` has never
   * been anything but zero**, so the entire beat-grid offset path has never
   * run.
   *
   * `beat(n) = downbeatOffsetMs/1000 + n * 60/bpm` (plan §7) is currently a
   * tautology here — the arrangement starts at t=0 by construction, so the
   * offset is trivially correct and proves nothing. Every real track has
   * pre-roll; plan §7's own worked example is 210 ms. The schema header in
   * `src/schema/music.ts` is blunt about the stakes: a wrong offset is worse
   * than no beat grid at all, because every cut then lands consistently just
   * off the music, which reads as sloppy rather than as a choice.
   *
   * These are **added rather than applied to the two beds above**, deliberately.
   * `bed-hype-01` and `bed-calm-01` carry eight of the ten eval cases; giving
   * them a pre-roll would move every cut in all eight, invalidating the 60
   * approved golden frames and the eval baseline to test a code path. Adding
   * beds tests the same path and invalidates nothing.
   */
  {
    id: 'bed-offset-01',
    bpm: 112,
    durationSec: 60,
    /** Bar 0 begins 340 ms in, not at t=0. */
    preRollMs: 340,
    progression: [
      { root: 50, chord: MINOR },   // Dm
      { root: 57, chord: MINOR },   // Am
      { root: 53, chord: MAJOR },   // F
      { root: 48, chord: MAJOR },   // C
    ],
    sections: [
      { name: 'intro', start: 0.0, energy: 0.25 },
      { name: 'build', start: 9.0, energy: 0.55 },
      { name: 'drop', start: 18.0, energy: 0.95 },
      { name: 'outro', start: 46.0, energy: 0.35 },
    ],
    hits: [18.0, 30.0, 42.0],
    endBehavior: 'fade',
  },
  {
    id: 'bed-offset-02',
    bpm: 96,
    durationSec: 60,
    /** A deliberately awkward offset: not a round number, not a beat multiple. */
    preRollMs: 175,
    progression: [
      { root: 55, chord: MAJOR },   // G
      { root: 52, chord: MINOR },   // Em
      { root: 48, chord: MAJOR },   // C
      { root: 50, chord: MINOR },   // Dm
    ],
    sections: [
      { name: 'intro', start: 0.0, energy: 0.20 },
      { name: 'body', start: 12.0, energy: 0.50 },
      { name: 'lift', start: 36.0, energy: 0.70 },
      { name: 'outro', start: 52.0, energy: 0.30 },
    ],
    hits: [12.0, 36.0],
    endBehavior: 'fade',
  },
];

const energyAt = (bed, t) => {
  let e = bed.sections[0].energy;
  for (const s of bed.sections) if (t >= s.start) e = s.energy;
  return e;
};

function synthesise(bed) {
  const beat = 60 / bed.bpm;
  const bar = beat * 4;
  const total = bed.durationSec;
  const buf = new Float64Array(Math.ceil(total * SR));
  const rng = makeRng(bed.bpm * 7919);

  /*
   * Pre-roll: everything is written `preRoll` seconds later than its designed
   * position, and the manifest records the same number as `downbeatOffsetMs`.
   * The point is that the two are produced from one value here, so the
   * annotation cannot drift from the audio — which is exactly what makes this a
   * test of the grid maths rather than of somebody's ear.
   */
  const preRoll = (bed.preRollMs ?? 0) / 1000;
  const barsTotal = Math.ceil(total / bar);

  for (let b = 0; b < barsTotal; b++) {
    const barStart = preRoll + b * bar;
    if (barStart >= total) break;

    const step = bed.progression[b % bed.progression.length];
    // Designed time, not shifted: the section table describes the arrangement,
    // and the pre-roll moves the arrangement rather than rewriting it.
    const energy = energyAt(bed, barStart - preRoll);
    const notes = step.chord.map(i => step.root + i);

    // Pad: the chord, held for the bar. Present from the very start so the
    // music enters before the first cut (§12).
    for (const midi of notes) {
      addPad(buf, barStart, bar * 0.95, midi + 12, 0.085 * (0.5 + energy * 0.5));
    }

    // Bass: root on each beat once there is any energy at all.
    if (energy >= 0.25) {
      for (let k = 0; k < 4; k++) {
        addBass(buf, barStart + k * beat, beat * 0.8, step.root - 12, 0.16 * energy);
      }
    }

    // Arpeggio: eighths through the chord, from the build onward.
    if (energy >= 0.5) {
      for (let k = 0; k < 8; k++) {
        const midi = notes[k % notes.length] + 24;
        addPluck(buf, barStart + k * (beat / 2), beat * 0.4, midi, 0.055 * energy);
      }
    }

    // Drums.
    if (energy >= 0.45) {
      addKick(buf, barStart, 0.5 * energy);
      addKick(buf, barStart + beat * 2, 0.5 * energy);
    }
    if (energy >= 0.75) {
      addKick(buf, barStart + beat, 0.32 * energy);
      addKick(buf, barStart + beat * 3, 0.32 * energy);
      addSnare(buf, barStart + beat, 0.16, rng);
      addSnare(buf, barStart + beat * 3, 0.16, rng);
    }
    if (energy >= 0.55) {
      for (let k = 0; k < 8; k++) {
        addHat(buf, barStart + k * (beat / 2), 0.05 * energy, rng, k === 7);
      }
    }
  }

  // Section hits get an extra kick, so `music.hits` marks something audible.
  for (const hit of bed.hits) addKick(buf, preRoll + hit, 0.55);

  // Soft clip, then normalise to a comfortable peak. The audio graph applies
  // the profile's own gain on top, so headroom matters more than level here.
  let peak = 0;
  for (let n = 0; n < buf.length; n++) {
    buf[n] = Math.tanh(buf[n] * 1.1);
    const a = Math.abs(buf[n]);
    if (a > peak) peak = a;
  }
  const scale = peak > 0 ? 0.82 / peak : 1;

  // 16-bit stereo WAV.
  const frames = buf.length;
  const data = Buffer.alloc(frames * 4);
  for (let n = 0; n < frames; n++) {
    const v = Math.max(-1, Math.min(1, buf[n] * scale));
    const s = Math.round(v * 32767);
    data.writeInt16LE(s, n * 4);
    data.writeInt16LE(s, n * 4 + 2);
  }
  return wav(data, 2, SR, 16);
}

function wav(data, channels, sampleRate, bits) {
  const header = Buffer.alloc(44);
  const byteRate = (sampleRate * channels * bits) / 8;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE((channels * bits) / 8, 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/* ─────────────── main ─────────────── */

mkdirSync(OUT, { recursive: true });
console.log('Music beds');

for (const bed of BEDS) {
  const beat = 60 / bed.bpm;
  const wavName = `${bed.id}.wav`;
  writeFileSync(path.join(OUT, wavName), synthesise(bed));

  const manifest = {
    id: bed.id,
    path: `assets/music/${wavName}`,
    durationSec: bed.durationSec,
    bpm: bed.bpm,
    /*
     * Exact by construction, still — but no longer trivially zero. `synthesise`
     * wrote bar 0 at exactly this offset, so the annotation and the audio come
     * from one number and cannot disagree. That is what makes these beds a test
     * of the grid maths in src/retime/ rather than a test of somebody's ear.
     */
    downbeatOffsetMs: bed.preRollMs ?? 0,
    timeSignature: 4,
    // Sections describe the file, so they move with the arrangement. The first
    // stays at 0: the schema requires it, and the pre-roll is part of the intro.
    sections: bed.sections.map(s => ({
      ...s,
      start: s.start === 0 ? 0 : Math.round((s.start + (bed.preRollMs ?? 0) / 1000) * 1000) / 1000,
    })),
    hits: bed.hits.map(h => Math.round((h + (bed.preRollMs ?? 0) / 1000) * 1000) / 1000),
    endBehavior: bed.endBehavior,
    license: 'Synthesised by scripts/make-music.mjs. No rights reserved. Replace with a licensed bed for anything shipped.',
  };
  writeFileSync(path.join(OUT, `${bed.id}.manifest.json`), `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');

  const chords = bed.progression.map(p => p.root).join('-');
  const offset = bed.preRollMs ? `, downbeat +${bed.preRollMs}ms` : '';
  console.log(`  ${bed.id} … ok (${bed.bpm} BPM, beat ${beat.toFixed(4)}s${offset}, roots ${chords})`);
}

console.log(`\nwrote ${BEDS.length} beds to ${OUT}`);
