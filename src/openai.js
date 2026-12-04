// Minimal OpenAI Chat Completions client (no SDK dependency). Same interface as anthropic.js:
//   messages({apiKey, model, system, messages, tools, maxTokens, temperature}) -> an Anthropic-shaped
//   response ({content: [...blocks], usage: {...}}), and textOf(resp) to read it back.
// The rest of the harness (adapters.js, sim.js) builds and reads Anthropic-shaped `content` blocks
// only; this module does the translation to and from OpenAI's own tool_calls/content shape, both
// ways, so no other file needs to know which provider is in use.
// Uses max_completion_tokens (max_tokens is deprecated by OpenAI and rejected by o-series models).
// Retries 429/5xx with backoff. Never logs keys.

export const usage = {};
const addUsage = (model, u) => {
  const m = (usage[model] ??= { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  m.calls++;
  m.input += u?.prompt_tokens ?? 0;
  m.output += u?.completion_tokens ?? 0;
  m.cacheRead += u?.prompt_tokens_details?.cached_tokens ?? 0;
  // OpenAI's prompt caching is automatic server-side; there is no separate "cache write" count to report.
};

/** Anthropic-shaped `messages` (content: string | tool_use/tool_result blocks) -> OpenAI chat messages. */
function toOpenAIMessages(system, msgs) {
  const out = [];
  if (system) out.push({ role: "system", content: system });
  for (const m of msgs) {
    if (typeof m.content === "string") {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    if (!Array.isArray(m.content)) continue;
    if (m.role === "user") {
      // A user turn here is either plain text or a batch of tool_result blocks, never both.
      const toolResults = m.content.filter((b) => b.type === "tool_result");
      if (toolResults.length) {
        for (const b of toolResults) {
          out.push({ role: "tool", tool_call_id: b.tool_use_id, content: typeof b.content === "string" ? b.content : JSON.stringify(b.content) });
        }
      } else {
        out.push({ role: "user", content: m.content.filter((b) => b.type === "text").map((b) => b.text).join("") });
      }
      continue;
    }
    // assistant turn: Anthropic content blocks -> OpenAI content + tool_calls
    const text = m.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    const toolUses = m.content.filter((b) => b.type === "tool_use");
    const assistantMsg = { role: "assistant", content: text || null };
    if (toolUses.length) {
      assistantMsg.tool_calls = toolUses.map((u) => ({ id: u.id, type: "function", function: { name: u.name, arguments: JSON.stringify(u.input ?? {}) } }));
    }
    out.push(assistantMsg);
  }
  return out;
}

/** Anthropic tool schema ({name, description, input_schema}) -> OpenAI function-tool schema. */
const toOpenAITools = (tools) => tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } }));

export async function messages({ apiKey, model, system, messages, tools, maxTokens = 600, temperature }, { retries = 4 } = {}) {
  const body = { model, messages: toOpenAIMessages(system, messages), max_completion_tokens: maxTokens };
  // Some models reject `temperature`; only send it if a caller explicitly asks (matches anthropic.js).
  if (temperature !== undefined) body.temperature = temperature;
  if (tools?.length) {
    body.tools = toOpenAITools(tools);
    body.tool_choice = "auto";
  }
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(90_000),
      });
    } catch (e) {
      // network drop / socket closed / timeout: retry like a 5xx
      if (attempt >= retries) throw new Error(`OpenAI request failed after ${attempt + 1} tries (${model}): ${e.cause?.code || e.message}`);
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    if (res.ok) {
      const json = await res.json();
      addUsage(model, json.usage);
      const choice = json.choices?.[0]?.message ?? {};
      const content = [];
      if (choice.content) content.push({ type: "text", text: choice.content });
      for (const tc of choice.tool_calls ?? []) {
        let input;
        try {
          input = JSON.parse(tc.function.arguments || "{}");
        } catch {
          input = {}; // malformed tool-call arguments: fail soft rather than crash the episode
        }
        content.push({ type: "tool_use", id: tc.id, name: tc.function.name, input });
      }
      return {
        content,
        usage: {
          input_tokens: json.usage?.prompt_tokens ?? 0,
          output_tokens: json.usage?.completion_tokens ?? 0,
          cache_read_input_tokens: json.usage?.prompt_tokens_details?.cached_tokens ?? 0,
          cache_creation_input_tokens: 0,
        },
      };
    }
    const text = await res.text();
    // OpenAI uses 429 for both a transient rate limit (worth retrying) and an exhausted/blocked
    // billing quota (will NEVER succeed by retrying -- retrying just burns 4x exponential backoff
    // per call, for every remaining episode, before finally erroring out). Distinguish them by the
    // error body's `code`/`type` rather than treating every 429 as retryable.
    let errCode;
    try {
      const e = JSON.parse(text)?.error;
      errCode = e?.code || e?.type;
    } catch {
      errCode = undefined;
    }
    const quotaExhausted = res.status === 429 && (errCode === "insufficient_quota" || errCode === "billing_hard_limit_reached");
    const retryable = !quotaExhausted && (res.status === 429 || res.status >= 500);
    if (!retryable || attempt >= retries) {
      const err = new Error(`OpenAI API ${res.status} (${model}): ${text.slice(0, 300)}`);
      // auth / billing / permission / quota problems will not fix themselves mid-run: let the harness stop early
      err.fatal = quotaExhausted || [401, 402, 403].includes(res.status);
      throw err;
    }
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
}

export const textOf = (resp) => resp.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
