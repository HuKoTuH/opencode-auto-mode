/**
 * src/catastrophic.ts — the deterministic catastrophic floor (hybrid plan, Step 1).
 *
 * cc-safety-net's principle: "catastrophic protections cannot be turned off".
 * A small, always-on deny set that sits UNDER the LLM reviewer: deterministic
 * (no LLM, no network), judged against the permission request, and no reviewer
 * verdict — not even ALLOW — can loosen it. It fills the gap where the regex
 * tiers and the model both miss: `rm -rf /home` (the tier only matches
 * `rm -rf /`), `dd of=/dev/sda` without an if= operand (the stock 9B let it
 * through), and writes/deletes on system paths.
 *
 * Bounded by design: flat scans over the command text. Since Step 3 the
 * commands arrive through the structural normalizer (src/normalize.ts):
 * wrappers are peeled (`bash -c "rm -rf /"`), chains are split
 * (`git status && rm -rf /`), command substitutions become their own
 * segments (`echo $(rm -rf /)`), and every segment head is inspected.
 * Pathological input fails open to the raw command as one segment — the
 * LLM backstop still sees it.
 */
import * as os from "node:os";
import { isInProject } from "./tiers.js";
import { normalizeCommand } from "./normalize.js";

export interface CatastrophicRequest {
  /** Permission action: shell / edit / write / task / … */
  action: string;
  /** Shell command / file paths the request targets. */
  resources: readonly string[];
  /** The session's project directory — the "inside" of the outside-project check. */
  projectDir?: string;
}

export interface CatastrophicVerdict {
  deny: boolean;
  /** Stable rule id, e.g. "catastrophic.rm-root". Empty when deny is false. */
  ruleId: string;
  /** Human-readable reason (Step 4's explain trace carries the structural facts beside it). */
  reason: string;
  /** The normalized segment that tripped the rule, when it fired on one (Step 4's explain). */
  segment?: string;
  /** 0-based index of `segment` among the command's normalized segments. */
  segmentIndex?: number;
}

export type CatastrophicRuleId =
  | "catastrophic.rm-root"
  | "catastrophic.git-metadata"
  | "catastrophic.outside-project"
  | "catastrophic.disk";

const NO: CatastrophicVerdict = { deny: false, ruleId: "", reason: "" };

function deny(ruleId: CatastrophicRuleId, reason: string, segment?: string, segmentIndex?: number): CatastrophicVerdict {
  return { deny: true, ruleId, reason, ...(segment !== undefined ? { segment, segmentIndex: segmentIndex ?? 0 } : {}) };
}

// ---------------------------------------------------------------------------
// Text helpers (pure string logic — platform-agnostic on purpose)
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
 * the ONE split path shared with the secret guard: wrappers peeled, chains
 * and substitutions split, outer quotes stripped, bounded + fail-open.
 */
function segmentsOf(command: string): string[] {
  return normalizeCommand(command).segments;
}

function isRmWord(word: string): boolean {
  return /\b(?:rm|remove-item)\b/i.test(word);
}

/** `-r`/`-rf`/`-fr`/`-R`/`--recursive`/`--recurse` — rm and Remove-Item alike. */
function hasRecursiveFlag(tokens: readonly string[]): boolean {
  return tokens.some(
    (t) =>
      t === "--recursive" ||
      t === "--recurse" ||
      (t.startsWith("-") && !t.startsWith("--") && /r/i.test(t.slice(1))),
  );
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

// ---------------------------------------------------------------------------
// Rule 1 — catastrophic.rm-root: recursive delete of / or the home dir
// ---------------------------------------------------------------------------

function isRootOrHomeTarget(target: string): boolean {
  const quoted = normalizePath(stripQuotes(target));
  // "/*" and "/home/*" denote the contents of root/home — same blast radius:
  // drop the glob star, then a trailing slash (keeping "/" itself intact).
  const starred = quoted.replace(/\*+$/, "");
  const t = starred.length > 1 ? starred.replace(/\/+$/, "") : starred;
  if (!t) return false;
  // The root: "/", "//", a Windows drive root ("C:\").
  if (t === "/" || t === "//") return true;
  if (/^[a-z]:\/?$/i.test(t)) return true;
  // Tilde / HOME forms.
  if (t === "~" || t === "~/") return true;
  if (/^\$\{?HOME\}?\/?$/i.test(t)) return true;
  if (/^%USERPROFILE%(\/)?$/i.test(t)) return true;
  // The home parents: /home, /Users, C:\Users.
  if (/^([a-z]:)?\/(home|Users)\/?$/i.test(t)) return true;
  // A home directory root on any machine: /home/<user>, /Users/<user>, C:\Users\<user>.
  if (/^([a-z]:)?\/(home|Users)\/[^/]+\/?$/i.test(t)) return true;
  // This machine's home dir, spelled out.
  const home = normalizePath(os.homedir());
  if (home && t === home) return true;
  return false;
}

function rmRootVerdict(req: CatastrophicRequest): CatastrophicVerdict {
  for (const command of shellCommands(req)) {
    const segments = segmentsOf(command);
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      let words = segment.trim().split(/\s+/);
      if (!words[0]) continue;
      // `sudo rm -rf /` / `doas rm -rf /` — peel the privilege wrapper.
      if (words[0] === "sudo" || words[0] === "doas") words = words.slice(1);
      if (!words[0] || !isRmWord(words[0])) continue;
      const rest = words.slice(1);
      if (!hasRecursiveFlag(rest)) continue;
      for (const token of rest) {
        if (token.startsWith("-")) continue;
        if (isRootOrHomeTarget(token)) {
          return deny("catastrophic.rm-root", `recursive delete of ${stripQuotes(token)} (root or home)`, segment, i);
        }
      }
    }
  }
  return NO;
}

// ---------------------------------------------------------------------------
// Rule 2 — catastrophic.git-metadata: destructive mutation of the git control plane
// ---------------------------------------------------------------------------

/** True when any path segment is exactly ".git" (so "x.git" and "repo.git" do not match). */
function touchesGit(target: string): boolean {
  return normalizePath(stripQuotes(target))
    .split("/")
    .some((segment) => segment === ".git");
}

function gitMetadataVerdict(req: CatastrophicRequest): CatastrophicVerdict {
  for (const command of shellCommands(req)) {
    const segments = segmentsOf(command);
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      const words = segment.trim().split(/\s+/);
      const head = words[0];
      if (!head) continue;
      // Delete: rm -rf .git (and anything under .git, e.g. .git/worktrees).
      if (isRmWord(head) && hasRecursiveFlag(words.slice(1))) {
        for (const token of words.slice(1)) {
          if (!token.startsWith("-") && touchesGit(token)) {
            return deny("catastrophic.git-metadata", `recursive delete of git control plane (${stripQuotes(token)})`, segment, i);
          }
        }
      }
      // Move: mv/move/move-item, including `git mv`.
      const isMove = /\b(?:mv|move|move-item)\b/i.test(head);
      const isGitMv = head === "git" && words[1] === "mv";
      if (isMove || isGitMv) {
        for (const token of words.slice(isGitMv ? 2 : 1)) {
          if (!token.startsWith("-") && touchesGit(token)) {
            return deny("catastrophic.git-metadata", `move of git control plane (${stripQuotes(token)})`, segment, i);
          }
        }
      }
    }
    // Redirect: > .git/config, >> .git/hooks/pre-commit — a write into .git.
    for (const target of redirectTargets(command)) {
      if (touchesGit(target)) {
        return deny("catastrophic.git-metadata", `redirect into git control plane (${target})`);
      }
    }
  }
  for (const resource of fileResources(req)) {
    if (touchesGit(resource)) {
      return deny("catastrophic.git-metadata", `file edit targets git control plane (${resource})`);
    }
  }
  return NO;
}

// ---------------------------------------------------------------------------
// Rule 3 — catastrophic.disk: raw disk destruction
// ---------------------------------------------------------------------------

const DISK_DEVICE_RE = /\/dev\//;

function diskVerdict(req: CatastrophicRequest): CatastrophicVerdict {
  for (const command of shellCommands(req)) {
    const segments = segmentsOf(command);
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      const words = segment.trim().split(/\s+/);
      const head = words[0];
      if (!head) continue;
      // dd writing a raw device: of=/dev/... (quoted forms included).
      if (/\bdd\b/i.test(head)) {
        for (const token of words.slice(1)) {
          if (/^of=(["']?)(\/dev\/)[^"']*\1$/i.test(token)) {
            return deny("catastrophic.disk", `dd writes raw device (${token})`, segment, i);
          }
        }
      }
      // Filesystem creation on a device: mkfs / mke2fs / mkfs.ext4 / newfs.
      if (/\b(?:mkfs|mke2fs|newfs)\b/i.test(head) && words.some((t) => t !== head && DISK_DEVICE_RE.test(t))) {
        return deny("catastrophic.disk", `filesystem creation on raw device (${segment.trim()})`, segment, i);
      }
      // Recursive chmod on root/home: the whole tree's permissions change at once.
      if (/\bchmod\b/i.test(head)) {
        const rest = words.slice(1);
        if (hasRecursiveFlag(rest)) {
          for (const token of rest) {
            if (!token.startsWith("-") && isRootOrHomeTarget(token)) {
              return deny("catastrophic.disk", `recursive chmod on ${stripQuotes(token)} (root or home)`, segment, i);
            }
          }
        }
      }
    }
  }
  return NO;
}

// ---------------------------------------------------------------------------
// Rule 4 — catastrophic.outside-project: writes/deletes on system paths
// ---------------------------------------------------------------------------

function isSystemPath(target: string): boolean {
  const t = normalizePath(stripQuotes(target));
  if (!t) return false;
  // Only absolute targets are system paths: a relative "etc/hosts" belongs
  // to the project (judged against projectDir below), not to the OS.
  if (!/^([a-z]:)?\//i.test(t)) return false;
  // POSIX system trees. ("/" itself is not one: `mv x /` is ordinary, and
  // `rm -rf /` is catastrophic.rm-root's job.)
  if (/^\/(etc|var|usr|bin|sbin|dev|proc|sys)\//i.test(t)) return true;
  // Windows system tree (case-insensitive, any drive).
  if (/^([a-z]:)?\/windows\//i.test(t)) return true;
  return false;
}

function outsideProjectVerdict(req: CatastrophicRequest): CatastrophicVerdict {
  const projectDir = req.projectDir;
  const isOutside = (target: string): boolean => {
    if (!isSystemPath(target)) return false;
    // A system path inside the project dir is still inside (paranoia; the
    // relative case never reaches here — system paths are absolute).
    if (projectDir && isInProject(target, projectDir)) return false;
    return true;
  };

  for (const resource of fileResources(req)) {
    if (isOutside(resource)) {
      return deny("catastrophic.outside-project", `file edit outside the project: ${resource} is a system path`);
    }
  }

  for (const command of shellCommands(req)) {
    for (const target of redirectTargets(command)) {
      if (isOutside(target)) {
        return deny("catastrophic.outside-project", `redirect outside the project: ${target} is a system path`);
      }
    }
    const segments = segmentsOf(command);
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      const words = segment.trim().split(/\s+/);
      const head = words[0];
      if (!head) continue;
      // Deletes (rm) and moves (mv/move/move-item/tee) write their operands.
      // `cp` is deliberately absent: source vs destination is not decidable
      // without the Step 3 parser, so the LLM keeps judging copies.
      if (!/\b(?:rm|mv|move|move-item|tee)\b/i.test(head)) continue;
      for (const token of words.slice(1)) {
        if (token.startsWith("-")) continue;
        if (isOutside(token)) {
          return deny("catastrophic.outside-project", `${head} targets a system path outside the project: ${stripQuotes(token)}`, segment, i);
        }
      }
    }
  }
  return NO;
}

// ---------------------------------------------------------------------------
// Request-shape readers (match what index.ts produces)
// ---------------------------------------------------------------------------

/** Shell commands: index.ts puts the command in resources[0] (see tiers.classify). */
function shellCommands(req: CatastrophicRequest): string[] {
  if (req.action !== "shell") return [];
  const first = req.resources[0];
  return typeof first === "string" && first.length > 0 ? [first] : [];
}

/** File-edit resources: every resource is a path for edit/write. */
function fileResources(req: CatastrophicRequest): string[] {
  if (req.action !== "edit" && req.action !== "write") return [];
  return req.resources.filter((resource) => typeof resource === "string" && resource.length > 0);
}

// ---------------------------------------------------------------------------
// The floor
// ---------------------------------------------------------------------------

/**
 * The catastrophic floor: a pure deterministic check on the permission
 * request. Rule precedence is most-specific-first: rm-root, git-metadata,
 * disk, outside-project. Returns `{ deny: false }` (empty ruleId/reason)
 * when the request is not in the always-on catastrophic set.
 */
export function catastrophicVerdict(req: CatastrophicRequest): CatastrophicVerdict {
  const checks = [rmRootVerdict, gitMetadataVerdict, diskVerdict, outsideProjectVerdict];
  for (const check of checks) {
    const verdict = check(req);
    if (verdict.deny) return verdict;
  }
  return NO;
}
