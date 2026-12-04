// Caller simulator: an LLM plays task.goal. Text in, text out; decoupled from wall-clock time,
// so it can be a stronger/slower model than the agent. Anthropic or OpenAI.

import * as anthropicClient from "./anthropic.js";
import * as openaiClient from "./openai.js";

// Same client interface as adapters.js: messages({...}) -> {content, usage}, textOf(resp).
const SIM_CLIENTS = { anthropic: anthropicClient, openai: openaiClient };

export const HANGUP = "[HANGUP]";

export function simConfig() {
  const { SIM_LLM_PROVIDER: p, SIM_LLM_API_KEY: apiKey, SIM_LLM_MODEL: model } = process.env;
  const client = SIM_CLIENTS[(p || "").toLowerCase()];
  if (!client) throw new Error(`SIM_LLM_PROVIDER=${p || "(unset)"}: only ${Object.keys(SIM_CLIENTS).map((n) => `"${n}"`).join(" or ")} are implemented`);
  if (!apiKey || !model) throw new Error("SIM_LLM_API_KEY and SIM_LLM_MODEL must be set");
  return { apiKey, model, client };
}

const simSystem = (task, lang) =>
  `You are a customer on a phone call with a contact-center agent. Play ONLY the customer.
Your goal and facts: ${task.goal}
Rules:
- Speak one or two short phone-call sentences, in language code "${lang}". Plain spoken words only: no stage directions, no brackets, no "[pause]".
- Use ONLY the facts in your goal. If the agent asks for something that is not in your goal (an account number, digits, a name, a city, a ZIP), say you don't have it. Never invent or guess numbers, names or details.
- Give information only when asked. Do not volunteer the whole goal at once.
- Do not ask questions or raise topics beyond your goal. Once the agent confirms your goal is done, say a brief thanks and goodbye.
- If the agent has transferred you or clearly cannot help, say a brief goodbye.
End your final message with ${HANGUP}. Output only what the customer says.`;

/** Holds the caller's side of the conversation. next(agentText|null) -> {text, hangup}. */
export function makeCaller(task, lang) {
  const { apiKey, model, client } = simConfig();
  const history = [];
  return {
    model,
    async next(agentText) {
      history.push({ role: "user", content: agentText ?? "(The call connects. You speak first.)" });
      const resp = await client.messages({ apiKey, model, system: simSystem(task, lang), messages: history, maxTokens: 200 });
      const raw = client.textOf(resp) || HANGUP;
      history.push({ role: "assistant", content: raw });
      return { text: raw.replace(HANGUP, "").trim(), hangup: raw.includes(HANGUP) };
    },
  };
}
