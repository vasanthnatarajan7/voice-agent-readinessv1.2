// The condition matrix. `text` is the control: the SAME tasks and the SAME agent logic with
// no audio in the loop. Everything else adds one thing real phone traffic does to an agent.
// Retention = voice pass rate / text pass rate (per stack, per language).
//
// Vasan -- Descriptors only. voice_noise and voice_phone are implemented in src/degrade.js; voice_interrupt
// (barge-in) and voice_accent are not implemented yet and are skipped, not scored.

export const CONDITIONS = [
  { id: "text", audio: false, note: "control: no audio" },
  { id: "voice_clean", audio: true, note: "studio-clean synthetic caller" },
  { id: "voice_noise", audio: true, snrDb: 10, note: "synthetic pink noise mixed at 10 dB SNR (not recorded real-world noise)" },
  { id: "voice_phone", audio: true, codec: "g711-ulaw-8khz", note: "300-3400 Hz band, 8 kHz, G.711 mu-law round trip (pure JS)" },
  { id: "voice_interrupt", audio: true, bargeInRate: 0.3, note: "caller barges in on ~30% of agent turns (TODO)" },
  { id: "voice_accent", audio: true, accent: "non-native", note: "accented synthetic caller (TODO: voice pack)" },
];

export const STACKS = [
  { id: "cascaded", note: "STT -> LLM -> TTS; every stage observable" },
  { id: "realtime_s2s", note: "speech-to-speech; fewer observable stages" },
];

/** Languages for the per-language gap view (extend with your own call mix). */
export const LANG_PACKS = ["en", "es", "pt-BR", "hi", "ko", "zh"];
