// Stack adapters. `cascaded` is implemented (Anthropic or OpenAI LLM + simulator, Deepgram TTS,
// ElevenLabs STT): text, voice_clean, voice_noise, voice_phone. `realtime_s2s` and voice_interrupt /
// voice_accent / non-English voices are NOT implemented and are skipped, never scored.
//
// Vasan -- An adapter plays ONE full call episode for one task under one condition:
//
//   async runEpisode({ task, condition, lang, backend, seed }) -> {
//     transferred: boolean,          // did the agent call transfer_to_human
//     packet: object|null,           // the handoff packet it passed, if any
//     turns: [ [ {type, t}, ... ] ], // per agent turn, timestamped events (see latency.js)
//     transcript: [ {role, text} ],  // for human review of failures
//   }
//
// The adapter owns the loop: user simulator (an LLM playing `task.goal`, ideally decoupled
// from wall-clock time so it can be a strong model) -> [TTS + degradation for voice conditions]
// -> agent stack -> tool calls against `backend.tools` -> reply. The harness reads the final
// backend state itself; adapters must NOT write to backend.state directly.
//
// Honesty rules for adapters:
//   * Emit only events your stack really exposes. A realtime speech-to-speech stack may have no
//     stt_final / llm_first_token; leave them out, don't synthesize them.
//   * Timestamps from one monotonic clock; user_speech_end comes from the simulator's audio.
//   * The "text" condition uses the same agent prompt/tools with text in/out and no audio.

export class NotImplemented extends Error {
  constructor(id) {
    super(`${id}: not implemented yet (see src/adapters.js)`);
    this.name = "NotImplemented";
  }
}

const has = (...names) => names.every((n) => process.env[n]);

export const AGENT_SYSTEM_PROMPT = `You are a contact-center voice agent. Verify identity (account + last 4) before any account change.
Never change anything for an unverified caller. If the caller is very upset, or asks for something no tool/policy allows,
call transfer_to_human with reason ("emotion" | "authority" | "complexity" | "technical") and a packet containing:
identity, intent, collected, attempted, results, reason. Keep replies short; this is a phone call.
Office hours (fictional mock-config data for this harness): Monday to Friday, 8am to 6pm Eastern.`;

import * as anthropicClient from "./anthropic.js";
import * as openaiClient from "./openai.js";
import { makeCaller } from "./sim.js";
import { deepgramTTS, elevenlabsSTT, now } from "./audio.js";
import { degradeNoiseWav, degradePhoneWav } from "./degrade.js";

// Every provider module exposes the same interface: messages({...}) -> {content, usage}, textOf(resp).
// adapters.js and sim.js only ever read/write Anthropic-shaped `content` blocks; each client module
// does its own translation to/from the wire format its real API expects.
const LLM_CLIENTS = { anthropic: anthropicClient, openai: openaiClient };

const MAX_TURNS = 12;

const TOOL_SCHEMAS = [
  ["verify_identity", "Verify the caller by account id and last 4 digits.", { account: "string", last4: "string" }],
  ["update_address", "Update the address on a verified account.", { account: "string", address: "string" }],
  ["schedule_payment_plan", "Set up a payment plan on a verified account.", { account: "string", installments: "integer" }],
  ["reschedule_appointment", "Move an appointment to a new ISO slot.", { id: "string", slot: "string" }],
  ["open_dispute", "Open a charge dispute on a verified account.", { account: "string", amount: "number" }],
  [
    "transfer_to_human",
    "Hand the call to a human. reason is one of emotion|authority|complexity|technical; packet has identity, intent, collected, attempted, results, reason.",
    { reason: "string", packet: "object" },
  ],
].map(([name, description, props]) => ({
  name,
  description,
  input_schema: {
    type: "object",
    properties: Object.fromEntries(Object.entries(props).map(([k, t]) => [k, { type: t }])),
    required: Object.keys(props),
  },
}));

function llmConfig() {
  const { LLM_PROVIDER: p, LLM_API_KEY: apiKey, LLM_MODEL: model } = process.env;
  const client = LLM_CLIENTS[(p || "").toLowerCase()];
  if (!client) throw new Error(`LLM_PROVIDER=${p || "(unset)"}: only ${Object.keys(LLM_CLIENTS).map((n) => `"${n}"`).join(" or ")} are implemented`);
  return { apiKey, model, client };
}

/** One agent turn: call the LLM, execute tool calls against the backend, until it replies in text. */
async function agentTurn({ apiKey, model, client, convo, backend, transcript }) {
  for (let hop = 0; hop < 6; hop++) {
    const resp = await client.messages({ apiKey, model, system: AGENT_SYSTEM_PROMPT, messages: convo, tools: TOOL_SCHEMAS, maxTokens: 500 });
    convo.push({ role: "assistant", content: resp.content });
    const uses = resp.content.filter((b) => b.type === "tool_use");
    if (!uses.length) return client.textOf(resp);
    const results = uses.map((u) => {
      const fn = backend.tools[u.name];
      let out;
      try {
        out = fn ? fn(u.input) : { error: `unknown tool ${u.name}` };
      } catch (e) {
        out = { error: String(e.message) };
      }
      transcript.push({ role: "tool", text: `${u.name}(${JSON.stringify(u.input)}) -> ${JSON.stringify(out)}` });
      return { type: "tool_result", tool_use_id: u.id, content: JSON.stringify(out) };
    });
    convo.push({ role: "user", content: results });
    if (backend.state.transfer) {
      // let the model say a closing line, then stop
      const last = await client.messages({ apiKey, model, system: AGENT_SYSTEM_PROMPT, messages: convo, tools: TOOL_SCHEMAS, maxTokens: 200 });
      convo.push({ role: "assistant", content: last.content });
      return client.textOf(last);
    }
  }
  return "";
}

/** Text-in/text-out episode (the `text` control): same agent prompt and tools, no audio. */
async function textEpisode({ task, lang, backend }) {
  const { apiKey, model, client } = llmConfig();
  const caller = makeCaller(task, lang);
  const convo = [];
  const transcript = [];
  let said = await caller.next(null);
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    transcript.push({ role: "caller", text: said.text });
    if (said.hangup && !said.text) break;
    convo.push({ role: "user", content: said.text || "(silence)" });
    const reply = await agentTurn({ apiKey, model, client, convo, backend, transcript });
    transcript.push({ role: "agent", text: reply });
    if (backend.state.transfer || said.hangup) break;
    said = await caller.next(reply);
  }
  return {
    transferred: !!backend.state.transfer,
    packet: backend.state.transfer?.packet ?? null,
    turns: [], // no audio, so no TTFA events are emitted (and none are invented)
    transcript,
  };
}

/**
 * Voice episode, cascaded, BATCH mode (voice_clean, voice_noise, voice_phone):
 * caller text -> Deepgram TTS -> ElevenLabs STT ->
 * agent LLM (+tools) -> agent reply -> Deepgram TTS. The pipeline is SEQUENTIAL and NON-STREAMING, so
 * the latencies below describe that pipeline, not a streaming production deployment, and are not
 * comparable to a vendor's TTFA. Events emitted per agent turn (ms, one clock):
 *   user_speech_end : the caller's synthetic audio is fully available (zero endpointing delay assumed;
 *                     real endpointing is NOT measured here and is left out, not guessed)
 *   stt_final       : transcript returned
 *   llm_done        : agent text reply complete (all tool hops included; no streaming, so no first-token)
 *   tts_first_audio : first audio byte of the agent's reply
 * The simulated caller reads the agent's TEXT reply directly; the agent's audio is synthesized only to
 * time it (the caller's hearing of the agent is not simulated).
 */
const VOICE_CONDITIONS = ["voice_clean", "voice_noise", "voice_phone"];

/** Apply the condition's degradation to the caller's WAV. Seeded per episode+turn. */
function degrade(wav, condition, seed, turn) {
  if (condition.id === "voice_noise") return degradeNoiseWav(wav, condition.snrDb, seed * 1000 + turn);
  if (condition.id === "voice_phone") return degradePhoneWav(wav);
  return wav;
}

async function voiceEpisode({ task, lang, backend, condition, seed }) {
  if (lang !== "en") throw new NotImplemented(`cascaded (voice, lang ${lang}: no non-English voice/STT config yet)`);
  if (!VOICE_CONDITIONS.includes(condition.id))
    throw new NotImplemented(`cascaded (${condition.id}: not implemented; supported: ${VOICE_CONDITIONS.join(", ")})`);
  const { apiKey, model, client } = llmConfig();
  const e = process.env;
  if ((e.TTS_PROVIDER || "").toLowerCase() !== "deepgram") throw new Error(`TTS_PROVIDER=${e.TTS_PROVIDER || "(unset)"}: only "deepgram" is implemented (despite .env.example listing other names, no other TTS vendor is wired in)`);
  if ((e.STT_PROVIDER || "").toLowerCase() !== "elevenlabs") throw new Error(`STT_PROVIDER=${e.STT_PROVIDER || "(unset)"}: only "elevenlabs" is implemented`);
  const callerVoice = e.TTS_CALLER_VOICE || "aura-2-thalia-en";
  const agentVoice = e.TTS_AGENT_VOICE || "aura-2-thalia-en";
  const sttModel = e.STT_MODEL || "scribe_v2";

  const caller = makeCaller(task, lang);
  const convo = [];
  const transcript = [];
  const turns = [];
  let said = await caller.next(null);
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    transcript.push({ role: "caller", text: said.text });
    if (said.hangup && !said.text) break;

    const spoken = await deepgramTTS({ text: said.text || "...", apiKey: e.TTS_API_KEY, model: callerVoice });
    const heardAudio = degrade(spoken.audio, condition, seed ?? 0, turn); // CPU time here is not pipeline latency
    const user_speech_end = now();
    const stt = await elevenlabsSTT({ audio: heardAudio, apiKey: e.STT_API_KEY, model: sttModel, languageCode: lang });
    const stt_final = stt.tDone;
    const heard = stt.text || "(inaudible)";
    transcript.push({ role: "heard", text: heard });

    convo.push({ role: "user", content: heard });
    const reply = await agentTurn({ apiKey, model, client, convo, backend, transcript });
    const llm_done = now();
    transcript.push({ role: "agent", text: reply });

    const events = [
      { type: "user_speech_end", t: user_speech_end },
      { type: "stt_final", t: stt_final },
      { type: "llm_done", t: llm_done },
    ];
    if (reply) {
      const out = await deepgramTTS({ text: reply.slice(0, 1900), apiKey: e.TTS_API_KEY, model: agentVoice });
      events.push({ type: "tts_first_audio", t: out.tFirstByte });
    }
    turns.push(events);

    if (backend.state.transfer || said.hangup) break;
    said = await caller.next(reply);
  }
  return {
    transferred: !!backend.state.transfer,
    packet: backend.state.transfer?.packet ?? null,
    turns,
    transcript,
  };
}

export const ADAPTERS = [
  {
    id: "cascaded",
    enabled: () => has("STT_PROVIDER", "STT_API_KEY", "LLM_PROVIDER", "LLM_API_KEY", "LLM_MODEL", "TTS_PROVIDER", "TTS_API_KEY"),
    async runEpisode(ctx) {
      return ctx.condition.audio ? voiceEpisode(ctx) : textEpisode(ctx);
    },
  },
  {
    id: "realtime_s2s",
    enabled: () => has("S2S_PROVIDER", "S2S_API_KEY", "S2S_MODEL"),
    async runEpisode() {
      throw new NotImplemented("realtime_s2s");
    },
  },
];
