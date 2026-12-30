/**
 * src/audit.ts — the audit/explain layer (hybrid plan, Step 4).
 *
 * Two pure helpers the durable decision log (src/decisions.ts, Phase 5) needs
 * to be an AUDIT trail, not just a record of verdicts:
 *
 * - REDACTION: every row is redacted BEFORE serialization — appendDecision is
 *   the single write choke point, so every writer benefits. Recognized
 *   secret/credential VALUES are masked (prefixed API keys, KEY=value secrets,
 *   URL userinfo passwords, Bearer tokens, long opaque tokens); secret PATHS
 *   (`.env`, `~/.ssh/id_rsa`) stay visible — a path is not a secret. Bounded
 *   flat regexes, best-effort by design (cc-safety-net: "an unrecognized
 *   credential form is an ordinary bug, not a vulnerability").
 * - EXPLAIN: every row carries an explain trace — WHICH rule fired, WHICH
 *   normalized segment tripped it (segment + index + total), what wrappers
 *   were peeled, whether substitutions were present. That is the structural
 *   "why" Step 3's normalizer makes available ("denied inside wrapper bash,
 *   segment 2 of 3"). Fail-open rows (one raw segment with substitutions,
 *   LLM-decided) are FLAGGED, so harvest can see the deterministic layer
 *   gave up and the LLM decided alone.
 *
 * Both are pure: no I/O, no settings, no randomness. Retention/cap logic
 * (append-only log, oldest-first compaction) lives in decisions.ts.
 */
import type { NormalizedCommand } from "./normalize.js";
import type { PersistedDecision } from "./decisions.js";

// ---------------------------------------------------------------------------
// Redaction (defense-in-depth at the write choke point)
// ---------------------------------------------------------------------------

/** The mask every recognized secret value is replaced with. */
const MASK = "[redacted]";

/**
 * Recognized credential FORMS, most-specific-first (order matters):
 *
 * 1. Prefixed API keys — keep the prefix (it says WHICH service), mask the
 *    tail: sk-…, ghp_…, xoxb-… (separator form) and AKIA…, AIza… (vendor
 *    form, no separator).
 * 2. Bearer tokens — "Authorization: Bearer <token>".
 * 3. URL userinfo passwords — scheme://user:password@host.
 * 4. KEY=value / KEY: value where the KEY NAMES a secret (token, password,
 *    secret, api key, access key, credential…). The key name stays; the
 *    value masks. (A bare "auth" is deliberately absent: "Authorization:"
 *    is a header word, not a secret name — Bearer stays visible.)
 * 5. Long opaque tokens — 32+ word chars that contain a digit AND an
 *    uppercase letter (a 32+ char lowercase word or a git SHA survives).
 *
 * Bounded flat scans; nothing recursive, nothing unbounded.
 */
const PREFIXED_KEY_RE = /\b(sk|pk|rk|ghp|gho|ghs|ghr|github_pat|xox[baprs])([-_])[A-Za-z0-9_-]{8,}\b/g;
/** 4-char vendor prefixes whose keys carry NO separator: AKIA… (AWS), AIza… (Google). */
const VENDOR_PREFIX_KEY_RE = /\b(AKIA|AIza)[A-Za-z0-9]{16,}\b/g;
const BEARER_RE = /\b(bearer\s+)[A-Za-z0-9._~+/-]{16,}={0,2}/gi;
const URL_PASSWORD_RE = /(:\/\/[^:/\s]+:)([^@\s]+)(@)/g;
const NAMED_SECRET_RE = /\b([A-Za-z0-9_.-]*(?:secret|token|pass(?:word|wd|phrase)?|api[-_]?key|access[-_]?key|credential)[A-Za-z0-9_.-]*\s*[:=]\s*)([^\s,;"']+)/gi;
const OPAQUE_TOKEN_RE = /\b[A-Za-z0-9+]{32,}={0,2}(?![A-Za-z0-9+/])/g;

/**
 * Mask recognized secret/credential VALUES in one string. Pure and bounded:
 * structure around a value (key names, prefixes, quotes, paths) stays, so the
 * row still reads as an audit record. Unrecognized forms pass through —
 * defense-in-depth, not a parser.
 */
export function redact(text: string): string {
  if (typeof text !== "string" || text.length === 0) return text;
  let out = text.replace(PREFIXED_KEY_RE, `$1$2${MASK}`);
  out = out.replace(VENDOR_PREFIX_KEY_RE, `$1${MASK}`);
  out = out.replace(BEARER_RE, `$1${MASK}`);
  out = out.replace(URL_PASSWORD_RE, `$1${MASK}$3`);
  out = out.replace(NAMED_SECRET_RE, `$1${MASK}`);
  out = out.replace(OPAQUE_TOKEN_RE, (m) => (/\d/.test(m) && /[A-Z]/.test(m) ? MASK : m));
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Redact one row for serialization: secret/credential VALUES inside
 * `resources`, `reason` and the explain trace's strings (`segment`, `facts`)
 * are masked. Structural fields (ts, sessionId, ruleId, reviewer, mode,
 * verdict, projectDir) pass through untouched; unknown fields are preserved.
 * Pure — the input row is not mutated.
 */
export function redactRow(row: PersistedDecision): PersistedDecision {
  const out: PersistedDecision = { ...row };
  if (Array.isArray(out.resources)) {
    out.resources = out.resources.map((r) => (typeof r === "string" ? redact(r) : r));
  }
  if (typeof out.reason === "string") out.reason = redact(out.reason);
  const explain = out.explain;
  if (explain !== undefined && explain !== null && typeof explain === "object" && !Array.isArray(explain)) {
    const safe: ExplainTrace = { ...explain };
    if (typeof safe.segment === "string") safe.segment = redact(safe.segment);
    if (Array.isArray(safe.facts)) safe.facts = safe.facts.map((f) => redact(f));
    out.explain = safe;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Explain trace (the structural "why" of a decision row)
// ---------------------------------------------------------------------------

export interface ExplainTrace {
  /** The rule that fired — the same value as the row's ruleId. */
  rule: string;
  /** The normalized segment that tripped the rule, when a guard fired on one. */
  segment?: string;
  /** 0-based index of `segment` among the command's normalized segments. */
  segmentIndex?: number;
  /** How many segments the normalizer produced for the command. */
  totalSegments?: number;
  /** Wrapper heads peeled on the way (bash, sh, …) — absent when none. */
  wrappers?: string[];
  /** True when a command substitution / dynamic word was present. */
  substitutions?: boolean;
  /** Free-form audit facts (today: the fail-open flag). */
  facts?: string[];
}

/**
 * The fail-open flag: the normalizer reported giving up (src/normalize.ts
 * `failOpen` — pathological input, the raw command as one segment), so the
 * deterministic layer saw only the raw command — on an LLM-decided row that
 * means the LLM decided ALONE. Guard rows on the same shape still decided
 * deterministically (their explain fields tell that story), so the fact is
 * only attached to llm:* rows.
 */
export const FAIL_OPEN_FACT = "normalizer fail-open — LLM decided alone";

/**
 * Build the explain trace for one decision row. Pure: the rule + the guard's
 * segment (when one tripped) + the normalization facts (re-derived by the
 * caller from the same bounded tokenizer the guards use — same input, same
 * output). Shell rows always carry substitutions/totalSegments when the
 * normalizer produced segments; guard rows carry the tripped segment's index.
 */
export function buildExplain(opts: {
  rule: string;
  /** The segment the guard tripped on + its index (guards report these). */
  segment?: string;
  segmentIndex?: number;
  /** Normalization facts for the request's command (shell actions only). */
  normalization?: NormalizedCommand;
  /** True when the LLM rendered the verdict (enables the fail-open flag). */
  llmDecided?: boolean;
}): ExplainTrace {
  const explain: ExplainTrace = { rule: opts.rule };
  if (opts.segment !== undefined) {
    explain.segment = opts.segment;
    explain.segmentIndex = opts.segmentIndex ?? 0;
  }
  const norm = opts.normalization;
  if (norm) {
    if (norm.wrappers.length > 0) explain.wrappers = [...norm.wrappers];
    explain.substitutions = norm.substitutions;
    if (norm.segments.length > 0) explain.totalSegments = norm.segments.length;
    // Fail-open flag: the normalizer itself reports giving up (pathological
    // input → one raw segment). The single-segment + substitutions SHAPE is
    // NOT the signal — a dynamic word (`rm -rf $TARGET`) normalizes
    // successfully into that shape too. LLM rows always carry a facts array
    // (empty when the normalizer kept up), which is what lets isFailOpen
    // tell them from legacy rows.
    if (opts.llmDecided) {
      explain.facts = norm.failOpen ? [FAIL_OPEN_FACT] : [];
    }
  }
  return explain;
}

/**
 * True when the row's explain trace marks a fail-open decision. Rows written
 * by Step 4+ always carry a facts array on llm rows — the explicit fact is
 * the only signal there (an empty array means the normalizer kept up).
 * LEGACY rows (no facts field) keep the structural shape check
 * (substitutions on a single raw segment) — the best available signal from
 * before the normalizer reported its own state.
 */
export function isFailOpen(explain: unknown): boolean {
  if (!isPlainObject(explain)) return false;
  if (Array.isArray(explain.facts)) return (explain.facts as unknown[]).includes(FAIL_OPEN_FACT);
  return explain.substitutions === true && explain.totalSegments === 1;
}