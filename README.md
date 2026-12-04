# voice-agent-readiness

A harness that plays the same tasks through a **text control** and **voice conditions**, scores them by
the **end state of a mock backend**, and reports pass@1 with Wilson intervals, the voice-minus-text
difference with an interval, and handoff-packet completeness. It is a method and a smoke-test pack, not
a benchmark: it does not rank vendors or models.

Results page: see `index.html` (GitHub Pages) for the published run, the honest limits, and what changed.

## What was measured (one run, 2026-10-22)

Claude Sonnet 5.5 agent, Claude Haiku 5.5 simulated caller, Deepgram TTS, ElevenLabs STT, English, 8 tasks,
40 episodes per condition. Full table with intervals in [`RESULTS.md`](RESULTS.md).

| Condition | Pass rate (95% CI) |
|---|---|
| text | 88% (74-95) |
| voice, clean | 85% (71-93) |
| voice, synthetic noise 10 dB SNR | 98% (87-100) |
| voice, 300-3400 Hz + G.711 mu-law | 83% (68-91) |

Every voice-minus-text interval includes zero: this run did not detect a loss. That is **not** evidence that
voice is free (see Limits). The simulated caller moved the text baseline (96% -> 63% -> 88%) more than the audio did.
Task, scorer and simulator changes are in [`CHANGELOG.md`](CHANGELOG.md); results from different versions are not comparable.

## What is real and what is not

| Part | State |
|---|---|
| Task pack + mock backend (`tasks.js`), end-state scorer, handoff-packet scorer (`score.js`) | Real |
| Cascaded stack, text + `voice_clean` + `voice_noise` + `voice_phone` (`adapters.js`, `audio.js`, `degrade.js`, `sim.js`, `anthropic.js`, `openai.js`) | Real; Anthropic or OpenAI LLM (agent and simulator can be set independently via `LLM_PROVIDER`/`SIM_LLM_PROVIDER`), Deepgram TTS, ElevenLabs STT only |
| `degrade.js`: pink noise at a target SNR; 300-3400 Hz band, 8 kHz, G.711 mu-law | Real, pure JS, unit-tested (`npm run test:degrade`) |
| Stats, run loop, `--merge`, fingerprint check, token accounting, `analyze.js`, `report.js` | Real |
| Latency events (`latency.js`) | Real but only for a **batch, non-streaming** pipeline; not published |
| `voice_interrupt` (barge-in), `voice_accent`, non-English voices, realtime speech-to-speech stack | **Not implemented**; skipped, never scored |
| `--mock` (`mock.js`) | Synthetic, invented numbers; writes `results/mock.json`; never quote |

## Limits

- **Batch pipeline.** The caller's whole utterance is synthesized, transcribed, answered, then spoken. No turn-taking, barge-in or endpointing, which is where full-duplex failures (e.g. τ-Voice, arXiv 2603.13686) likely come from. This harness tests whether transcription breaks the task.
- **LLM simulator.** The caller model and its prompt can move the baseline by more than the audio. Report it with any number.
- **Synthetic noise**, not recorded environments. Eight generic tasks, English, one run. With 40 episodes per cell the intervals are about +/-14 points.
- Scoring rules (extra caller questions, offered handoffs, address formatting) are decisions; they are in `score.js`, `tasks.js` and `CHANGELOG.md`.

## Run

```bash
npm install
npm run check                     # node --check every file
npm run test:degrade              # audio degradation unit tests
npm run mock                      # smoke test, SYNTHETIC numbers, no keys, writes results/mock.json
cp .env.example .env              # fill in keys and models (Anthropic and/or OpenAI, Deepgram, ElevenLabs)
npm run bench:voice               # text + 3 voice conditions, 5 reps, 3 in parallel (~160 episodes, ~1.4M tokens, ~30 min)
npm run analyze                   # markdown tables with intervals, failures by task, token usage, caveats
```

Cost controls: `--merge` adds/replaces only the cells you run and reuses a finished text control (it refuses to
merge across a changed task set, scorer, simulator prompt or model); results are written after every cell and
snapshotted to `results/runs/`; the run stops after 3 consecutive 401/402/403 errors (and OpenAI's quota-exhausted
429s are treated the same way); `--budget-tokens N` caps usage. Token usage is printed and stored; multiply by
the vendor's current prices. Latency is only meaningful with `--concurrency 1`, and even then it describes the
batch pipeline.

## What counts as a pass

The backend ends in the **expected state** (right fields changed, nothing else touched, human transfer only
where required, with the right reason). Wording of the transcript is not scored. Addresses are compared by
meaning (case, punctuation, street-suffix abbreviations). Handoff-packet quality is scored separately on six
fields: identity, intent, collected, attempted, results, reason.

## Honesty rules

- Same agent prompt, tools and policy in the control and every voice condition; only the audio path changes.
- Emit only latency events the stack really exposes; missing stages print `-`.
- Never write to `backend.state` from an adapter; only the agent's tool calls change it.
- `--mock` output is never a measurement.

## License

MIT. Built independently, on my own time and budget; not affiliated with or sponsored by any vendor mentioned here.
