# Work plan / checklist

Live checklist of the opencode-auto-mode work stream. Mark done with `[x]`, add new items when the owner asks.
Battle rule: review + live-session battle before merge; merges with errors never. One subagent at a time.

## Done

- [x] PR #7 — settings menu + bundled engine + reviewer v3 (merged `5350d94`)
- [x] PR #8 — hybrid structural layer + Phase 5 harvest (merged `20944b3`)
- [x] PR #9 — engine robustness: atomic download, abortable generation, tmpdir state (merged `a86e01b`)
- [x] PR #11 — reviewer battle fixes: rtk-unwrap, tiers, push rule, no-ask gates, Russian lifts, trustOwnConfig (merged `1468133`)
- [x] PR #12 — engine lifecycle: windowsHide, warm-start, dispose-only stop, one server across reload bursts (merged)
- [x] PR #13 — Phase 5 retrain v4: 572 rows, dataset 3547, messy 35/37 gate rule (merged)
- [x] PR #10 — GUI part: settings page, palette command, composer mode pill, RPC bridge (merged `43b4534`)
- [x] PR #14 — Russian user-facing texts (`a36ef20`) — OPEN, battle in progress
- [x] Four session modes: all-edits / full-access + RPC contract + TUI select (`e6e0b92`, PR #15)
- [x] Settings-offline bug: RPC location scope (`ServerRequestOptions.directory`) + retry/backoff + error in the offline text (`e19e16e`)
- [x] Engine-model row polish: short segment labels, full selection in the description (`8d4645f`)
- [x] Pill popover rows on one line (`ui.row` wrap) (`ee88f16`)
- [x] Tiers auto-allow local git ops (`git add` / `git commit`) (`21299c7`)
- [x] Thinking A/B + tips harness: `--thinking` flag, latency medians, `--json` grammar, runaway cap (`4616cbc`, `0726b11`)
- [x] Defaults documented: engineModel preset + engineThinking off with A/B citations (`1b2cf40`)
- [x] Root-cause gating: context ladder harness (`training/contextLadder.ts`, `de3c75a`) — verdict: `enable_thinking` run parameter, NOT context, NOT training
- [x] Local settings flip: `engineThinking: false`, `engineEnabled: true` (the A/B verdict reaches this machine)
- [x] Tips from Google-search AI measured, all three DON'T APPLY: Q4_0/IQ4_NL (faster, below ship rules), `--cache-reuse` (prefix caching already free), grammar/JSON (quality drop; conciseness → v5 dataset)

## Open

- [ ] **#8 bake-off**: Gemma 4 E2B, IBM Granite 4.0-H-Tiny, Granite 4.2 3B on the gate suite vs 0.6B v4 baseline (244/256, messy 35/37, battery 6/6+2/2, 777 ms) — RUNNING
- [ ] **#12 mode list redesign**: coloured icons (tone), normal text size/weight, row padding + radius + hover/selected fill, visual separation; keep hover tooltips (`help`)
- [ ] **#10 hangs/timeouts**: queue observability (log in-flight/queued reviews), busy-escalation instead of 90 s × 3, per-review `enable_thinking` log, guard: force thinking off for the 0.6B preset (or warn)
- [ ] **#5+#11 permission memory**: «Разрешить всегда» sticks per session; session mode override persists across plugin reloads/restarts (state file); commit the secretProtection test seeds in src/index.ts + src/index.test.ts
- [ ] **#6 finish**: mirror sync to master, PR #15 summary, merge #14 then #15 after battle
- [ ] Battle confirm (owner): settings page loads in Russian, pill shows 4 modes + tooltips, TUI «выбрать режим» select, reviewer ~0.4 s without false blocks
- [ ] Optional: v5 retrain decision — re-harvest through the thinking-off replay (`contextLadder.ts --replay`), keep only rows that still misbehave
- [ ] Optional: commit trimmed A/B artifacts (training/out/*.json summaries) so the EVAL.md table is reproducible from a clean clone
