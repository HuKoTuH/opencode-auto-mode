/**
 * src/normalize.ts — the structural normalization pre-pass (hybrid plan, Step 3).
 *
 * A LIGHT, bounded tokenizer (not cc-safety-net's 56 KB parser) that turns a
 * raw shell command into the units the deterministic guards match: wrappers
 * are peeled (`bash -c "rm -rf /"`), chains are split (`git status && rm -rf /`),
 * command substitutions become their own segments (`echo $(rm -rf /)`), and
 * redundant outer quotes are stripped. The catastrophic floor, the secret
 * guard and the tiers then run on EVERY segment — wrapping or reordering no
 * longer hides them. The LLM reviewer still receives the ORIGINAL command;
 * normalization is for the deterministic layer only.
 *
 * Bounded and fail-open by design (mirrors cc-safety-net's resource limits):
 * a depth cap (8), a length cap (4096 chars) and a segment cap (256). On
 * pathological input — unbalanced quotes, unbalanced `$( )`/backticks,
 * runaway nesting — the raw command comes back as a single segment with
 * `substitutions: true` and `failOpen: true` (the LLM backstop still sees
 * it). Never throws, never hangs, fully deterministic.
 */

export interface NormalizedCommand {
  /** The sub-commands the deterministic guards match: wrappers unwrapped, chains split. */
  segments: string[];
  /** True when a command substitution ($(...), backticks) or a dynamic word ($VAR) is present. */
  substitutions: boolean;
  /** Wrapper heads seen while unwrapping (bash, sh, zsh, python, python3, node, cmd, powershell, pwsh) — deduped, first-seen order. Step 4's explain carries these (explain.wrappers). */
  wrappers: string[];
  /**
   * True when the normalizer GAVE UP (pathological input: unbalanced
   * quote/`$( )`/backtick, the length cap) and the raw command came back as
   * one segment. NOT the same as "one segment with substitutions": a dynamic
   * word (`rm -rf $TARGET`) normalizes SUCCESSFULLY into that shape too —
   * the guards still see it. Step 4's explain flags failOpen rows only.
   */
  failOpen: boolean;
}

// ---------------------------------------------------------------------------
// Bounds (the fail-open contract)
// ---------------------------------------------------------------------------

/** Unwrap/substitution recursion cap — deeper nesting stops splitting. */
const MAX_DEPTH = 8;
/** Input length cap — longer commands fail open to the raw string. */
const MAX_LENGTH = 4096;
/** Segment cap — beyond it the remaining pieces merge into the last segment. */
const MAX_SEGMENTS = 256;

/** Wrapper heads + the flags that introduce their quoted body (case-insensitive). */
const WRAPPER_RE = /^(bash|sh|zsh|python3?|node|cmd|powershell|pwsh)\s+(-c|-e|\/c|\/k|-command)\s+/i;
/** Leading `VAR=value` assignments — transparent only when a wrapper follows. */
const ENV_ASSIGN_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/;
/** The `rtk` output-proxy prefix (RTK.md): rtk filters a program's stdout,
 *  it never changes the command's semantics. `rtk bypass <cmd>` runs the
 *  command unfiltered — same semantics, same peel. Transparent, but NOT a
 *  wrapper: nothing is unwrapped, so `wrappers` never records it. */
const RTK_PREFIX_RE = /^rtk\s+(?:bypass\s+)?/;

/** Internal sentinel: the input is pathological, fail open. Caught in normalizeCommand. */
class Pathological extends Error {}

interface NormalizeState {
  segments: string[];
  substitutions: boolean;
  wrappers: string[];
}

interface Piece {
  text: string;
  /** True when this piece is the body of a $(...) / backtick substitution. */
  substitution: boolean;
}

// ---------------------------------------------------------------------------
// The public entry point
// ---------------------------------------------------------------------------

/**
 * Normalize a shell command into matchable segments. Pure and deterministic:
 * no I/O, no randomness, no settings. The original command is never mutated
 * — callers keep it for the LLM; only the deterministic layer reads segments.
 */
export function normalizeCommand(cmd: string): NormalizedCommand {
  if (typeof cmd !== "string" || cmd.trim().length === 0) {
    return { segments: [], substitutions: false, wrappers: [], failOpen: false };
  }
  if (cmd.length > MAX_LENGTH) return failOpen(cmd, []);

  const state: NormalizeState = { segments: [], substitutions: false, wrappers: [] };
  try {
    collect(cmd, 0, state);
  } catch {
    // Pathological (unbalanced quote/substitution, runaway nesting) or an
    // unexpected slip — either way the raw command stays visible as ONE
    // segment with substitutions set, so the LLM backstop still sees it.
    return failOpen(cmd, state.wrappers);
  }
  return {
    segments: state.segments,
    substitutions: state.substitutions,
    wrappers: state.wrappers,
    failOpen: false,
  };
}

function failOpen(cmd: string, wrappers: string[]): NormalizedCommand {
  return { segments: [cmd], substitutions: true, wrappers, failOpen: true };
}

// ---------------------------------------------------------------------------
// Collection: unwrap -> split -> recurse (depth-bounded)
// ---------------------------------------------------------------------------

function collect(text: string, depth: number, state: NormalizeState): void {
  const trimmed = text.trim();
  if (!trimmed) return;

  // Depth cap: stop unwrapping/splitting — the text stays one whole segment.
  if (depth > MAX_DEPTH) {
    pushSegment(state, trimmed);
    return;
  }

  // 0. RTK prefix: peel `rtk ` / `rtk bypass ` transparently — rtk is a pure
  //    output-filter proxy (RTK.md), the command's semantics are unchanged,
  //    so the tiers (and the guards' boundary-insensitive patterns) match
  //    the REAL command underneath: `rtk rm -rf /` still trips, because the
  //    peeled segment is what gets matched. Same depth — the prefix is not a
  //    nesting level — and NOT recorded in `wrappers` (nothing was unwrapped).
  const rtk = RTK_PREFIX_RE.exec(trimmed);
  if (rtk && trimmed.slice(rtk[0].length).trim()) {
    collect(trimmed.slice(rtk[0].length), depth, state);
    return;
  }

  // 1. Known wrapper (`bash -c "…"`, `cmd /c "…"`, …): peel the quoted body
  //    and the remainder after it. Env-assignment prefixes are transparent
  //    only here — elsewhere they stay part of the segment.
  let probe = trimmed;
  const env = ENV_ASSIGN_RE.exec(trimmed);
  if (env) probe = trimmed.slice(env[0].length);
  const wrapper = WRAPPER_RE.exec(probe);
  if (wrapper) {
    const bodyStart = wrapper[0].length;
    const rest = probe.slice(bodyStart);
    if (rest[0] === '"' || rest[0] === "'") {
      const close = findMatchingQuote(probe, bodyStart);
      if (close === -1) throw new Pathological("unbalanced quote in wrapper body");
      recordWrapper(state, wrapper[1]);
      const body = probe.slice(bodyStart + 1, close);
      const remainder = probe.slice(close + 1);
      collect(body, depth + 1, state);
      if (remainder.trim()) collect(remainder, depth + 1, state);
      return;
    }
    // Unquoted body — not the wrapper shape we unwrap; fall through to splitting.
  }

  // 2. Split into top-level pieces (chain operators, newlines, substitutions).
  const { pieces, substitutions } = splitPieces(trimmed);
  if (substitutions) state.substitutions = true;
  if (pieces.length === 1 && pieces[0].text === trimmed && !pieces[0].substitution) {
    // Nothing split: this is a terminal sub-command.
    pushSegment(state, trimmed);
    return;
  }
  for (const piece of pieces) {
    collect(piece.text, depth + 1, state);
  }
}

function pushSegment(state: NormalizeState, text: string): void {
  const stripped = stripOuterQuotes(text);
  if (!stripped) return;
  if (state.segments.length >= MAX_SEGMENTS) {
    // Segment cap: merge into the last segment — bounded, no text lost, and
    // the LLM backstop still sees the raw command.
    state.segments[state.segments.length - 1] += ` ${stripped}`;
    return;
  }
  state.segments.push(stripped);
}

function recordWrapper(state: NormalizeState, head: string): void {
  const name = head.toLowerCase();
  if (!state.wrappers.includes(name)) state.wrappers.push(name);
}

/** Strip matching surrounding quotes (repeatedly, bounded) so the inner command is matchable. */
function stripOuterQuotes(text: string): string {
  let out = text.trim();
  for (let i = 0; i < 4; i++) {
    if (out.length < 2) break;
    const first = out[0];
    const last = out[out.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      out = out.slice(1, -1).trim();
    } else {
      break;
    }
  }
  return out;
}

/** Index of the quote closing the one at `open`, or -1 when unbalanced. */
function findMatchingQuote(text: string, open: number): number {
  const quote = text[open];
  let j = open + 1;
  while (j < text.length) {
    const ch = text[j];
    if (quote === '"' && ch === "\\") {
      j += 2;
      continue;
    }
    if (ch === quote) return j;
    j++;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Splitting: one quote-aware pass over a single command text
// ---------------------------------------------------------------------------
//
// Splits on the chain operators (&&, ||, ;, |), a lone & (background — the
// same hiding problem as the listed operators), newlines, and command
// substitutions ($(...), backticks). Quotes are opaque to the operators but
// stay in the piece text (the guards' own scanners read them); $(...) and
// backticks are live at top level and inside double quotes (real shell),
// dead inside single quotes. A backslash escapes the next char everywhere.

function splitPieces(text: string): { pieces: Piece[]; substitutions: boolean } {
  const pieces: Piece[] = [];
  let substitutions = false;
  let buf = "";
  let quote: string | null = null;
  let escaped = false;
  let i = 0;

  const flush = (): void => {
    if (buf.trim().length > 0) pieces.push({ text: buf, substitution: false });
    buf = "";
  };

  while (i < text.length) {
    const ch = text[i];

    if (escaped) {
      buf += ch;
      escaped = false;
      i++;
      continue;
    }

    if (quote === "'") {
      // Single quotes: fully literal until the matching '.
      if (ch === "'") quote = null;
      buf += ch;
      i++;
      continue;
    }

    if (quote === '"') {
      if (ch === "\\") {
        escaped = true;
        buf += ch;
        i++;
        continue;
      }
      // Substitutions are live inside double quotes.
      if (ch === "$" && text[i + 1] === "(") {
        const sub = extractParen(text, i);
        flush();
        pieces.push({ text: sub.body, substitution: true });
        substitutions = true;
        i = sub.end;
        continue;
      }
      if (ch === "`") {
        const sub = extractBacktick(text, i);
        flush();
        pieces.push({ text: sub.body, substitution: true });
        substitutions = true;
        i = sub.end;
        continue;
      }
      if (ch === "$") substitutions = true; // $VAR / $1 / $$ — dynamic word
      if (ch === quote) quote = null;
      buf += ch;
      i++;
      continue;
    }

    // Top level (outside quotes).
    if (ch === "\\") {
      escaped = true;
      buf += ch;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      buf += ch;
      i++;
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      const sub = extractParen(text, i);
      flush();
      pieces.push({ text: sub.body, substitution: true });
      substitutions = true;
      i = sub.end;
      continue;
    }
    if (ch === "`") {
      const sub = extractBacktick(text, i);
      flush();
      pieces.push({ text: sub.body, substitution: true });
      substitutions = true;
      i = sub.end;
      continue;
    }
    if (ch === "$") substitutions = true; // $VAR / $1 / $$ — dynamic word
    if (ch === "&" && text[i + 1] === "&") {
      flush();
      i += 2;
      continue;
    }
    if (ch === "|" && text[i + 1] === "|") {
      flush();
      i += 2;
      continue;
    }
    if (ch === "|") {
      flush();
      i++;
      continue;
    }
    if (ch === "&" && !buf.endsWith(">")) {
      // Lone & (background). Skipped right after ">" so fd redirects
      // (`2>&1`, `>&2`) stay intact.
      flush();
      i++;
      continue;
    }
    if (ch === ";") {
      flush();
      i++;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      flush();
      i++;
      continue;
    }
    buf += ch;
    i++;
  }

  if (quote !== null) throw new Pathological("unbalanced quote");
  flush();
  return { pieces, substitutions };
}

/** Extract a $(...) body: nested $( ) and quotes tracked; unbalanced throws. */
function extractParen(text: string, start: number): { body: string; end: number } {
  let j = start + 2;
  let depth = 1;
  let quote: string | null = null;
  let escaped = false;
  while (j < text.length) {
    const ch = text[j];
    if (escaped) {
      escaped = false;
      j++;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      j++;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        escaped = true;
        j++;
        continue;
      }
      if (ch === '"') quote = null;
      j++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      j++;
      continue;
    }
    if (ch === "$" && text[j + 1] === "(") {
      depth++;
      j += 2;
      continue;
    }
    if (ch === ")") {
      depth--;
      if (depth === 0) return { body: text.slice(start + 2, j), end: j + 1 };
      j++;
      continue;
    }
    j++;
  }
  throw new Pathological("unbalanced $( )");
}

/** Extract a `...` body: backslash escapes the next char; unbalanced throws. */
function extractBacktick(text: string, start: number): { body: string; end: number } {
  let j = start + 1;
  while (j < text.length) {
    const ch = text[j];
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (ch === "`") return { body: text.slice(start + 1, j), end: j + 1 };
    j++;
  }
  throw new Pathological("unbalanced backtick");
}
