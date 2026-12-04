import assert from "node:assert/strict";
import { parseWav, writeWav, rms, addNoise, bandpass, phoneRoundTrip, mulawEncode, mulawDecode, degradeNoiseWav, degradePhoneWav } from "../src/degrade.js";

const SR = 16000;
const tone = (hz, secs = 1, amp = 0.5) => Float32Array.from({ length: SR * secs }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / SR));
const db = (a, b) => 20 * Math.log10(a / b);
const mid = (x) => x.subarray(Math.floor(x.length * 0.2), Math.floor(x.length * 0.8)); // skip filter edges

// WAV round trip (+ streamed-size header)
const w = writeWav(tone(440, 0.2), SR);
assert.equal(parseWav(w).sampleRate, SR);
assert.equal(parseWav(w).samples.length, SR * 0.2);
const streamed = Buffer.from(w);
streamed.writeUInt32LE(0xffffffff, 40);
assert.equal(parseWav(streamed).samples.length, SR * 0.2);

// noise hits the requested SNR (within 0.3 dB) and is deterministic per seed
const clean = tone(500, 2);
for (const snr of [10, 20]) {
  const noisy = addNoise(clean, snr, 7);
  const diff = noisy.map((v, i) => v - clean[i]);
  assert.ok(Math.abs(db(rms(clean), rms(diff)) - snr) < 0.3, `snr ${snr}`);
}
assert.deepEqual(addNoise(clean, 10, 7), addNoise(clean, 10, 7));
assert.notDeepEqual(addNoise(clean, 10, 7), addNoise(clean, 10, 8));

// bandpass: passes 1 kHz, kills 100 Hz and 6 kHz
const gain = (hz) => db(rms(mid(bandpass(tone(hz), SR))), rms(mid(tone(hz))));
assert.ok(Math.abs(gain(1000)) < 1.5, `1k gain ${gain(1000)}`);
assert.ok(gain(100) < -15, `100 Hz ${gain(100)}`);
assert.ok(gain(6000) < -25, `6 kHz ${gain(6000)}`);

// mu-law: monotone-ish, bounded error, sign preserved
let worst = 0;
for (let s = -32000; s <= 32000; s += 37) {
  const r = mulawDecode(mulawEncode(s));
  assert.ok(Math.sign(r) === Math.sign(s) || Math.abs(s) < 64);
  worst = Math.max(worst, Math.abs(r - s) / Math.max(256, Math.abs(s)));
}
assert.ok(worst < 0.07, `mulaw rel error ${worst}`);

// full phone leg keeps a 1 kHz tone, removes 6 kHz, keeps length
const p1 = phoneRoundTrip(tone(1000), SR);
assert.equal(p1.length, SR);
assert.ok(Math.abs(db(rms(mid(p1)), rms(mid(tone(1000))))) < 2);
assert.ok(db(rms(mid(phoneRoundTrip(tone(6000), SR))), rms(mid(tone(6000)))) < -25);

// wav wrappers
assert.equal(parseWav(degradeNoiseWav(w, 10, 1)).samples.length, SR * 0.2);
assert.equal(parseWav(degradePhoneWav(w)).sampleRate, SR);
console.log("degrade tests: all passed");
