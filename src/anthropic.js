// Minimal Anthropic Messages API client (no SDK dependency). Real, used by the agent LLM and
// the caller simulator. Retries 429/5xx/529 with backoff. Never logs keys.

// Vasan --  Token usage per model for the current process (printed and stored in results). No prices here on
// purpose: multiply by the rates on the vendor's pricing page.
export const usage = {};
const addUsage = (model, u) => {
  const m = (usage[model] ??= { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  m.calls++;
  m.input += u?.input_tokens ?? 0;
  m.output += u?.output_tokens ?? 0;
  m.cacheRead += u?.cache_read_input_tokens ?? 0;
  m.cacheWrite += u?.cache_creation_input_tokens ?? 0;
};

export async function messages({ apiKey, model, system, messages, tools, maxTokens = 600, temperature }, { retries = 4 } = {}) {
  const body = { model, max_tokens: maxTokens, system, messages };
  // Newer models reject `temperature`; only send it if a caller explicitly asks.
  if (temperature !== undefined) body.temperature = temperature;
  if (tools?.length) body.tools = tools;
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(90_000),
      });
    } catch (e) {
      // network drop / socket closed / timeout: retry like a 5xx
      if (attempt >= retries) throw new Error(`Anthropic request failed after ${attempt + 1} tries (${model}): ${e.cause?.code || e.message}`);
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    if (res.ok) {
      const json = await res.json();
      addUsage(model, json.usage);
      return json;
    }
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= retries) {
      const text = await res.text();
      const err = new Error(`Anthropic API ${res.status} (${model}): ${text.slice(0, 300)}`);
      // auth / billing / permission problems will not fix themselves mid-run: let the harness stop early
      err.fatal = [401, 402, 403].includes(res.status);
      throw err;
    }
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
}

export const textOf = (resp) => resp.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
