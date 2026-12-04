// Markdown tables from results/latest.json (paste into sources.md "claim vs measured").
import { readFileSync } from "node:fs";
import { pct, ms } from "./stats.js";

const d = JSON.parse(readFileSync(new URL(`../results/${process.argv[2] || "latest"}.json`, import.meta.url), "utf8"));
if (d.mock) console.log("> MOCK DATA: invented probabilities and latencies, NOT a measurement. Do not quote.\n");
if (d.cells.some((c) => c.reconstructed)) console.log("> NOTE: a cell marked reconstructed was rebuilt from console output after the original file was overwritten; per-episode data and transcripts are lost.\n");
console.log(`tasks=${d.tasks} langs=${d.langs.join(",")} seed=${d.seed} fingerprint=${d.fingerprint ?? "n/a"}\n`);
console.log("| Stack | Lang | Condition | pass@1 (95% CI) | retention vs text | handoff packet | TTFA p50 | TTFA p95 | endpoint | stt | llm 1st tok | tts 1st audio | stt batch | llm total | tts 1st byte |");
console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const c of d.cells) {
  if (c.skipped) {
    console.log(`| ${c.stack} | ${c.lang} | ${c.condition} | skipped | | | | | | | | | | | |`);
    continue;
  }
  const L = c.latency;
  const st = (k) => (L.stages[k] ? ms(L.stages[k].p50) : "-");
  console.log(
    `| ${c.stack} | ${c.lang} | ${c.condition} | ${pct(c.pass.rate)} ${c.pass.k}/${c.n} (${pct(c.pass.ci95[0], 0)}-${pct(c.pass.ci95[1], 0)}) | ` +
      `${c.retentionVsText == null ? "-" : pct(c.retentionVsText, 0)} | ${c.handoffPacketCompleteness == null ? "-" : pct(c.handoffPacketCompleteness, 0)} | ` +
      `${L.ttfa ? ms(L.ttfa.p50) : "-"} | ${L.ttfa ? ms(L.ttfa.p95) : "-"} | ${st("endpointing")} | ${st("stt_final")} | ${st("llm_first_token")} | ${st("tts_first_audio")} | ${st("stt_batch")} | ${st("llm_total")} | ${st("tts_first_byte")} |`
  );
}
