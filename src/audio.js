// Vasan -- Speech I/O for the cascaded stack: Deepgram Aura TTS (REST) and ElevenLabs Scribe STT (batch REST).
// Endpoints/params per vendor docs read 2026-10-21:
//   Deepgram  POST https://api.deepgram.com/v1/speak?model=...&encoding=linear16&container=wav&sample_rate=16000
//             header "Authorization: Token <key>", JSON body {"text": "..."}; response body is streamed audio.
//   ElevenLabs POST https://api.elevenlabs.io/v1/speech-to-text  (multipart: model_id, file, language_code)
//             header "xi-api-key"; JSON response has `text`.
// Timestamps use performance.now() (one monotonic clock, ms).

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

async function withRetry(label, fn, retries = 3) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!e.retryable || attempt >= retries) throw new Error(`${label}: ${e.message}`);
      await sleep(1000 * 2 ** attempt);
    }
  }
}

function httpError(prefix, res, body) {
  const e = new Error(`${prefix} ${res.status}: ${body.slice(0, 200)}`);
  e.retryable = res.status === 429 || res.status >= 500;
  return e;
}

function netError(e) {
  const err = new Error(`network: ${e.cause?.code || e.message}`);
  err.retryable = true;
  return err;
}

/** Synthesize `text`. Returns { audio: Buffer, tFirstByte, tDone } (ms, performance.now clock). */
export async function deepgramTTS({ text, apiKey, model = "aura-2-thalia-en", sampleRate = 16000 }) {
  const url = `https://api.deepgram.com/v1/speak?model=${encodeURIComponent(model)}&encoding=linear16&container=wav&sample_rate=${sampleRate}`;
  return withRetry("deepgram tts", async () => {
    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Token ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e) {
      throw netError(e);
    }
    if (!res.ok) throw httpError("deepgram", res, await res.text());
    const reader = res.body.getReader();
    const chunks = [];
    let tFirstByte = null;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (tFirstByte == null && value?.length) tFirstByte = now();
        chunks.push(value);
      }
    } catch (e) {
      throw netError(e);
    }
    const audio = Buffer.concat(chunks);
    if (!audio.length) throw new Error("deepgram returned empty audio");
    return { audio, tFirstByte, tDone: now() };
  });
}

/** Transcribe a WAV buffer. Returns { text, tDone }. */
export async function elevenlabsSTT({ audio, apiKey, model = "scribe_v2", languageCode }) {
  return withRetry("elevenlabs stt", async () => {
    const form = new FormData();
    form.append("model_id", model);
    if (languageCode) form.append("language_code", languageCode);
    form.append("file", new Blob([audio], { type: "audio/wav" }), "turn.wav");
    let res;
    try {
      res = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {
        method: "POST",
        headers: { "xi-api-key": apiKey },
        body: form,
        signal: AbortSignal.timeout(90_000),
      });
    } catch (e) {
      throw netError(e);
    }
    if (!res.ok) throw httpError("elevenlabs", res, await res.text());
    const json = await res.json();
    return { text: (json.text ?? "").trim(), tDone: now() };
  });
}

export { now };
