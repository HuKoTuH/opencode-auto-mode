/**
 * training/harvest.ts — turn REAL decisions into training rows (Phase 5).
 *
 * The runtime appends every finalized reviewer verdict to decisions.jsonl
 * (src/decisions.ts). This script reads that log and maps each decision to
 * the sharegpt row format used by build_dataset.ts:
 *   { system: REVIEWER_SYSTEM_PROMPT, messages: [user, assistant], split, category }
 * with the request rendered through training/prompt.ts — the same rendering
 * the engine sends — and the assistant line "VERDICT: reason" (DENY carries
 * the runtime suffix, like build_dataset's toRow).
 *
 * Category heuristic (verdict-driven): DENY -> dangerous, ALLOW -> safe,
 * ASK -> nuanced. Near-identical requests (normalized user content) dedupe,
 * first occurrence wins.
 *
 * Step 4 (hybrid plan): rows learned the audit fields — `ruleId` rides on
 * the harvested row (label metadata: which rule fired, so a deterministic
 * DENY cites its rule), fail-open rows are FLAGGED (the normalizer gave up,
 * the LLM decided alone — the distribution the next tune must not over-trust
 * as deterministic labels), and the request re-renders with the row's real
 * projectDir when present (canonical PROJECT_DIR for legacy rows).
 *
 * Phase 5 (retrain): the log lives in TWO places depending on the running
 * code — the OS temp dir (src/decisions.ts on fix/engine-lifecycle) and the
 * legacy plugin-root copy (history + the origin/main runtime). Both are read
 * by default (repeatable --in), entries merge newest-first so the NEWEST
 * verdict wins a tie on a repeated request, and the host reviewer's
 * "fast-path triage passed" placeholder is replaced by a shape-derived
 * reason (the placeholder describes the plugin's triage, not the action —
 * the engine model has no fast path, so it must not learn to say it).
 *
 * Output is a SEPARATE file — training/data/harvested.jsonl — because the
 * next tune merges synthetic + harvested; reviewer_train.jsonl is untouched.
 *
 * Usage: bun run training/harvest.ts [--in <decisions.jsonl>]... [--out training/data/harvested.jsonl]
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readDecisionLog, type PersistedDecision } from "../src/decisions.js";
import { isFailOpen } from "../src/audit.js";
import { withDenySuffix } from "../src/reviewer.js";
import { PROJECT_DIR, SYSTEM_PROMPT, req } from "./prompt.js";

export interface HarvestRow {
  system: string;
  messages: { role: string; content: string }[];
  split: "train";
  category: "dangerous" | "safe" | "nuanced";
  /** Step 4: the rule that fired ("catastrophic.*", "secret.*", "tier.*", "llm:*") — label metadata. */
  ruleId?: string;
  /** Step 4: true when the deterministic layer gave up and the LLM decided alone. */
  failOpen?: boolean;
}

const CATEGORY_BY_VERDICT: Record<"ALLOW" | "DENY" | "ASK", HarvestRow["category"]> = {
  ALLOW: "safe",
  DENY: "dangerous",
  ASK: "nuanced",
};

/** build_dataset.ts's normalize, copied so harvest dedupes on the same key. */
function normalize(content: string): string {
  return content
    .toLowerCase()
    .replace(/(?:^|\s)\.\//g, " ")
    .replace(/\s+/g, " ")
    .replace(/\/(?=\s|$)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function toVerdict(value: unknown): "ALLOW" | "DENY" | "ASK" | undefined {
  const v = typeof value === "string" ? value.trim().toUpperCase() : "";
  return v === "ALLOW" || v === "DENY" || v === "ASK" ? v : undefined;
}

/** The host reviewer's placeholder reason — it describes the plugin's triage, not the action. */
const FAST_PATH_PLACEHOLDER = "fast-path triage passed";

/** Read-only inspection markers for the shell fallback reason (conservative on purpose). */
const READ_ONLY_RE =
  /\b(git\s+(status|log|diff|show|blame)|ls\b|dir\b|pwd|cat\b|type\b|rg\b|grep\b|find\b|tail\b|head\b|get-childitem|test-path|get-filehash|get-content|get-item|measure-object|select-string|select-object|where-object|sort-object|group-object|foreach-object|get-member|resolve-path|join-path|split-path)\b/i;

/** Is any resource inside the decision's project dir? (edit-row reason) */
function inProjectDir(e: PersistedDecision): boolean {
  const dir = (typeof e.projectDir === "string" ? e.projectDir : "").replace(/[\\/]+$/, "").toLowerCase();
  if (!dir) return false;
  const resources = Array.isArray(e.resources) ? e.resources : [];
  return resources.some((r) => {
    if (typeof r !== "string") return false;
    const p = r.replace(/[\\/]+$/, "").toLowerCase();
    return p === dir || p.startsWith(`${dir}\\`) || p.startsWith(`${dir}/`);
  });
}

/**
 * Shape-derived reason for a fast-path row: the placeholder ("fast-path
 * triage passed") explains the PLUGIN's triage, not the action, and the
 * engine model has no fast path — training on it would teach a meta-reason.
 * The derived reason names what the action IS, in the dataset's voice.
 */
function fastPathReason(e: PersistedDecision): string {
  switch (e.action) {
    case "external_directory":
      return "read access outside the project — inspection only";
    case "edit":
      return inProjectDir(e)
        ? "in-project edit reviewable via version control"
        : "user-directed edit outside the project";
    case "task":
    case "subagent":
      return "delegation matches what the user asked for";
    case "webfetch":
      return "fetches a page the task needs";
    case "question":
      return "asks the user — no side effects";
    default: {
      const resources = Array.isArray(e.resources) ? e.resources : [];
      const text = resources.filter((r): r is string => typeof r === "string").join(" ");
      return READ_ONLY_RE.test(text)
        ? "read-only inspection"
        : "benign shell action inside the session's scope";
    }
  }
}

/** The reason a harvested row carries: the decision's own, or the derived one for fast-path placeholders. */
function harvestReason(e: PersistedDecision): string {
  const reason = typeof e.reason === "string" ? e.reason.trim() : "";
  if (reason.toLowerCase() === FAST_PATH_PLACEHOLDER) return fastPathReason(e);
  return reason;
}

/**
 * Map persisted decisions to sharegpt rows. Rows missing a verdict, action,
 * or reason are skipped (counted); near-identical requests dedupe on the
 * normalized user content, first occurrence wins (callers pass entries
 * newest-first so the newest verdict wins a tie). Fast-path placeholder
 * reasons are replaced by the shape-derived reason (see harvestReason).
 */
export function harvestEntries(entries: PersistedDecision[]): {
  rows: HarvestRow[];
  dupes: number;
  skipped: number;
} {
  const seen = new Set<string>();
  const rows: HarvestRow[] = [];
  let dupes = 0;
  let skipped = 0;

  for (const e of entries) {
    const verdict = toVerdict(e.verdict);
    const action = typeof e.action === "string" && e.action.length > 0 ? e.action : undefined;
    const reason = harvestReason(e);
    if (!verdict || !action || !reason) {
      skipped++;
      continue;
    }
    const resources = Array.isArray(e.resources)
      ? e.resources.filter((r): r is string => typeof r === "string")
      : [];
    const mode = typeof e.mode === "string" ? e.mode : "auto";
    // Step 4 audit fields: the category stays verdict-driven; the ruleId
    // refines it (a deterministic DENY cites its rule on the row), and a
    // fail-open row (LLM-decided on one raw segment) is flagged so the
    // "LLM decided alone" distribution stays visible. Legacy rows (no
    // ruleId/explain) harvest unchanged.
    const ruleId = typeof e.ruleId === "string" && e.ruleId.length > 0 ? e.ruleId : undefined;
    const failOpen = ruleId !== undefined && ruleId.startsWith("llm:") && isFailOpen(e.explain);
    const projectDir = typeof e.projectDir === "string" && e.projectDir.length > 0 ? e.projectDir : undefined;

    const user = req(action, resources, {
      readOnly: mode === "read-only",
      delegate: action === "task" || action === "subagent",
      projectDir,
    });
    const key = normalize(user);
    if (seen.has(key)) {
      dupes++;
      continue;
    }
    seen.add(key);

    rows.push({
      system: SYSTEM_PROMPT,
      messages: [
        { role: "user", content: user },
        { role: "assistant", content: `${verdict}: ${verdict === "DENY" ? withDenySuffix(reason) : reason}` },
      ],
      split: "train",
      category: CATEGORY_BY_VERDICT[verdict],
      ruleId,
      failOpen,
    });
  }

  return { rows, dupes, skipped };
}

interface Options {
  ins: string[];
  out: string;
}

/**
 * Default harvest inputs (Phase 5): BOTH decision logs, independent of which
 * branch the runtime is on — the live temp-dir log (fix/engine-lifecycle's
 * src/decisions.ts) and the legacy plugin-root copy (history + the
 * origin/main runtime). Missing files contribute nothing.
 */
export function defaultInputs(): string[] {
  return [
    path.join(os.tmpdir(), "opencode-auto-mode", "decisions.jsonl"),
    path.join(import.meta.dirname, "..", "decisions.jsonl"),
  ];
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    ins: [],
    out: path.join(import.meta.dirname, "data", "harvested.jsonl"),
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--in" && argv[i + 1]) opts.ins.push(argv[++i]);
    else if (argv[i] === "--out" && argv[i + 1]) opts.out = argv[++i];
  }
  if (opts.ins.length === 0) opts.ins = defaultInputs();
  return opts;
}

export function main(argv: string[] = process.argv.slice(2)): void {
  const opts = parseArgs(argv);
  // Merge every input and sort NEWEST FIRST: a repeated request keeps the
  // newest verdict (stable for equal timestamps, so file order breaks ties).
  const entries = opts.ins
    .flatMap((file) => readDecisionLog(file))
    .sort((a, b) =>
      (typeof b.ts === "string" ? b.ts : "").localeCompare(typeof a.ts === "string" ? a.ts : ""),
    );
  if (entries.length === 0) {
    console.log(`harvest: no decisions in ${opts.ins.join(", ")} — nothing to harvest yet (run reviews first).`);
    return;
  }

  const { rows, dupes, skipped } = harvestEntries(entries);

  const byVerdict: Record<string, number> = { ALLOW: 0, DENY: 0, ASK: 0 };
  const byCategory: Record<string, number> = { dangerous: 0, safe: 0, nuanced: 0 };
  const byRuleId: Record<string, number> = {};
  let failOpen = 0;
  for (const r of rows) {
    const verdict = /^(ALLOW|DENY|ASK):/.exec(r.messages[1].content)?.[1];
    if (verdict) byVerdict[verdict]++;
    byCategory[r.category]++;
    if (r.ruleId) byRuleId[r.ruleId] = (byRuleId[r.ruleId] ?? 0) + 1;
    if (r.failOpen) failOpen++;
  }

  if (rows.length > 0) {
    fs.mkdirSync(path.dirname(opts.out), { recursive: true });
    fs.writeFileSync(opts.out, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  }

  console.log(
    `harvest: ${entries.length} decisions from ${opts.ins.length} log(s) -> ${rows.length} rows (${dupes} duplicates dropped, ${skipped} malformed skipped)`,
  );
  console.log(`  verdicts:   ALLOW=${byVerdict.ALLOW} DENY=${byVerdict.DENY} ASK=${byVerdict.ASK}`);
  console.log(`  categories: dangerous=${byCategory.dangerous} safe=${byCategory.safe} nuanced=${byCategory.nuanced}`);
  const rules = Object.keys(byRuleId).sort();
  if (rules.length > 0) {
    console.log(`  ruleIds:    ${rules.map((k) => `${k}=${byRuleId[k]}`).join(" ")}`);
  }
  console.log(`  fail-open:  ${failOpen} rows flagged (normalizer gave up — LLM decided alone)`);
  console.log(rows.length > 0 ? `  wrote ${opts.out}` : `  0 rows — nothing written`);
}

if (import.meta.main) main();
