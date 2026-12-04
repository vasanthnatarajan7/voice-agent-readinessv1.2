// Measurement loop.
//
//   node src/run.js [--mock] [--reps 5] [--langs en,es] [--only cascaded] [--conditions text,voice_clean]
//                   [--concurrency 1] [--merge] [--force-merge] [--budget-tokens N]
//
// For each stack x language x condition x task x rep:
//   run one episode against a fresh mock backend -> score END STATE -> score handoff packet
//   -> decompose per-turn latency.
// Then per (stack, language, condition) cell: pass@1 with Wilson CI, handoff completeness,
// TTFA and per-stage latency, and retention vs the `text` cell of the same stack+language.
//
// Vasan -- Cost controls: --merge adds/replaces only the cells you run in the existing results file (so a
// finished text control is reused, not re-run); results are written after every cell; the run stops
// early after 3 consecutive auth/billing errors (401/402/403) or when --budget-tokens is exceeded;
// token usage is recorded (multiply by the vendor's current prices yourself).

import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { TASKS, makeBackend } from "./tasks.js";
import { scoreTask, scoreHandoffPacket } from "./score.js";
import { decomposeTurn, summarizeTurns } from "./latency.js";
import { CONDITIONS } from "./conditions.js";
import { wilson, mean } from "./stats.js";
import { ADAPTERS, NotImplemented, AGENT_SYSTEM_PROMPT } from "./adapters.js";
import { mockAdapter } from "./mock.js";
import { usage as anthropicUsage } from "./anthropic.js";
import { usage as openaiUsage } from "./openai.js";

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : d;
};

const MOCK = flag("mock");
const MERGE = flag("merge");
const REPS = Number(opt("reps", process.env.REPS ?? 5));
const SEED = Number(opt("seed", process.env.SEED ?? 42));
const LANGS = (opt("langs", process.env.LANGS ?? "en") || "en").split(",");
const CONC = Math.max(1, Number(opt("concurrency", 1)));
const BUDGET = Number(opt("budget-tokens", 0)) || 0;
const ONLY = (opt("only", "") || "").split(",").filter(Boolean);
const COND_IDS = (opt("conditions", "") || "").split(",").filter(Boolean);
let conditions = CONDITIONS.filter((c) => !COND_IDS.length || c.id === "text" || COND_IDS.includes(c.id));

// Mock output goes to its own file so it can never overwrite real measurements.
const OUT = new URL(MOCK ? "../results/mock.json" : "../results/latest.json", import.meta.url);
const read = (u) => readFileSync(u, "utf8");
const FINGERPRINT = createHash("sha256")
  .update(read(new URL("./tasks.js", import.meta.url)))
  .update(read(new URL("./score.js", import.meta.url)))
  .update(read(new URL("./sim.js", import.meta.url)))
  .update(AGENT_SYSTEM_PROMPT)
  .update(`${process.env.LLM_MODEL}|${process.env.SIM_LLM_MODEL}`)
  .digest("hex")
  .slice(0, 12);

let aborted = null;
let fatalStreak = 0;
// Anthropic and OpenAI usage are each keyed by model name, in their own module; model names don't
// collide across providers in practice, so a plain merge is enough for a combined total/report.
const combinedUsage = () => ({ ...anthropicUsage, ...openaiUsage });
const totalTokens = () => Object.values(combinedUsage()).reduce((a, m) => a + m.input + m.output, 0);

async function cell(adapter, lang, condition) {
  let passes = 0;
  let n = 0;
  const packets = [];
  const turns = [];
  const failures = [];
  const errors = [];
  const jobs = [];
  for (let rep = 0; rep < REPS; rep++) for (const task of TASKS) jobs.push({ rep, task });

  const runJob = async ({ rep, task }) => {
    const backend = makeBackend();
    let ep;
    try {
      ep = await adapter.runEpisode({ task, condition, lang, backend, seed: SEED + rep });
      fatalStreak = 0;
    } catch (e) {
      if (e instanceof NotImplemented) throw e;
      errors.push({ task: task.id, rep, error: String(e.message).slice(0, 200) }); // infra error: not scored as pass or fail
      console.log(`  episode error (${task.id} rep ${rep}): ${String(e.message).slice(0, 120)}`);
      if (e.fatal && ++fatalStreak >= 3) aborted = `3 consecutive auth/billing errors (${String(e.message).slice(0, 80)}). Check the API key, credits and spend limits.`;
      return;
    }
    const s = scoreTask(task, backend.state);
    n++;
    if (s.pass) passes++;
    else if (failures.length < 200) failures.push({ task: task.id, rep, reasons: s.reasons, transcript: failures.length < 12 ? ep.transcript : undefined });
    if (task.handoff) packets.push(scoreHandoffPacket(ep.packet).completeness);
    for (const t of ep.turns ?? []) turns.push(decomposeTurn(t));
    if (BUDGET && totalTokens() > BUDGET) aborted = `token budget ${BUDGET} exceeded (${totalTokens()} used)`;
  };

  let next = 0;
  let notImpl = null;
  const worker = async () => {
    while (next < jobs.length && !notImpl && !aborted) {
      const job = jobs[next++];
      try {
        await runJob(job);
      } catch (e) {
        if (e instanceof NotImplemented) notImpl = e;
        else throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: CONC }, worker));
  if (notImpl) throw notImpl;

  const [lo, hi] = n ? wilson(passes, n) : [null, null];
  return {
    reps: REPS,
    n,
    pass: { k: passes, rate: n ? passes / n : null, ci95: [lo, hi] },
    handoffPacketCompleteness: packets.length ? mean(packets) : null,
    latency: summarizeTurns(turns),
    failureSamples: failures,
    errors,
  };
}

function recomputeRetention(cells) {
  for (const c of cells) {
    if (c.skipped || !c.n) continue;
    const t = cells.find((x) => x.stack === c.stack && x.lang === c.lang && x.condition === "text" && x.n);
    c.retentionVsText = c.condition === "text" || !t || !t.pass.rate ? null : c.pass.rate / t.pass.rate;
  }
}

async function main() {
  const adapters = (MOCK ? ADAPTERS.map((a) => mockAdapter(a.id)) : ADAPTERS.filter((a) => a.enabled())).filter(
    (a) => !ONLY.length || ONLY.includes(a.id)
  );
  if (!adapters.length) {
    console.error("No stacks enabled. Fill in .env (see .env.example) or run with --mock.");
    process.exit(1);
  }
  const meta = MOCK ? null : { llm: process.env.LLM_MODEL, sim: process.env.SIM_LLM_MODEL, stt: process.env.STT_PROVIDER, tts: process.env.TTS_PROVIDER };
  let out = { mock: MOCK, models: meta, fingerprint: FINGERPRINT, tasks: TASKS.length, langs: LANGS, seed: SEED, runs: [], cells: [] };

  if (MERGE && existsSync(OUT)) {
    const prev = JSON.parse(read(OUT));
    if (!!prev.mock !== MOCK) {
      console.error("Refusing to merge mock and real results.");
      process.exit(1);
    }
    if (prev.fingerprint && prev.fingerprint !== FINGERPRINT && COND_IDS.includes("text")) {
      console.log("note: tasks/scorer/prompts/models changed and the text control is being re-run; discarding stored cells from the old setup (kept in results/runs/).");
      prev.cells = [];
    } else if (prev.fingerprint && prev.fingerprint !== FINGERPRINT && !flag("force-merge")) {
      console.error(
        `Refusing to merge: tasks/scorer/agent prompt/models changed since the stored results (fingerprint ${prev.fingerprint} vs ${FINGERPRINT}).\n` +
          "Retention across different setups is not comparable. Re-run the text control, or pass --force-merge if you know the change is irrelevant."
      );
      process.exit(1);
    }
    if (!prev.fingerprint) {
      // older/reconstructed files: fall back to comparing the recorded models
      const same = prev.models && meta && prev.models.llm === meta.llm && prev.models.sim === meta.sim;
      if (!same && COND_IDS.includes("text")) {
        // text control is being re-run with the new models: older cells are not comparable, drop them
        console.log("note: models changed and the text control is being re-run; discarding stored cells from the old setup.");
        prev.cells = [];
      } else if (!same && !flag("force-merge")) {
        console.error(
          `Refusing to merge: stored results used agent=${prev.models?.llm} sim=${prev.models?.sim}, this run uses agent=${meta?.llm} sim=${meta?.sim}.\n` +
            "Re-run the text control with the new models (name `text` in --conditions), or pass --force-merge."
        );
        process.exit(1);
      }
      console.log("note: stored results have no fingerprint; models match, but tasks/scorer changes are not checked.");
    }
    // --merge reuses a finished text control instead of re-running it (unless "text" is named explicitly)
    if (prev.cells?.some((c) => c.condition === "text" && c.n) && !COND_IDS.includes("text")) {
      conditions = conditions.filter((c) => c.id !== "text");
      console.log("note: reusing the stored text control (name it in --conditions to re-run it).");
    }
    delete prev.reconstructed; // stale file-level flags; cell-level `reconstructed` is what matters
    delete prev.note;
    out = { ...prev, mock: MOCK, models: meta ?? prev.models, fingerprint: FINGERPRINT, runs: prev.runs ?? [] };
  }

  const run = { startedAt: new Date().toISOString(), reps: REPS, concurrency: CONC, conditions: conditions.map((c) => c.id), fingerprint: FINGERPRINT };
  const save = () => {
    out.runs = [...out.runs.filter((r) => r.startedAt !== run.startedAt), { ...run, finishedAt: new Date().toISOString(), aborted, usage: structuredClone(combinedUsage()) }];
    out.reps = REPS;
    out.concurrency = CONC;
    recomputeRetention(out.cells);
    mkdirSync(new URL("../results/", import.meta.url), { recursive: true });
    writeFileSync(OUT, JSON.stringify(out, null, 2));
    if (!MOCK) {
      // immutable per-run snapshot, so a later run or merge can never destroy what this run measured
      mkdirSync(new URL("../results/runs/", import.meta.url), { recursive: true });
      writeFileSync(new URL(`../results/runs/${run.startedAt.replace(/[:.]/g, "-")}.json`, import.meta.url), JSON.stringify(out, null, 2));
    }
  };
  const upsert = (c) => {
    const i = out.cells.findIndex((x) => x.stack === c.stack && x.lang === c.lang && x.condition === c.condition);
    if (i >= 0) out.cells[i] = c;
    else out.cells.push(c);
  };

  outer: for (const a of adapters) {
    for (const lang of LANGS) {
      for (const c of conditions) {
        try {
          const r = await cell(a, lang, c);
          if (!r.n) {
            console.log(`${a.id} ${lang} ${c.id}: no completed episodes (${r.errors.length} errors); not recorded`);
          } else {
            upsert({ stack: a.id, lang, condition: c.id, ...r });
            console.log(`${a.id} ${lang} ${c.id}: pass ${(r.pass.rate * 100).toFixed(0)}% (${r.pass.k}/${r.n}${r.errors.length ? `, ${r.errors.length} errors` : ""})`);
          }
          save();
        } catch (e) {
          if (e instanceof NotImplemented) {
            console.log(`  skipped ${a.id} ${c.id}: ${e.message}`);
            upsert({ stack: a.id, lang, condition: c.id, skipped: e.message });
            save();
            continue; // later conditions may still be implemented
          }
          throw e;
        }
        if (aborted) break outer;
      }
    }
  }
  save();
  const u = Object.entries(combinedUsage()).map(([m, v]) => `${m}: ${v.calls} calls, ${v.input} in / ${v.output} out tokens`);
  if (u.length) console.log("\nLLM usage this run:\n  " + u.join("\n  "));
  console.log(MOCK ? "\nwrote results/mock.json  (MOCK DATA - not a measurement)" : "\nwrote results/latest.json (and a snapshot in results/runs/)");
  if (aborted) {
    console.log(`\nSTOPPED EARLY: ${aborted}\nCompleted cells were saved. Fix the cause, then re-run only the missing conditions with --merge.`);
    process.exitCode = 2;
  }
}

main();
