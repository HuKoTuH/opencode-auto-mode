/**
 * src/decisions.ts — the durable decision log (Phase 5 of the training plan).
 *
 * src/state.ts caches ~10 min of decisions for the TUI badge and the denial
 * backstop. That cache dies with the session; the next fine-tune needs the
 * REAL allow/deny/ask distribution, so every finalized reviewer verdict is
 * also appended here, one JSON line per decision, across sessions.
 *
 * Storage convention matches logger.ts / state.ts: a runtime file under the
 * OS temp dir, OUTSIDE the plugin root — the config watcher reloads the
 * plugin on writes inside the watched dirs, and a per-review write at the
 * plugin root meant reload -> dispose -> llama-server killed -> respawn on
 * the next review. NOT in the global config and NOT in the 10-min cache.
 * The log is append-only; the cap below keeps it bounded — when the
 * file grows past DECISIONS_MAX_BYTES (or DECISIONS_MAX_ENTRIES at
 * compaction), the oldest lines are dropped. Write failures are non-fatal:
 * a decision must never crash the review because the log would not write.
 *
 * Step 4 (hybrid plan) made the log an AUDIT trail: every row carries a
 * ruleId + an explain trace (src/audit.ts), secret/credential VALUES are
 * redacted before serialization (appendDecision is the single write choke
 * point), and the row's projectDir is persisted so harvest re-renders
 * faithfully. Rows stay open objects (index signature) — future fields pass
 * through untouched and readers ignore what they do not know.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { redactRow, type ExplainTrace } from "./audit.js";

export type Verdict = "ALLOW" | "DENY" | "ASK";

export interface PersistedDecision {
  /** ISO timestamp of the decision. */
  ts: string;
  sessionId: string;
  /** Permission action: shell / edit / read / task / … */
  action: string;
  /** The command / paths the action targets. */
  resources: string[];
  verdict: Verdict;
  reason: string;
  /** Who rendered the verdict: "<provider>/<model>" or "engine:<presetId>". */
  reviewer: string;
  /** Session mode at decision time: "auto" or "read-only". */
  mode: string;
  /**
   * Step 4 (hybrid plan): which rule fired — "catastrophic.*" (floor),
   * "secret.*" (guard), "tier.*" (auto-deny pattern) or "llm:<verdict>"
   * (the reviewer's own verdict). Every row carries one.
   */
  ruleId?: string;
  /** Step 4: the explain trace — the structural "why" (src/audit.ts). */
  explain?: ExplainTrace;
  /** Step 4: the session's project directory — audit metadata; harvest re-renders with it when present. */
  projectDir?: string;
  [key: string]: unknown;
}

// Same convention as logger.ts / state.ts: under the OS temp dir, outside the
// watched plugin root — a write there reloads the plugin (dispose stops
// llama-server), so a per-review write must not sit in the watched dir.
export const DECISIONS_FILE = path.join(os.tmpdir(), "opencode-auto-mode", "decisions.jsonl");

/** Cap: the log is rewritten (oldest lines dropped) once it exceeds this size. */
export const DECISIONS_MAX_BYTES = 5 * 1024 * 1024;
/** Cap: enforced at compaction — at most this many entries are kept. */
export const DECISIONS_MAX_ENTRIES = 20_000;

/**
 * Append one decision as a JSON line (append + flush, append-only).
 * Secret/credential VALUES are redacted first (src/audit.ts redactRow) —
 * this is the single write choke point, so every writer benefits.
 * Returns false when the write failed (reported on stderr) — never throws,
 * so a decision survives an unwritable log.
 */
export function appendDecision(row: PersistedDecision, opts: { file?: string } = {}): boolean {
  const file = opts.file ?? DECISIONS_FILE;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(redactRow(row)) + "\n");
    enforceCap(file);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`decisions: append failed (${msg}) — decision not logged`);
    return false;
  }
}

/** Parse the log; malformed lines are skipped, a missing file yields []. */
export function readDecisionLog(file: string = DECISIONS_FILE): PersistedDecision[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: PersistedDecision[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null) out.push(parsed as PersistedDecision);
    } catch {
      // skip the malformed line
    }
  }
  return out;
}

/**
 * Drop oldest lines until the file fits maxEntries and maxBytes; returns the
 * number of kept entries. A single line larger than maxBytes drops everything
 * (documented: oldest-first, no partial lines).
 */
export function compactDecisionLog(file: string, maxBytes: number, maxEntries: number): number {
  let lines: string[];
  try {
    lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim().length > 0);
  } catch {
    return 0;
  }
  const sizeOf = (l: string) => Buffer.byteLength(l) + 1; // + newline
  let bytes = lines.reduce((sum, l) => sum + sizeOf(l), 0);
  let start = 0;
  while (start < lines.length && (lines.length - start > maxEntries || bytes > maxBytes)) {
    bytes -= sizeOf(lines[start]);
    start++;
  }
  const kept = lines.slice(start);
  fs.writeFileSync(file, kept.length > 0 ? kept.join("\n") + "\n" : "");
  return kept.length;
}

function enforceCap(file: string): void {
  try {
    if (fs.statSync(file).size > DECISIONS_MAX_BYTES) {
      compactDecisionLog(file, DECISIONS_MAX_BYTES, DECISIONS_MAX_ENTRIES);
    }
  } catch {
    // compaction is best effort — the append already succeeded
  }
}
