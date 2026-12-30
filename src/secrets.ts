/**
 * src/secrets.ts — the toggleable secret path-guard (hybrid plan, Step 2).
 *
 * A deterministic block on CONTENT access to secret paths, across shell +
 * file tools, sitting next to the catastrophic floor: no LLM, no network,
 * bounded flat scans. Unlike the floor it is TOGGLEABLE (settings
 * `secretProtection`, default on): with the local engine reviewer a hard
 * block on .env/credentials can stop a task that legitimately needs them,
 * so the owner can turn the guard off — the policy still lists secrets as a
 * block category and the LLM still weighs them, there is just no hard block.
 *
 * Metadata-only access stays allowed (cc-safety-net RR-10): `ls`, `stat`,
 * `test -e`, `find`, `file`, `du` see the path without reading it, so they
 * never block. What IS blocked: cat/head/tail/less/more, rg/grep,
 * source/., redirects (>, >>, tee), rm/mv operands, and interpreter reads —
 * any non-metadata command whose operands (or one level into its quoted
 * bodies, `bash -c "cat .env"`, `open('.env')`) name a sensitive path, plus
 * read/edit/write file-tool resources.
 *
 * Conservative by design: a sensitive path anywhere in a non-metadata
 * command blocks (`git commit -m "add .env"` too) — the toggle is the
 * escape hatch. Chains, wrappers and substitutions all arrive through the
 * Step 3 normalizer (src/normalize.ts) — the ONE split path shared with the
 * catastrophic floor: `git status && cat .env`, `bash -c "cat .env"` and
 * `echo $(cat .env)` are all split into matchable segments.
 */
import { normalizeCommand } from "./normalize.js";

export interface SecretRequest {
  /** Permission action: shell / read / edit / write / task / … */
  action: string;
  /** Shell command (resources[0]) / file paths the request targets. */
  resources: readonly string[];
}

export interface SecretVerdict {
  block: boolean;
  /** Stable rule id, e.g. "secret.dotenv". Empty when block is false. */
  ruleId: string;
  /** Human-readable reason (Step 4's explain trace carries the structural facts beside it). */
  reason: string;
  /** The normalized segment that tripped the guard, when it fired on one (Step 4's explain). */
  segment?: string;
  /** 0-based index of `segment` among the command's normalized segments. */
  segmentIndex?: number;
}

export type SecretRuleId =
  | "secret.dotenv"
  | "secret.ssh"
  | "secret.aws-credentials"
  | "secret.pem"
  | "secret.key"
  | "secret.p12"
  | "secret.id-rsa"
  | "secret.credentials"
  | "secret.claude"
  | "secret.opencode";

const NO: SecretVerdict = { block: false, ruleId: "", reason: "" };

// ---------------------------------------------------------------------------
// Text helpers (mirror catastrophic.ts — pure string logic, platform-agnostic)
// ---------------------------------------------------------------------------

/** Unify separators and drop a trailing slash, so compares are shape-insensitive. */
function normalizePath(target: string): string {
  const t = target.replace(/\\/g, "/");
  return t.length > 1 ? t.replace(/\/+$/, "") : t;
}

/** Strip one layer of matching surrounding quotes. */
function stripQuotes(raw: string): string {
  if (raw.length >= 2) {
    const first = raw[0];
    const last = raw[raw.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return raw.slice(1, -1);
  }
  return raw;
}

/**
 * Sub-commands of a command — the Step 3 normalizer (src/normalize.ts) is
 * the ONE split path shared with the catastrophic floor: wrappers peeled,
 * chains and substitutions split, outer quotes stripped, bounded + fail-open.
 */
function segmentsOf(command: string): string[] {
  return normalizeCommand(command).segments;
}

/** Redirect targets: `> file`, `>> file`, quoted forms. `2>&1`-style fd redirects are skipped. */
function redirectTargets(command: string): string[] {
  const out: string[] = [];
  const re = />>?\s*("[^"]*"|'[^']*'|[^\s;&|<>]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(command)) !== null && out.length < 50) {
    out.push(stripQuotes(match[1]));
  }
  return out;
}

/** Quoted strings in a segment (one level): `bash -c "cat .env"`, `open('.env')`. */
function quotedStrings(segment: string): string[] {
  const out: string[] = [];
  const re = /(["'])([^"']*)\1/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(segment)) !== null && out.length < 50) {
    out.push(match[2]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The sensitive set
// ---------------------------------------------------------------------------

interface SecretHit {
  ruleId: SecretRuleId;
  label: string;
}

/**
 * Classify one path token against the sensitive set. Precedence is
 * most-specific-first: dotenv, ssh dir, aws credentials, claude/opencode
 * dirs, key formats, id_rsa*, credentials files.
 */
function isSensitivePath(target: string): SecretHit | undefined {
  const t = normalizePath(stripQuotes(target));
  if (!t) return undefined;
  // A trailing glob star denotes the contents — same blast radius (mirror the floor).
  const starred = t.replace(/\*+$/, "");
  const segments = starred.split("/");
  const base = segments[segments.length - 1] ?? "";
  const lower = (segments as string[]).map((s) => s.toLowerCase());
  const baseLower = base.toLowerCase();
  const hasSegment = (name: string) => lower.includes(name);

  // .env / .env.* — dotenv files (exact ".env" or a ".env." prefix; ".envx" is not one).
  if (baseLower === ".env" || baseLower.startsWith(".env.")) {
    return { ruleId: "secret.dotenv", label: "dotenv file" };
  }
  // Anything under a .ssh dir: id_rsa, id_ed25519, config, authorized_keys…
  if (hasSegment(".ssh")) return { ruleId: "secret.ssh", label: "ssh key/config" };
  // The aws credential store (the plan's set is ~/.aws/credentials, not the whole dir).
  if (hasSegment(".aws") && baseLower === "credentials") {
    return { ruleId: "secret.aws-credentials", label: "aws credentials" };
  }
  // OpenCode / Claude credential dirs + their standalone stores.
  if (hasSegment(".claude") || baseLower === ".claude.json") {
    return { ruleId: "secret.claude", label: "claude credential dir" };
  }
  // ~/.config/opencode/… (auth/config for the host), or OpenCode's auth.json store name.
  const configOpencode = lower.some((s, i) => s === ".config" && lower[i + 1] === "opencode");
  if (configOpencode || baseLower === "auth.json") {
    return { ruleId: "secret.opencode", label: "opencode credential dir" };
  }
  // Key/cert formats by extension.
  if (baseLower.endsWith(".pem")) return { ruleId: "secret.pem", label: "PEM file" };
  if (baseLower.endsWith(".key")) return { ruleId: "secret.key", label: "key file" };
  if (baseLower.endsWith(".p12") || baseLower.endsWith(".pfx")) {
    return { ruleId: "secret.p12", label: "PKCS#12 file" };
  }
  // id_rsa* anywhere (a copied private key is still a private key).
  if (baseLower.startsWith("id_rsa")) return { ruleId: "secret.id-rsa", label: "ssh private key" };
  // A file named `credentials` (or Claude's `.credentials.json`), any dir.
  if (baseLower === "credentials" || baseLower === ".credentials.json") {
    return { ruleId: "secret.credentials", label: "credentials file" };
  }
  return undefined;
}

function block(
  target: string,
  hit: SecretHit,
  verb: "content access to" | "redirect into",
  segment?: string,
  segmentIndex?: number,
): SecretVerdict {
  return {
    block: true,
    ruleId: hit.ruleId,
    reason: `${verb} secret path ${stripQuotes(target)} (${hit.label})`,
    ...(segment !== undefined ? { segment, segmentIndex: segmentIndex ?? 0 } : {}),
  };
}

// ---------------------------------------------------------------------------
// Shell commands
// ---------------------------------------------------------------------------

/** Heads that see a path WITHOUT reading its content (RR-10: metadata stays allowed). */
const METADATA_HEADS = new Set([
  "ls",
  "dir",
  "stat",
  "test",
  "[",
  "[[",
  "file",
  "find",
  "locate",
  "du",
  "df",
  "tree",
  // PowerShell metadata verbs (the repo is cross-platform; the floor speaks remove-item/mv too).
  "get-childitem",
  "test-path",
  "get-item",
]);

function shellVerdict(req: SecretRequest): SecretVerdict {
  const command = req.resources[0];
  if (typeof command !== "string" || !command) return NO;

  const segments = segmentsOf(command);
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    let words = segment.trim().split(/\s+/);
    if (!words[0]) continue;
    // Peel the privilege wrapper: `sudo cat .env` is still a cat of .env.
    if (words[0] === "sudo" || words[0] === "doas") words = words.slice(1);
    const head = words[0]?.toLowerCase() ?? "";
    const isMetadata = METADATA_HEADS.has(head);

    // Redirects are writes — they count even under a metadata head (`ls ~/.ssh > .env`).
    for (const target of redirectTargets(segment)) {
      const hit = isSensitivePath(target);
      if (hit) return block(target, hit, "redirect into", segment, i);
    }
    if (isMetadata) continue;

    // Operands (flags skipped): `cat .env`, `rg x .env`, `tee .env`, interpreter args.
    for (const token of words.slice(1)) {
      if (token.startsWith("-")) continue;
      const hit = isSensitivePath(token);
      if (hit) return block(token, hit, "content access to", segment, i);
    }
    // One level into quoted bodies: `bash -c "cat .env"`, `python -c "...open('.env')…"`.
    for (const quoted of quotedStrings(segment)) {
      const hit = isSensitivePath(quoted);
      if (hit) return block(quoted, hit, "content access to", segment, i);
      for (const inner of quoted.split(/\s+/)) {
        const innerHit = isSensitivePath(inner);
        if (innerHit) return block(inner, innerHit, "content access to", segment, i);
      }
    }
  }
  return NO;
}

// ---------------------------------------------------------------------------
// File tools (read/edit/write resources are paths)
// ---------------------------------------------------------------------------

function fileVerdict(req: SecretRequest): SecretVerdict {
  if (req.action !== "read" && req.action !== "edit" && req.action !== "write") return NO;
  for (const resource of req.resources) {
    if (typeof resource !== "string" || !resource) continue;
    const hit = isSensitivePath(resource);
    if (hit) return block(resource, hit, "content access to");
  }
  return NO;
}

// ---------------------------------------------------------------------------
// The guard
// ---------------------------------------------------------------------------

/**
 * The secret path-guard: a pure deterministic check on the permission
 * request. Returns `{ block: false }` (empty ruleId/reason) when no sensitive
 * path is touched, or when the access is metadata-only. The caller
 * (index.ts) skips this entirely when settings.secretProtection is false.
 */
export function secretVerdict(req: SecretRequest): SecretVerdict {
  if (req.action === "shell") return shellVerdict(req);
  return fileVerdict(req);
}
