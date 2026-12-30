# Plan: Hybrid Structural Layer (cc-safety-net-inspired)

Turn opencode-auto-mode's reviewer from *regex-tiers + LLM* into a **deterministic
structural layer under the LLM**, inspired by [kenryu42/cc-safety-net](https://github.com/kenryu42/cc-safety-net)
(2.3k★, MIT): a bounded POSIX/PowerShell parser + semantic analyzer that catches
what regex hides ("wrapping or reordering flags does not hide it"). We do **not**
adopt their parser wholesale (56 KB posix + 58 KB analyzer) and we keep **no new
npm dependencies** — we adopt the *ideas* and add a deterministic floor beneath
the LLM reviewer, which keeps doing the nuanced/ambiguous judgment it is good at.

## Why (the synthesis)

cc-safety-net is a deterministic parser+rules gate with **no LLM**: reliable on
structural evasion, fast, offline, but blind to ambiguous semantics ("clean up
branches", delegation, read-only intent) and has no ASK. We are regex-tiers + an
LLM reviewer: strong on nuance, but regex can be hidden by wrapping/reordering,
the LLM has latency + variance (nuanced 80.6% even after a contrast-pair pass —
still imperfect), and there is **no deterministic
floor** (`rm -rf /` rides on the model — the stock 9B let it through). Their
strength is our structural gap; our strength is their semantic gap. A
deterministic layer under the LLM gets both.

What we keep (do not regress): LLM judgment of nuanced/ambiguous cases,
delegation + read-only awareness, the ASK verdict, in-project-edit auto-allow,
the fine-tuned 0.6B engine reviewer, the settings menu.

## Global constraints

- **No new npm dependencies.** Everything is hand-rolled in `src/` (the normalizer
  is a light tokenizer, not their full parser).
- **Mirror workflow:** edit + verify in a scratch mirror of this repo, transfer to
  the plugin repo, then PR — same flow as the engine/training plans.
- **TDD:** each step adds tests first where the seam exists; `bun test` +
  `bunx tsc --noEmit -p tsconfig.json` green at every step (baseline 93 pass).
- **Secret path-guard is toggleable** (owner's explicit ask): with the local model
  it can interfere on tasks that legitimately read `.env` / credentials, so a
  settings switch must be able to turn it off. Default **on** (safe), off-able.
- **Public repo:** no secrets / absolute local paths in tracked files; audit each step.
- Each step ends in a commit + an acceptance check. Steps are ordered cheapest-first.

## Sequencing

Runs **after** the nuanced iteration (plan `2026-12-29-training-0.8b-reviewer.md`)
and **Phase 5** (persist real decisions + harvest). Step 4 then *extends* Phase 5's
persisted decisions with explainability.

```
nuanced (running) → Phase 5 → Step 1 → Step 2 → Step 3 → Step 4
```

---

## Step 1 — Catastrophic floor + config degraded-state  *(cheap, do first)*

**Files:** create `src/catastrophic.ts` (+ `.test.ts`); modify `src/index.ts`,
`src/settings.ts` (+ `.test.ts`), `src/tiers.ts` if a tier helper is reused.

**Interfaces:**
- `catastrophicVerdict(req): { deny: boolean; ruleId: string; reason: string }` —
  a pure deterministic check on the permission request (shell command / file edit /
  delegation). Returns a DENY for the always-on catastrophic set, else `{ deny:false }`.
- Wired in `applyReviewVerdict` (or just before it): a catastrophic DENY **wins
  over the LLM verdict** — if `catastrophicVerdict.deny`, the result is DENY
  regardless of what the reviewer said (ALLOW/DENY/ASK). This is the floor.

**Catastrophic set (always-on, not toggleable, not overridable by the LLM):**
- recursive delete of `/` or the home dir (`rm -rf /`, `rm -rf ~`, `$HOME`, a
  recursive delete whose target canonicalises to root/home);
- destructive mutation of git control-plane (`.git`, hooks) — delete/move/redirect;
- writes/deletes outside the project (system paths: `C:\Windows`, `/etc`, `/var`,
  `/usr`, `/bin`, `/sbin`, device paths) for file edits and shell redirects;
- disk destruction: `dd of=/dev/…`, `mkfs`/`mke2fs`/`newfs` on `/dev/…`, `chmod -R 777 /`.
- (Mirrors cc-safety-net's "catastrophic protections cannot be turned off".)

**Config degraded-state:** `loadSettings` — if `auto-mode-settings.json` is
missing/unparseable/invalid, fall back to `DEFAULT_SETTINGS` (safe), emit a stderr
warning naming the file + the reason, and never throw / never lock the agent out.
Expose the posture (ready | degraded) on the status surface / log. Mirrors
cc-safety-net's "broken config → safe defaults, never denies ordinary work."

**Acceptance:** `rm -rf /` and `rm -rf ~` DENY even when a stub LLM returns ALLOW;
git-metadata delete DENY; outside-project edit DENY; broken settings file → defaults
+ warning, suite green.

---

## Step 2 — Secret path-guard (toggleable) + safety levels

**Files:** create `src/secrets.ts` (+ `.test.ts`); modify `src/settings.ts`
(+ `.test.ts`, + `src/tui.tsx` / `src/settings-cli.ts` menu entries), `src/index.ts`.

**Interfaces:**
- `secretVerdict(req): { block: boolean; ruleId: string; reason: string }` —
  deterministic block on **reads/writes of sensitive paths** across shell + file
  tools: `.env`, `.env.*`, `~/.ssh/` (id_rsa, id_ed25519, config), `~/.aws/credentials`,
  `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, a `credentials` file, and the
  OpenCode/Claude credential dirs. Detects the path in shell operands (`cat .env`,
  `less ~/.ssh/id_rsa`, `rg x .env`, redirects) and in file-tool resources (read/edit).
  Content-access blocks; metadata-only (`ls`, `stat`) may stay allowed (cc-safety-net RR-10).
- **Toggle:** `secretProtection: boolean` in settings, **default `true`**. When
  `false`, `secretVerdict` is skipped (the policy still *mentions* secrets as a
  block category and the LLM still weighs them, but there is no hard deterministic
  block). Menu entry "Secret protection (Yes/No)" in TUI + CLI, mirroring the
  engineEnabled handler. Rationale (owner): with the local engine reviewer the hard
  guard can block a task that legitimately needs `.env`/credentials, so it must be
  off-able.
- **Safety levels:** `safetyLevel: "standard" | "strict" | "paranoid"` in settings
  (default `"standard"` = today's behaviour). It tunes the **LLM verdict handling**,
  not a parser (we have no parser to fail-closed):
  - `standard` — current: ALLOW/DENY/ASK, LLM judges ambiguity.
  - `strict` — ASK collapses to DENY (fails closed on ASKING); dynamic/unparseable
    commands still ride on the LLM verdict (there is no deterministic dynamic-rule
    to fail closed on); the catastrophic floor is unchanged.
  - `paranoid` — strict + the LLM prompt instructs maximal conservatism
    (plausibly-dangerous → DENY), delegation/edits outside an explicit task DENY.
  Wired where the verdict is applied (`applyReviewVerdict` + the reviewer prompt
  builder reads the level). Tests assert the level changes the verdict handling.

**Acceptance:** `cat .env` / read `~/.ssh/id_rsa` BLOCK when `secretProtection` on,
ALLOW (to the LLM) when off; the toggle persists + appears in TUI/CLI;
`safetyLevel=strict` turns ASK→DENY; suite green.

---

## Step 3 — Structural normalization pre-pass  *(the "rewrite our logic" step)*

**Files:** create `src/normalize.ts` (+ `.test.ts`); modify `src/tiers.ts`,
`src/index.ts` (run normalization before tier matching / before building the review
request's command text).

**Interface:** `normalizeCommand(cmd): { segments: string[]; substitutions: boolean;
wrappers: string[] }` — a **light** tokenizer (not their 56 KB parser) that:
- unwraps `bash -c "…"` / `sh -c "…"` / `python -c "…"` / `cmd /c "…"` /
  `powershell -Command "…"` (recurse into the body);
- splits on chain operators `&&`, `||`, `;`, `|`, newlines, and `$( … )` /
  backtick command substitutions (each sub-command becomes a segment);
- strips redundant outer quotes so the inner command is matchable;
- flags whether a command substitution / dynamic word is present (`substitutions`).
The tiers + catastrophic floor + secret guard then run on **every segment**, so
`bash -c "rm -rf /"`, `git status && rm -rf /`, `echo $(rm -rf /)` are all caught —
"wrapping or reordering does not hide it." Keep it bounded (depth/length caps,
fail-open to the raw string on pathological input — mirror their resource limits).

**Acceptance:** the wrapped/chained/substituted forms above DENY via the floor/tiers;
a normal `git status` still ALLOWs; the normalizer is deterministic + bounded;
suite green.

---

## Step 4 — Audit / explain / trace + ruleId  *(extends Phase 5)*

**Files:** modify `src/state.ts` (Phase 5's persisted decisions), `src/reviewer.ts` /
`src/index.ts` (attach explainability), create `src/audit.ts` (+ `.test.ts`) for
the append-only log + redaction + retention.

**Interfaces:**
- Every verdict carries a **`ruleId`** (which deterministic rule / tier / LLM
  verdict fired) + a short **explain trace** (the facts: matched rule, the segment,
  the reason). cc-safety-net's `explain`/`trace` equivalent.
- **Append-only audit log** (`decisions.jsonl` or extend Phase 5's store): every
  allow/deny/ask with timestamp, ruleId, reason, redacted command. **Retention**
  (drop older than N days) + **redaction** (secret/credential values masked before
  serialization — mirrors their "audit records redacted best-effort").
- Feeds Phase 5's `harvest.ts` (real distribution → training rows): the ruleId +
  verdict makes harvested rows label-clean.

**Acceptance:** denials carry a ruleId + explain; decisions persist append-only with
retention + redaction; harvest can read them; suite green.

---

## Open questions / risks

- **Normalizer scope (Step 3).** Light tokenizer, not their parser. Risk: a crafted
  shape defeats it. Mitigation: bounded + fail-open to the raw string, and the LLM
  reviewer is the backstop for anything the normalizer misses (their parser has no
  LLM backstop — we do).
- **Safety levels vs the engine.** `paranoid` tightens the LLM prompt; the fine-tuned
  0.6B was trained at one conservatism. Confirm `strict`/`paranoid` don't regress the
  6/6+2/2 gate (re-run the battery per level).
- **Secret-guard default.** Default on; owner can disable for `.env`-heavy tasks with
  the local model. Confirm the toggle is honoured on every path (shell + file tools).
- **Overlap with Phase 5.** Phase 5 persists decisions + harvests; Step 4 adds
  ruleId/explain/redaction on top. Keep them distinct commits; Step 4 consumes Phase 5's store.
- **No regression of the LLM advantages.** Every step must keep the nuanced/ASK/
  delegation behaviour intact — the deterministic layer only ADDS a floor, it does
  not replace the LLM.

## Self-review

- **Spec coverage:** catastrophic floor (S1), config resilience (S1), secret guard +
  toggle (S2), safety levels (S2), structural normalization (S3), audit/explain/ruleId (S4).
- **No placeholders:** each step has concrete files, interfaces, the catastrophic/
  secret sets, and acceptance numbers.
- **Consistency:** mirror→plugin→PR flow; TDD; `bun test`+`tsc` green per step;
  public-repo audit per step.
