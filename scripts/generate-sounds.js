#!/usr/bin/env node
/**
 * Synthesize the two bundled notification sounds into media/sounds/:
 *
 *   needs-input.wav  E5 -> A5, a rising perfect fourth. It ends high, the way a
 *                    spoken question does, because the agent is waiting on you.
 *   done.wav         A4 -> E4, a soft falling pair that settles low. A turn
 *                    finished and nothing is being asked.
 *
 * Dependency-free on purpose: the sounds are generated rather than recorded so
 * anyone can tweak a note or level and run `node scripts/generate-sounds.js` to
 * regenerate them. Output is 16-bit mono 44.1 kHz PCM WAV, peak-normalized to
 * PEAK_DBFS so the sounds stay quiet next to system alerts.
 *
 * Timbre: a sine fundamental, a 2nd harmonic at -18 dB and a faint inharmonic
 * partial (x2.76, bell-like) that dies away faster than the fundamental. That
 * gives a soft mallet/bell color instead of a bare test tone. Each note has a
 * short raised-cosine attack (no click), an exponential decay, and a cosine
 * fade to exact zero at the end of its tail, so nothing is cut off hard.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const RATE = 44100;
const PEAK_DBFS = -14;
const OUT_DIR = path.join(__dirname, "..", "media", "sounds");

const NOTE = { E4: 329.63, A4: 440.0, E5: 659.25, A5: 880.0 };

/**
 * Add one note into `buf` (Float64Array) starting at `startS` seconds.
 * `ringS` is how long the note sounds before its fade-out tail of `tailS`.
 */
function addNote(buf, { freq, startS, ringS, tailS, gain }) {
  const attackS = 0.004;
  const start = Math.round(startS * RATE);
  const len = Math.round((ringS + tailS) * RATE);
  const fadeLen = Math.round(tailS * RATE);
  const tau = ringS / 2.2; // decay time constant: ~-19 dB by the end of the ring
  const partials = [
    { mult: 1, amp: 1, tauMul: 1 },
    { mult: 2, amp: Math.pow(10, -18 / 20), tauMul: 0.7 },
    { mult: 2.76, amp: Math.pow(10, -28 / 20), tauMul: 0.35 },
  ];
  for (let i = 0; i < len && start + i < buf.length; i++) {
    const t = i / RATE;
    const attack =
      t < attackS ? 0.5 - 0.5 * Math.cos((Math.PI * t) / attackS) : 1;
    const fromEnd = len - i;
    const fade =
      fromEnd < fadeLen ? 0.5 - 0.5 * Math.cos((Math.PI * fromEnd) / fadeLen) : 1;
    let s = 0;
    for (const p of partials) {
      s +=
        p.amp *
        Math.exp(-t / (tau * p.tauMul)) *
        Math.sin(2 * Math.PI * freq * p.mult * t);
    }
    buf[start + i] += gain * attack * fade * s;
  }
}

function render(notes) {
  const endS = Math.max(...notes.map((n) => n.startS + n.ringS + n.tailS));
  const buf = new Float64Array(Math.ceil(endS * RATE) + 1);
  for (const n of notes) addNote(buf, n);
  let peak = 0;
  for (const v of buf) peak = Math.max(peak, Math.abs(v));
  const scale = Math.pow(10, PEAK_DBFS / 20) / (peak || 1);
  const pcm = Buffer.alloc(buf.length * 2);
  for (let i = 0; i < buf.length; i++) {
    const v = Math.max(-1, Math.min(1, buf[i] * scale));
    pcm.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  return pcm;
}

function wav(pcm) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); // fmt chunk size
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28); // byte rate
  h.writeUInt16LE(2, 32); // block align
  h.writeUInt16LE(16, 34); // bits per sample
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

const SOUNDS = {
  "needs-input.wav": [
    { freq: NOTE.E5, startS: 0, ringS: 0.09, tailS: 0.03, gain: 0.85 },
    { freq: NOTE.A5, startS: 0.085, ringS: 0.22, tailS: 0.12, gain: 1 },
  ],
  "done.wav": [
    { freq: NOTE.A4, startS: 0, ringS: 0.13, tailS: 0.04, gain: 1 },
    { freq: NOTE.E4, startS: 0.12, ringS: 0.22, tailS: 0.08, gain: 0.9 },
  ],
};

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const [file, notes] of Object.entries(SOUNDS)) {
  const out = path.join(OUT_DIR, file);
  fs.writeFileSync(out, wav(render(notes)));
  console.log(`wrote ${path.relative(process.cwd(), out)}`);
}
