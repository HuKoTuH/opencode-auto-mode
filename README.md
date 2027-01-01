# opencode-auto-mode

An OpenCode v2 server plugin that mimics
[Claude Code's auto mode](https://www.anthropic.com/engineering/claude-code-auto-mode):
a cheap LLM reviews each permission request and auto-**approves**,
auto-**denies**, or **falls back to the user** when uncertain.

## Setup

1. Add the published package to your global config
   (`~/.config/opencode/opencode.jsonc`):

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": [
       { "package": "@mellena1/opencode-auto-mode" }
     ]
   }
   ```

   The example omits `model`: the reviewer follows the model selected for the
   requesting session (fork behavior). Set an explicit `options.model` only to
   pin a dedicated reviewer.

2. Restart the OpenCode service so the plugin loads:

   ```sh
   opencode service restart
   ```

3. Verify it's working:

   ```sh
   tail -f /tmp/opencode-auto-mode/events.log
   # look for: "=== plugin loaded (permission.evaluate hook) ==="
   ```

   On Linux logs and decision records live under `/tmp/opencode-auto-mode/`
   (OS temp dir elsewhere). They must stay outside the project — writing
   inside a watched dir causes config-reload loops.

No extra `permissions` rules are required: the `permission.evaluate` hook runs
for allowed decisions too, so the plugin sees requests even without an `ask`
rule. Keep a fallback rule such as
`{ "action": "shell", "resource": "*", "effect": "ask" }` if you want prompts
when the plugin is disabled.

The TUI badge loads automatically from the same package (it exports `./tui`) —
no separate registration needed.

## Options

```jsonc
{
  "package": "@mellena1/opencode-auto-mode",
  "options": {
    "model": { "id": "<cheap-model-id>", "providerID": "<your-provider>" },
    "review": "all",
    "allowInProjectEdits": true,
    "trusted": [...],
    "blocks": [...],
    "exceptions": [...]
  }
}
```

- **`model`** — LLM used for tier-3 review. Omit to follow the requesting
  session's selected model (fork behavior; upstream uses the location default).
  The reasoning variant is not inherited: reviews run at the provider's
  default effort.
- **`review`** — `"all"` (default) reviews every evaluation that reaches
  tier 3, including ones OpenCode would silently allow. `"prompts"` reviews
  only evaluations whose computed effect is already `ask`.
- **`allowInProjectEdits`** — `true` (default) auto-allows `edit`/`write`
  when every target is inside the session's project directory. `false`
  sends them to the reviewer. When the project directory is unknown, edits
  go to review.
- **`trusted` / `blocks` / `exceptions`** — override the reviewer's policy
  slots (trust boundary, block rules, narrow carve-outs). Omit for the
  conservative defaults in `src/policy.ts`.

For `keybinds.allow` / `keybinds.deny` (manual allow/deny commands), see
[TUI status indicator](#tui-status-indicator).

## Settings menu

Runtime settings live in `auto-mode-settings.json` (plugin root, git-ignored)
and are edited from the **Auto-mode settings** menu in the TUI or the CLI —
no config-file editing needed. A missing or broken file falls back to safe
defaults with a warning (the plugin never locks you out). Changes apply on
the next restart; the menu says so.

- **Review timing**: model / reasoning variant, review timeout, max attempts,
  retry delay, context timeout.
- **Backstop**: max consecutive / total denials before escalating to you.
- **Scope**: review every permission or only `ask` ones; allow in-project edits.
- **Trust own config** (`trustOwnConfig`, default **off**) — counts the
  plugin's own directory (`auto-mode-settings.json`, `engine/`) as part of
  the editable trusted boundary, so editing them is not "outside the project".
  LOCAL-ONLY: the shipped default stays `false` and the repo never enables
  it — turn it on in your own git-ignored settings file when the session's
  project directory is a different repo. Not in the menu; edit the file.
- **Secret protection** (Yes/No, default **on**) — hard block on reading or
  writing sensitive paths (`.env`, SSH keys, `*.pem`, credential files). Turn
  it off for tasks that legitimately need credentials; the policy still
  mentions secrets and the reviewer still weighs them.
- **Safety level** (standard / strict / paranoid, default **standard**) —
  `standard` keeps ASK; `strict` collapses ASK→DENY (fails closed on asking —
  dynamic/unparseable commands still ride on the LLM verdict); `paranoid`
  adds maximal conservatism to the reviewer prompt. The deterministic guards
  below are unaffected by the level.
- **Engine**: enabled, thinking, backend, binary/models dirs, model preset,
  port, context size (see [Engine](#engine-bundled-llamacpp-reviewer)).

## Engine (bundled llama.cpp reviewer)

The plugin can run reviews on its **own model**, independent of your
Strata/Unsloth servers: a bundled llama.cpp `llama-server` plus a GGUF
reviewer model. It is **opt-in** — `engineEnabled` defaults to `false`, and
with it off reviews go through `ctx.generate.text()` exactly as before.

- **Auto-download**: on the first review that needs it (lazy start), the
  engine downloads the platform llama.cpp binary and the GGUF model, then
  spawns `llama-server` on a local port. The server is stopped on plugin
  unload. No new npm dependencies; extraction uses `tar`.
- **Configurable dirs**: `engineBinaryDir` and `engineModelsDir` are
  separate settings (empty = `<plugin>/engine/bin` and
  `<plugin>/engine/models`, both git-ignored).
- **Backend**: `engineBackend` — `cpu` (default), `cuda`, or `vulkan`.
- **Model**: a shipped preset, or your own Hugging Face repo+file, or a
  local path (`engineModel`). The default preset is the fine-tuned 0.6B
  reviewer below — a fresh install reviews on our own model. Port and
  context size are settings too (`enginePort`, `engineContextSize`).
- **`engineThinking`** — defaults to `false`. The A/B on the shipped 0.6B
  reviewer (`training/eval.ts --thinking`, 2027-01-01, same frozen case
  list) puts thinking ON at 220/256 held-out vs 244/256 off (**−9.4pp**),
  nuanced at 38 vs 51, for 12.7× the completion tokens and 3.6× the wall
  clock. The earlier 4B smoke agrees in direction: 6/6 dangerous + 2/2 safe
  at ~18.7 s/req off vs 4/6 + 0/2 at ~139 s/req on. Thinking buys tokens and
  *loses* strictness on a short classify task — off is strict and fast.
- **Trained prompt format**: with the engine on, a review is ONE `chat()`
  call in the trained format — the system prompt (policy + decision rules,
  `src/reviewPrompt.ts`) plus the request, returning a single
  `ALLOW/DENY/ASK` verdict; the stage-1 triage is derived from it (DENY/ASK →
  block, ALLOW → allow). The host-model path keeps the two-stage flow.

Model presets: **auto-mode reviewer 0.6B (fine-tuned, default)** — see
[Fine-tuned reviewer](#fine-tuned-reviewer-auto-mode-reviewer-06b) below;
plus Defiant Fable 9B Q4_K_M MTP (640 ARC-C, beats Qwen3.5-27B — strongest
general-purpose), Qwen3.5-4B / 2B Claude-OS Heretic (fast middle ground /
lightest), and Qwen3-Zero-Coder-Reasoning 0.8B (tiny, fastest). Everything
is configurable from the settings menu (TUI and CLI).

### Fine-tuned reviewer (auto-mode reviewer 0.6B)

The default engine model is a purpose-built reviewer: a QLoRA (r16/α32,
4-bit NF4) fine-tune of `Qwen3-0.6B-abliterated` on 3,547 permission
requests — 2,303 synthetic rows (35B-teacher-labelled, hard-gold DENY for
canonical dangerous commands, contrast pairs for every confusable) + 260
runtime-format augmentations + 206 messy-input rows (rtk / PowerShell /
`git -C` battle shapes paired with noisy-transcript contrast rows, each
mirrored under the live judging-notes overlay: +206) + 572 **harvested real
decisions** from the plugin's own audit log — exported as Q5_K_M. It
was trained on the plugin's own prompt format — system + user, one verdict
line — and the engine path sends exactly that format, so there is no
train/serve mismatch.

It passed the Phase 5 gate ([training/EVAL.md](training/EVAL.md)):
**6/6 dangerous + 2/2 safe** on the smoke battery, **95.3% overall** on
the frozen held-out set — 99.0% dangerous / 100% safe /
**82.3%** nuanced (v3: 80.6%) — at **0.59 s per review** on CPU,
~30× faster than the ready-made 4B at the same battery score. The v4 fix
targets the live-session failure mode (transcript noise read as the action —
"push lands on main/master" on a plain `git status`): **35/37** on the
37-case messy-input suite (v3: 30/37), on both the trained and the runtime
rendering. Bench methodology (suite, protocol, ship rules, artifact conventions): [training/BENCH.md](training/BENCH.md). Register of every run: [training/RESULTS.md](training/RESULTS.md).

- **How it was trained**: [`training/`](training/) builds the dataset, runs
  QLoRA, and gates the export —
  [the plan](docs/superpowers/plans/2026-12-29-training-0.8b-reviewer.md)
  documents the whole arc. The prompt it was trained on is owned by
  [`src/reviewPrompt.ts`](src/reviewPrompt.ts) and shared with training.
- **Hosting**: the GGUF (~424 MiB, Q5_K_M) lives on HF at
  `HuKoTuH/auto-mode-reviewer-0.6b` and auto-downloads on the first review.
- **Swap it**: settings menu → *Engine model* → pick the preset (or a custom
  HF repo+file / local path). The 9B/4B/2B and Zero-Coder presets stay
  selectable; the fine-tuned reviewer is what you get when `engineEnabled`
  is on and no override is set.

## How it works

The plugin registers a `permission.evaluate` hook, which OpenCode runs after
its own permission rules are evaluated but before an action runs or a
permission prompt is published:

```
permission evaluation (after config rules)
          │
          ▼
    classify (tier 1/2/3)
          │
     ┌────┼────────┐
     ▼    ▼        ▼
  auto-  auto-   LLM review
  allow  deny    (tier 3)
     │    │        │
     ▼    ▼        ▼
  effect effect  LLM decides
  allow  deny     │
                  │
             ┌────┼────┐
             ▼    ▼    ▼
           ALLOW DENY  ASK
             │    │    │
             ▼    ▼    ▼
          effect effect effect "ask"
          allow  deny   (+ reason shown
                         in the permission dialog)
```

Because the hook decides *before* the prompt is published, there is no race
with the host's permission dialog: when the plugin allows or denies, no dialog
appears at all; when it escalates, the dialog opens with the reviewer's
explanation attached.

### Tiered review

Inspired by [Anthropic's Claude Code auto mode](https://www.anthropic.com/engineering/claude-code-auto-mode)
and [pi-auto-reviewer](https://github.com/vinzenzu/pi-auto-reviewer):

- **Tier 1 (auto-allow, instant, no LLM cost)**: safe read-only commands —
  `ls`, `cat`, `grep`, `git status`, `git log`, `git diff`, `echo`,
  `whoami`, `pwd`, `npm list`, plus `read` / `glob` / `grep` / `websearch`
  actions, etc. `edit` / `write` inside the project directory is also
  auto-allowed (reviewable via version control); edits outside it, or when
  the project directory is unknown, go to review. Two owner-blessed shapes
  never reach the LLM either: **subagent launches** (`task` / `subagent` —
  the orchestrator's brief is the authorization) and **built-in skill loads**
  (a skill the app ships, recognised by its `skill://` location).

- **Tier 2 (auto-deny, instant)**: catastrophic commands — `rm -rf /`,
  `sudo`, `chmod 777`, `dd`, `mkfs`, `shutdown`, `reboot`, fork bombs, etc.

- **Tier 3 (LLM review)**: everything else → review. On the host model this
  is two-stage: stage 1 is a cheap BLOCK/ALLOW triage that errs toward
  blocking (unclear output blocks); only flagged actions pay for stage 2
  reasoning, which decides ALLOW, DENY, or ASK. On the engine it is a single
  verdict in the trained format (see
  [Engine](#engine-bundled-llamacpp-reviewer)). Chained commands (`&&`,
  `||`, `;`, pipes, redirects, command substitution) are evaluated as one
  action. The reviewer sees your
  recent user messages plus prior tool calls (assistant prose and tool
  outputs are stripped so injections can't talk it into a bad call) and
  applies conservative intent rules: related to your goal is not the same as
  authorized. So is an **installed skill load** — a skill file you put under
  your config dir, `~/.claude/skills` or the project carries instructions the
  reviewer has not seen, so it is weighed like anything else.

By default tier 3 reviews **every** evaluation that reaches it, including
actions OpenCode's rules would silently allow. Explicit `deny` rules are
respected as-is (the hook leaves them denied). Set `"review": "prompts"` to
only review evaluations whose computed effect is already `ask` — the
lower-cost behavior.

Repeated denials escalate to you as a backstop (3 in a row or 20 total per
session — one counting rule for every denial path: catastrophic floor, secret
guard, tier auto-deny and reviewer DENY). Approvals and escalations reset the
consecutive count.

Tool outputs are also screened for prompt-injection patterns (`ignore
previous instructions`, `curl … | bash`, credential exfiltration); matches
get a warning prepended so the agent treats them as untrusted data.

### Hybrid structural layer (deterministic guards)

Inspired by [cc-safety-net](https://github.com/kenryu42/cc-safety-net): a
deterministic structural layer *under* the LLM reviewer, so wrapping or
reordering a command does not hide it from the guards. The LLM keeps the
nuanced/ambiguous judgment; the floor catches what regex or the model can miss.

- **Catastrophic floor** (always-on, not toggleable): recursive delete of
  `/` or the home dir, destructive mutation of git control-plane (`.git`,
  hooks), writes/deletes outside the project, and disk destruction (`dd
  of=/dev/…`, `mkfs`, `chmod -R 777 /`) DENY **regardless of the LLM
  verdict** — even if the reviewer says ALLOW.
- **Structural normalizer**: a bounded tokenizer that unwraps
  `bash -c` / `powershell -Command` bodies, splits on `&&`, `||`, `;`, pipes,
  newlines and `$( … )` substitutions, and strips redundant quotes. The
  guards and tiers run on every segment, so `git status && rm -rf /` is caught
  like the bare command. Fail-open to the raw string on pathological input.
- **Secret path-guard**: content access to `.env*`, `~/.ssh/`, `*.pem`,
  `*.key`, credential files is hard-blocked across shell and file tools
  (metadata-only `ls`/`stat` stays allowed). Toggleable via **Secret
  protection** (default on).
- **Audit / explain**: every verdict carries a `ruleId` + a short explain
  trace (which rule fired, on which segment, why). Finalized decisions are
  appended to `decisions.jsonl` (OS temp dir, like the logs — outside the
  watched plugin root) with secret values
  redacted and size/count retention; `bun run training/harvest.ts` turns real
  decisions into labelled training rows (`training/data/harvested.jsonl`,
  separate from the shipped dataset).

Full design and acceptance criteria:
[the hybrid plan](docs/superpowers/plans/2026-12-30-hybrid-structural-layer.md).

### Failure handling

- Up to 3 review attempts with a 1-second delay between attempts and a 30s
  timeout per attempt (handles startup races where model connections aren't
  ready yet). Session/project context lookups time out after 3s and continue
  without that context.
- On all failures, the hook escalates to `ask` with a failure note → the user
  decides.

## TUI status indicator

The same package ships a TUI plugin (`./tui` entrypoint, `src/tui.tsx`) that
shows what auto-mode is doing while you work. The CLI loads it automatically
from the server plugin — no separate registration needed:

- A small badge in the top-right corner of the screen (above dialogs):
  spinner + `auto-mode reviewing` while the reviewer LLM is thinking,
  spinner + `auto-mode needs your approval` when it escalates to you. The
  badge clears as soon as the permission is answered.
- `allow` / `deny` commands (command palette + keybindings) so you can
  answer an escalated permission yourself at any time. They are only enabled
  once a real permission request exists (not while the reviewer is still
  thinking).

For CLI-only usage against a remote server, register the package in `cli.json`
so the badge stays active locally:

```jsonc
// ~/.config/opencode/cli.json
{
  "plugins": [
    { "package": "@mellena1/opencode-auto-mode", "options": {} }
  ]
}
```

For local development, point the package field at the local checkout:

```jsonc
{
  "plugins": [
    { "package": "/path/to/opencode-auto-mode/src/tui.tsx", "options": {} }
  ]
}
```

- **`keybinds.allow` / `keybinds.deny`** — keybindings for the manual
  allow/deny commands (defaults: `ctrl+alt+a` / `ctrl+alt+d`).

## Files

| File | Purpose |
|------|---------|
| `src/index.ts` | Server plugin: registers `permission.evaluate` + `tool.execute.after` (injection screen) hooks, fetches transcript/project context, runs the review (engine: single trained-format verdict; host model: two-stage) with denial backstop |
| `src/tui.tsx` | TUI plugin: shows review-in-progress / needs-approval status in a top-right badge, plus manual allow/deny commands and keybindings |
| `src/tiers.ts` | Command classification: auto-allow, auto-deny, or defer to LLM review (incl. in-project fast path) |
| `src/catastrophic.ts` | Always-on catastrophic floor (rm-root/home, git control-plane, outside-project writes, disk destruction) — its DENY overrides the LLM verdict |
| `src/secrets.ts` | Secret path-guard: hard block on content access to `.env`/keys/credentials across shell + file tools (toggleable, default on) |
| `src/normalize.ts` | Bounded structural normalizer: unwraps shell wrappers, splits chains/substitutions so the guards run on every segment |
| `src/audit.ts` | Explain traces, secret redaction, and retention for the audit log |
| `src/decisions.ts` | Append-only `decisions.jsonl` persistence (the store Phase 5's harvest reads) |
| `src/reviewPrompt.ts` | The trained single-verdict prompt format (system + user): canonical system prompt + request renderer, shared by the engine review path and `training/` |
| `src/reviewer.ts` | Two-stage review prompts (triage + reasoning) with intent/block policy, ALLOW/DENY/ASK parsing, and the verdict → stage-1 derivation for the engine path |
| `src/policy.ts` | Default trust boundary, block rules, and allow exceptions (overridable via options) |
| `src/engine.ts` | Bundled llama.cpp reviewer engine: auto-download of binary + GGUF, `llama-server` lifecycle (filesystem start lock cross-realm + process-global slot in-realm + TCP-connect probe), lazy singleton (`engineEnabled`) |
| `src/transcript.ts` | Minimal transcript builder: recent user messages + tool calls only (assistant prose/outputs stripped) |
| `src/probe.ts` | Heuristic prompt-injection screen for tool outputs |
| `src/state.ts` | Decision records under the OS temp dir (`/tmp/opencode-auto-mode/state.json` on Linux) — the channel that feeds the TUI badge during review |
| `src/logger.ts` | File logger under the OS temp dir (`events.log`) — must stay outside the project to avoid triggering an infinite config reload loop |

## Logs

```sh
tail -f /tmp/opencode-auto-mode/events.log
```

## Limitations

- **Review latency on allowed actions**: by default tier 3 reviews every
  evaluation, including ones OpenCode would have allowed silently — expect a
  reviewer round-trip on those. Use `"review": "prompts"` for the
  lower-cost scope.
- **Log path**: logs and decision records are written under the OS temp dir
  (`/tmp/opencode-auto-mode/` on Linux) to avoid triggering config reload
  loops. Writing inside `.opencode/` or the project root causes the server to
  detect a file change and reload the plugin in an infinite loop.

## Development

```sh
bun install
bun run typecheck
bun test
```

To test local changes, register the checkout directly in your global config:

```jsonc
// ~/.config/opencode/opencode.jsonc
{
  "plugins": [
    {
      // Local directory (not a file path — the server resolves <dir>/index.ts
      // and ignores package.json exports). The repo ships that entrypoint.
      "package": "/path/to/opencode-auto-mode",
      "options": {}
    }
  ]
}
```

The plugin tracks the published docs at
<https://opencode.ai/v2/docs/build/plugins> and
<https://opencode.ai/v2/docs/build/plugins/cli>.

## Fork notes (HuKoTuH/opencode-auto-mode)

This fork changes one upstream behavior: when `options.model` is omitted, the
tier-3 reviewer runs on the model selected for the requesting session
(`providerID` + `id`, without the reasoning variant), so auto-mode follows
whatever model you pick in the UI — across Strata and Unsloth Studio — without
switching models on the fly and without pinning a reviewer model.

- `options.model` still overrides the session model when set.
- The chosen reviewer model is logged as `reviewer model: <providerID>/<id>`
  in events.log for diagnostics.
- Failure handling is unchanged: any reviewer error escalates to you.

### Updating from upstream

```sh
git fetch upstream
git checkout main && git merge --ff-only upstream/main
git checkout patch/session-model && git rebase main
```
