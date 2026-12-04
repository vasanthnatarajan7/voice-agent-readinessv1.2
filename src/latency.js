// Per-turn stage decomposition. Treats latency as an observable pipeline rather than one
// number. Real, not a stub; the adapters must emit the timestamped events it consumes.
//
// Vasan -- Event types, in the order they should occur within one agent turn (all in ms, same clock):
//   user_speech_end   : the CALLER stopped speaking (ground truth from the simulator's audio)
//   endpoint_decision : the system decided the turn is over  (end-of-turn detection)
//   stt_final         : final transcript available           (cascaded stacks only)
//   llm_first_token   : first reasoning/response token       (cascaded; S2S may omit)
//   tts_first_audio   : first audio byte of the reply leaves the system
//
// TTFA = tts_first_audio - user_speech_end  (the interval between the end of the customer's
// speech and the first relevant audio response). Stages the stack doesn't expose are null,
// never guessed.

import { median, percentile } from "./stats.js";

const STAGES = [
  ["endpointing", "user_speech_end", "endpoint_decision"],
  ["stt_final", "endpoint_decision", "stt_final"],
  ["llm_first_token", "stt_final", "llm_first_token"],
  ["tts_first_audio", "llm_first_token", "tts_first_audio"],
  // Batch (non-streaming) pipeline stages, used by the cascaded voice episode:
  ["stt_batch", "user_speech_end", "stt_final"],
  ["llm_total", "stt_final", "llm_done"],
  ["tts_first_byte", "llm_done", "tts_first_audio"],
];

/** @param events [{type, t}] for ONE turn */
export function decomposeTurn(events) {
  const at = {};
  for (const e of events) at[e.type] = e.t;
  const out = { ttfa: null };
  if (at.user_speech_end != null && at.tts_first_audio != null) out.ttfa = at.tts_first_audio - at.user_speech_end;
  for (const [name, from, to] of STAGES) {
    out[name] = at[from] != null && at[to] != null ? at[to] - at[from] : null;
  }
  return out;
}

export function summarizeTurns(turns) {
  const col = (k) => turns.map((t) => t[k]).filter((x) => x != null);
  const s = (xs) => (xs.length ? { n: xs.length, p50: median(xs), p95: percentile(xs, 95) } : null);
  return {
    ttfa: s(col("ttfa")),
    stages: Object.fromEntries(STAGES.map(([name]) => [name, s(col(name))])),
  };
}
