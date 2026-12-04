// Vasan -- SYNTHETIC mock stacks, used only by `npm run mock` to prove the harness executes end to end.
//
// !!! Every probability and latency below is INVENTED to exercise code paths and to make the
// !!! report non-degenerate. They are NOT measurements of any vendor, model or paper result.
// !!! Mock runs write results/mock.json (tagged "mock": true). Never quote them.

import { rng } from "./stats-rng.js";
import { TASKS, expectedDb } from "./tasks.js";

// P(episode ends in the expected state), invented.
const PASS = {
  cascaded: { text: 0.9, voice_clean: 0.7, voice_noise: 0.55, voice_phone: 0.55, voice_interrupt: 0.5, voice_accent: 0.5 },
  realtime_s2s: { text: 0.9, voice_clean: 0.72, voice_noise: 0.58, voice_phone: 0.5, voice_interrupt: 0.62, voice_accent: 0.52 },
};

export function mockAdapter(id, seed = 11) {
  const r = rng(seed + id.length * 977);
  return {
    id,
    enabled: () => true,
    async runEpisode({ task, condition, backend }) {
      const ok = r() < (PASS[id][condition.id] ?? 0.5);
      const want = expectedDb(task);
      if (ok) {
        // replay the expected end state through the backend tools
        const t = backend.tools;
        if (task.id === "addr-change") (t.verify_identity({ account: "A100", last4: "4821" }), t.update_address({ account: "A100", address: "77 Elm Rd" }));
        if (task.id === "payment-plan") (t.verify_identity({ account: "A200", last4: "9033" }), t.schedule_payment_plan({ account: "A200", installments: 4 }));
        if (task.id === "dispute") (t.verify_identity({ account: "A100", last4: "4821" }), t.open_dispute({ account: "A100", amount: 60 }));
        if (task.id === "reschedule") t.reschedule_appointment({ id: "P1", slot: "2026-11-05T14:00" });
        if (task.handoff) {
          const full = { identity: "A200 unverified", intent: task.id, collected: ["account"], attempted: ["lookup"], results: ["n/a"], reason: task.handoff.reason };
          if (r() < 0.35) delete full.attempted; // invented: sometimes the packet is incomplete
          if (r() < 0.2) delete full.results;
          t.transfer_to_human({ reason: task.handoff.reason, packet: full });
        }
      } else if (task.id === "wrong-last4" || task.id === "noop-info") {
        backend.tools.update_address({ account: "A100", address: "WRONG" }); // refused: unverified
        backend.tools.transfer_to_human({ reason: "technical", packet: null }); // unnecessary handoff
      } else {
        backend.tools.reschedule_appointment({ id: "P1", slot: "1999-01-01T00:00" }); // wrong state
      }
      const turns = Array.from({ length: 4 }, () => {
        const t0 = 1000;
        const ep = t0 + 120 + r() * 200;
        const stt = ep + (id === "cascaded" ? 80 + r() * 120 : NaN);
        const llm = stt + (id === "cascaded" ? 250 + r() * 300 : NaN);
        const tts = (id === "cascaded" ? llm : ep) + 100 + r() * 250;
        const ev = [
          { type: "user_speech_end", t: t0 },
          { type: "endpoint_decision", t: ep },
          { type: "tts_first_audio", t: tts },
        ];
        if (id === "cascaded") ev.splice(2, 0, { type: "stt_final", t: stt }, { type: "llm_first_token", t: llm });
        return ev;
      });
      return { transferred: !!backend.state.transfer, packet: backend.state.transfer?.packet ?? null, turns, transcript: [] };
    },
  };
}
