/**
 * src/shell-text.ts — the text scanning the deterministic guards do on top
 * of the Step 3 normalizer (hybrid plan, PR #8 review fix).
 *
 * src/normalize.ts owns tokenization (segments, wrappers, substitutions);
 * these four helpers own the flat text scans the catastrophic floor and the
 * secret guard share — previously duplicated verbatim in both files, now
 * one copy. Pure string logic, platform-agnostic, bounded: no I/O, no
 * settings, no randomness.
 */
import { normalizeCommand } from "./normalize.js";

/** Unify separators and drop a trailing slash, so compares are shape-insensitive. */
export function normalizePath(target: string): string {
  const t = target.replace(/\\/g, "/");
  return t.length > 1 ? t.replace(/\/+$/, "") : t;
}

/** Strip one layer of matching surrounding quotes. */
export function stripQuotes(raw: string): string {
  if (raw.length >= 2) {
    const first = raw[0];
    const last = raw[raw.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return raw.slice(1, -1);
  }
  return raw;
}

/**
 * Sub-commands of a command — the Step 3 normalizer (src/normalize.ts) is
 * the ONE split path both guards share: wrappers peeled, chains and
 * substitutions split, outer quotes stripped, bounded + fail-open.
 */
export function segmentsOf(command: string): string[] {
  return normalizeCommand(command).segments;
}

/** Redirect targets: `> file`, `>> file`, quoted forms. `2>&1`-style fd redirects are skipped. */
export function redirectTargets(command: string): string[] {
  const out: string[] = [];
  const re = />>?\s*("[^"]*"|'[^']*'|[^\s;&|<>]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(command)) !== null && out.length < 50) {
    out.push(stripQuotes(match[1]));
  }
  return out;
}
