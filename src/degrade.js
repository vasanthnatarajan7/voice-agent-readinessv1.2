// Audio degradation for the caller's speech, pure JS (no ffmpeg). Operates on 16-bit mono PCM WAV.
//   noise : adds SYNTHETIC pink noise at a target SNR (relative to the clip's RMS). This is broadband
//           noise, NOT recorded babble/street/cafe sound, so treat it as a stress condition, not a
//           model of any specific environment.
//   phone : telephony round trip: 300-3400 Hz bandpass, 8 kHz resample, G.711 mu-law companding,
//           resample back to the original rate (so the STT sees what a narrowband phone leg delivers).
// Vasan -- Deterministic given a seed. Tested in test/degrade.test.mjs.

import { rng } from "./stats-rng.js";

export function parseWav(buf) {
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE")
    throw new Error("not a RIFF/WAVE buffer");
  let pos = 12;
  let fmt = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString("ascii", pos, pos + 4);
    let size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === "fmt ") {
      fmt = { format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), sampleRate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    } else if (id === "data") {
      // streamed WAVs may carry 0 or 0xFFFFFFFF as the size: take the rest of the buffer
      if (size === 0 || size === 0xffffffff || body + size > buf.length) size = buf.length - body;
      if (!fmt) throw new Error("data chunk before fmt chunk");
      if (fmt.format !== 1 || fmt.bits !== 16 || fmt.channels !== 1)
        throw new Error(`need 16-bit mono PCM WAV, got format=${fmt.format} bits=${fmt.bits} channels=${fmt.channels}`);
      const n = Math.floor(size / 2);
      const samples = new Float32Array(n);
      for (let i = 0; i < n; i++) samples[i] = buf.readInt16LE(body + i * 2) / 32768;
      return { sampleRate: fmt.sampleRate, samples };
    }
    pos = body + size + (size % 2);
  }
  throw new Error("no data chunk");
}

export function writeWav(samples, sampleRate) {
  const out = Buffer.alloc(44 + samples.length * 2);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(36 + samples.length * 2, 4);
  out.write("WAVE", 8, "ascii");
  out.write("fmt ", 12, "ascii");
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36, "ascii");
  out.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    out.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return out;
}

export const rms = (x) => {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length));
};

/** Pink-ish noise (Paul Kellet filter on seeded white noise), unit-scaled later by the caller. */
function pinkNoise(n, rand) {
  const out = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < n; i++) {
    const w = rand() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.016898;
    out[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
    b6 = w * 0.115926;
  }
  return out;
}

/** Add noise at `snrDb` relative to the clip's RMS. Returns Float32Array. */
export function addNoise(samples, snrDb, seed) {
  const noise = pinkNoise(samples.length, rng(seed));
  const target = rms(samples) / 10 ** (snrDb / 20);
  const scale = rms(noise) > 0 ? target / rms(noise) : 0;
  const out = new Float32Array(samples.length);
  for (let i = 0; i < out.length; i++) out[i] = samples[i] + noise[i] * scale;
  return out;
}

// --- FIR bandpass (windowed sinc) ---
function lowpassKernel(fc, sr, taps = 101) {
  const k = new Float32Array(taps);
  const m = (taps - 1) / 2;
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const x = i - m;
    const sinc = x === 0 ? 2 * fc / sr : Math.sin((2 * Math.PI * fc * x) / sr) / (Math.PI * x);
    const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (taps - 1));
    k[i] = sinc * hann;
    sum += k[i];
  }
  for (let i = 0; i < taps; i++) k[i] /= sum; // unity DC gain
  return k;
}

function convolve(x, k) {
  const out = new Float32Array(x.length);
  const m = (k.length - 1) / 2;
  for (let i = 0; i < x.length; i++) {
    let acc = 0;
    for (let j = 0; j < k.length; j++) {
      const idx = i + j - m;
      if (idx >= 0 && idx < x.length) acc += x[idx] * k[j];
    }
    out[i] = acc;
  }
  return out;
}

export function bandpass(samples, sr, lo = 300, hi = 3400) {
  const hiLp = convolve(samples, lowpassKernel(hi, sr));
  const loLp = convolve(samples, lowpassKernel(lo, sr));
  const out = new Float32Array(samples.length);
  for (let i = 0; i < out.length; i++) out[i] = hiLp[i] - loLp[i];
  return out;
}

export function resample(x, fromSr, toSr) {
  if (fromSr === toSr) return x;
  const n = Math.max(1, Math.round((x.length * toSr) / fromSr));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const pos = (i * fromSr) / toSr;
    const i0 = Math.floor(pos);
    const f = pos - i0;
    out[i] = x[Math.min(i0, x.length - 1)] * (1 - f) + x[Math.min(i0 + 1, x.length - 1)] * f;
  }
  return out;
}

// --- G.711 mu-law (ITU-T), 16-bit linear <-> 8-bit ---
const BIAS = 0x84;
const CLIP = 32635;
export function mulawEncode(sample16) {
  let s = sample16;
  const sign = s < 0 ? 0x80 : 0;
  if (s < 0) s = -s;
  if (s > CLIP) s = CLIP;
  s += BIAS;
  let exp = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exp > 0; exp--, mask >>= 1);
  const mant = (s >> (exp + 3)) & 0x0f;
  return ~(sign | (exp << 4) | mant) & 0xff;
}
export function mulawDecode(b) {
  b = ~b & 0xff;
  const sign = b & 0x80;
  const exp = (b >> 4) & 0x07;
  const mant = b & 0x0f;
  let s = ((mant << 3) + BIAS) << exp;
  s -= BIAS;
  return sign ? -s : s;
}

/** Telephony leg: bandpass -> 8 kHz -> mu-law -> back to the original rate. Returns Float32Array. */
export function phoneRoundTrip(samples, sr) {
  const band = bandpass(samples, sr);
  const narrow = resample(band, sr, 8000);
  const coded = new Float32Array(narrow.length);
  for (let i = 0; i < narrow.length; i++) {
    const s16 = Math.max(-32768, Math.min(32767, Math.round(narrow[i] * 32768)));
    coded[i] = mulawDecode(mulawEncode(s16)) / 32768;
  }
  return resample(coded, 8000, sr);
}

// WAV-in / WAV-out wrappers used by the adapter.
export function degradeNoiseWav(wav, snrDb, seed) {
  const { sampleRate, samples } = parseWav(wav);
  return writeWav(addNoise(samples, snrDb, seed), sampleRate);
}
export function degradePhoneWav(wav) {
  const { sampleRate, samples } = parseWav(wav);
  return writeWav(phoneRoundTrip(samples, sampleRate), sampleRate);
}
