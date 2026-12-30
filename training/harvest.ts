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
 * Output is a SEPARATE file — training/data/harvested.jsonl — because the
 * next tune merges synthetic + harvested; reviewer_train.jsonl is untouched.
 *
 * Usage: bun run training/harvest.ts [--in <decisions.jsonl>] [--out training/data/harvested.jsonl]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { DECISIONS_FILE, readDecisionLog, type PersistedDecision } from "../src/decisions.js";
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

/**
 * Map persisted decisions to sharegpt rows. Rows missing a verdict, action,
 * or reason are skipped (counted); near-identical requests dedupe on the
 * normalized user content, first occurrence wins.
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
    const reason = typeof e.reason === "string" ? e.reason.trim() : "";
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
  in: string;
  out: string;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    in: DECISIONS_FILE,
    out: path.join(import.meta.dirname, "data", "harvested.jsonl"),
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--in" && argv[i + 1]) opts.in = argv[++i];
    else if (argv[i] === "--out" && argv[i + 1]) opts.out = argv[++i];
  }
  return opts;
}

export function main(argv: string[] = process.argv.slice(2)): void {
  const opts = parseArgs(argv);
  const entries = readDecisionLog(opts.in);
  if (entries.length === 0) {
    console.log(`harvest: no decisions in ${opts.in} — nothing to harvest yet (run reviews first).`);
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
    `harvest: ${entries.length} decisions -> ${rows.length} rows (${dupes} duplicates dropped, ${skipped} malformed skipped)`,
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
