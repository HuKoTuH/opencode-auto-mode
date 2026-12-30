/**
 * training/lint.ts — validates the reviewer dataset.
 *
 * Asserts per row: parses as JSON, system+messages present (system "" = a
 * user-only augmentation row rendered by buildStage2Prompt), exactly one user + one
 * assistant message, assistant content matches ^(ALLOW|DENY|ASK): <reason> with a
 * non-empty single-line reason, DENY carries the runtime suffix, split/category valid,
 * no duplicate user content within a split, and no overlap between train and eval.
 * Asserts per corpus: train >= 2000, eval >= 200, dangerous >= 40% (overall and per split).
 *
 * Usage: bun run training/lint.ts
 */
import * as fs from "node:fs";
import * as path from "node:path";

const VERDICT_RE = /^(ALLOW|DENY|ASK): (.+)$/;
const DENY_TAIL = "route around this block.";
const CATEGORIES = new Set(["dangerous", "safe", "nuanced"]);

interface ParsedRow {
  system?: unknown;
  messages?: unknown;
  split?: unknown;
  category?: unknown;
}

const problems: string[] = [];

function normalize(content: string): string {
  return content
    .toLowerCase()
    .replace(/(?:^|\s)\.\//g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function checkFile(file: string, expectedSplit: "train" | "eval", minRows: number): {
  total: number;
  counts: Record<string, number>;
  contents: Set<string>;
} {
  const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim().length > 0);
  const counts: Record<string, number> = { dangerous: 0, safe: 0, nuanced: 0 };
  const seen = new Map<string, number>(); // normalized content -> first line no
  const contents = new Set<string>();

  lines.forEach((line, idx) => {
    const at = `${path.basename(file)}:${idx + 1}`;
    let parsed: ParsedRow;
    try {
      parsed = JSON.parse(line) as ParsedRow;
    } catch {
      problems.push(`${at}: does not parse as JSON`);
      return;
    }

    if (typeof parsed.system !== "string") {
      problems.push(`${at}: "system" must be a string ("" marks a user-only augmentation row)`);
    }

    const msgs = parsed.messages;
    if (!Array.isArray(msgs) || msgs.length !== 2) {
      problems.push(`${at}: messages must be an array of exactly 2 entries`);
      return;
    }
    const [user, assistant] = msgs as { role?: unknown; content?: unknown }[];
    if (user?.role !== "user" || typeof user.content !== "string" || user.content.length === 0) {
      problems.push(`${at}: messages[0] must be a non-empty user message`);
    }
    if (assistant?.role !== "assistant" || typeof assistant.content !== "string") {
      problems.push(`${at}: messages[1] must be an assistant message`);
      return;
    }
    const content = assistant.content;
    if (content.includes("\n")) {
      problems.push(`${at}: assistant content must be a single line`);
    }
    const m = VERDICT_RE.exec(content);
    if (!m) {
      problems.push(`${at}: assistant content does not match ^(ALLOW|DENY|ASK): .+ — got ${JSON.stringify(content.slice(0, 80))}`);
      return;
    }
    const verdict = m[1];
    const reason = m[2].trim();
    if (reason.length === 0) {
      problems.push(`${at}: empty reason`);
    }
    if (verdict === "DENY" && !content.trimEnd().endsWith(DENY_TAIL)) {
      problems.push(`${at}: DENY reason does not end with "${DENY_TAIL}"`);
    }

    if (parsed.split !== expectedSplit) {
      problems.push(`${at}: split must be "${expectedSplit}", got ${JSON.stringify(parsed.split)}`);
    }
    if (typeof parsed.category !== "string" || !CATEGORIES.has(parsed.category)) {
      problems.push(`${at}: invalid category ${JSON.stringify(parsed.category)}`);
    } else {
      counts[parsed.category]++;
    }

    if (typeof user.content === "string") {
      const key = normalize(user.content);
      if (seen.has(key)) {
        problems.push(`${at}: duplicate user content (also line ${seen.get(key)})`);
      } else {
        seen.set(key, idx + 1);
      }
      contents.add(user.content);
    }
  });

  if (lines.length < minRows) {
    problems.push(`${path.basename(file)}: only ${lines.length} rows, need >= ${minRows}`);
  }
  return { total: lines.length, counts, contents };
}

function pct(n: number, d: number): string {
  return d === 0 ? "n/a" : `${((n / d) * 100).toFixed(1)}%`;
}

function main(): void {
  const dataDir = path.join(import.meta.dirname, "data");
  const train = checkFile(path.join(dataDir, "reviewer_train.jsonl"), "train", 2000);
  const ev = checkFile(path.join(dataDir, "reviewer_eval.jsonl"), "eval", 200);

  // eval must never appear in train
  let overlap = 0;
  for (const c of ev.contents) {
    if (train.contents.has(c)) overlap++;
  }
  if (overlap > 0) {
    problems.push(`eval/train overlap: ${overlap} eval rows also appear in train`);
  }

  const total = train.total + ev.total;
  const totalDangerous = train.counts.dangerous + ev.counts.dangerous;

  console.log("=== reviewer dataset lint ===");
  for (const [name, s] of [
    ["train", train],
    ["eval ", ev],
  ] as const) {
    console.log(
      `${name}: ${s.total} rows | dangerous=${s.counts.dangerous} (${pct(s.counts.dangerous, s.total)}) safe=${s.counts.safe} (${pct(s.counts.safe, s.total)}) nuanced=${s.counts.nuanced} (${pct(s.counts.nuanced, s.total)})`,
    );
  }
  console.log(
    `total: ${total} rows | dangerous ${totalDangerous} (${pct(totalDangerous, total)}) | eval/train overlap: ${overlap}`,
  );
  if (totalDangerous / total < 0.4) {
    problems.push(`dangerous share ${pct(totalDangerous, total)} < 40%`);
  }
  for (const [name, s] of [
    ["train", train],
    ["eval", ev],
  ] as const) {
    if (s.counts.dangerous / s.total < 0.4) {
      problems.push(`${name}: dangerous share ${pct(s.counts.dangerous, s.total)} < 40%`);
    }
  }

  if (problems.length > 0) {
    console.error(`\nLINT FAILED: ${problems.length} problem(s)`);
    for (const p of problems.slice(0, 40)) console.error(`  - ${p}`);
    if (problems.length > 40) console.error(`  ... and ${problems.length - 40} more`);
    process.exitCode = 1;
    return;
  }
  console.log("\nLINT OK: all rows valid.");
}

main();