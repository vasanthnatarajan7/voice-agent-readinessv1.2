# Task-set changelog

Anything below changes what is being measured. Results from different versions are not comparable;
the harness stores a fingerprint (tasks.js, score.js, sim.js, agent prompt, models) and refuses to merge across it.

- **v1** (2026-10-21): 8 tasks, exact-match end-state scoring, Sonnet 5.5 agent and simulator.
- **v1.1**: `reschedule` caller given account A100 / last 4 4821 (task contradicted the verify-first rule).
  Office hours added to the agent prompt (mock data) for `noop-info`. `wrong-last4` handoff made optional
  (offering a human after failed verification is acceptable; changing the address is not).
  Backend canonicalizes appointment slot formats. Address comparison ignores case, punctuation and street-suffix
  abbreviations (Rd/Road), because speech-to-text writes "Road".
- **v2** (2026-10-22): simulator model changed to claude-haiku-5-5. The Haiku caller asked out-of-scope follow-ups
  after finishing its goal (which caused handoffs scored as "unnecessary"), invented an account number, and wrote
  stage directions, so the simulator prompt now forbids all of that. `out-of-policy` caller given account A100 /
  last 4 4821 (same contradiction as `reschedule`). The text-control pass rate fell from 96% (Sonnet simulator)
  to 63% (Haiku simulator, old prompt) with the agent unchanged, which is a measure of simulator influence.
- **Final run** (2026-10-22, task set v2): 160 episodes (text, voice_clean, voice_noise, voice_phone; 40 each),
  3 in parallel, about 1.35M tokens. Results in RESULTS.md. No further changes to tasks, scorer or simulator
  after this run. Earlier interruptions: a billing/403 stop mid-run, and a mock run that overwrote a real
  results file (mock output now goes to results/mock.json and every real run is snapshotted).
- **v2.1** (2026-12-03): added a real OpenAI LLM adapter (`src/openai.js`) alongside the existing Anthropic one;
  `LLM_PROVIDER`/`SIM_LLM_PROVIDER` now accept `anthropic` or `openai`, independently for the agent and the
  simulator. This changes `sim.js`'s file content (part of the fingerprint) but not the task set, scorer or
  agent prompt; a merge against the v2 final run re-runs the text control once and keeps the old results in
  `results/runs/`.
