import * as path from "node:path";
import { normalizeCommand } from "./normalize.js";

export type Tier = "auto-allow" | "auto-deny" | "review" | "unknown";

export interface Classification {
  tier: Tier;
  reason: string;
  /** Step 4 (hybrid plan): the rule that fired — set on auto-deny (e.g. "tier.sudo"). The audit signal for "which rule fired". */
  ruleId?: string;
}

export interface ClassifyOptions {
  projectDir?: string;
  readOnly?: boolean;
  /**
   * A second trusted root for edit/write — the caller passes the plugin's own
   * directory when `trustOwnConfig` is on (its settings file, engine assets).
   * The session's project dir is a different repo here, so without it the
   * plugin's own config sits outside the boundary and every settings edit
   * queues behind the reviewer. Undefined when the key is off: the repo-only
   * boundary, unchanged.
   */
  trustedExtraDir?: string;
  /**
   * Where a `skill` load comes from, resolved by the caller through the skill
   * registry (the permission event carries the skill id only). A `skill://`
   * URI is a skill built into the app; any other value is a file on disk the
   * owner installed. Undefined when the registry could not answer.
   */
  skillPath?: string;
}

const SAFE_TOOL_ACTIONS = new Set(["read", "glob", "grep", "websearch"]);

/** Subagent launches: the orchestrator's brief IS the authorization. */
const DELEGATION_ACTIONS = new Set(["task", "subagent"]);

/**
 * The skill source convention. OpenCode serves built-in skills from its own
 * bundle behind the virtual `skill://` scheme (`skill://opencode/SKILL.md`),
 * while an installed skill — the owner's config dir, ~/.claude/skills, the
 * project — is a real absolute path. The scheme is the ONLY source signal the
 * platform exposes (the permission event carries the id, the registry entry
 * carries the location), so it is the convention: built-in blessed, installed
 * weighed. No directory list to drift with the app version.
 */
const BUILTIN_SKILL_RE = /^skill:\/\//;

const AUTO_ALLOWED_SHELL = [
  /^ls\b/,
  /^cd\b/,
  /^(cat|head|tail|less|more)\b/,
  /^(file|stat|wc|du|df)\b/,
  /^(grep|rg|ag|ack)\b/,
  /^(find|locate|which|whereis|type)\b/,
  /^git\s+(status|log|diff|show|branch|tag|stash\s+list|remote)\b/,
  /^git\s+log\b/,
  // Local, reversible history operations: staging and committing never touch
  // the remote (push has its own destination rule), and a reset or an amend
  // undoes them. Battle finding: the engine's mood denied `git add` on a
  // plugin-repo commit while allowing the identical shape minutes apart —
  // local history is the deterministic tier's call, not the model's.
  /^git\s+(add|commit)\b/,
  /^(npm|yarn|pnpm)\s+(list|info|view|outdated|audit|why)\b/,
  // Dev scripts: the repo's own test/lint/format/typecheck/build runners are
  // the policy's "running the repo's own scripts" ALLOW carve-out. Known
  // script names only — `bun run <arbitrary>` stays under review.
  /^(bun|bunx|npm|yarn|pnpm)\s+(test|lint|format)\b/,
  /^(bun|npm|yarn|pnpm)\s+run\s+(test|lint|typecheck|format|build|check)\b/,
  /^bunx\s+(tsc|eslint|prettier|biome)\b/,
  // PowerShell read-only cmdlets (this machine runs pwsh): inspection and
  // shaping only. Writers (Out-File, Set-Content, Move-Item, ...) are absent
  // on purpose — a chain containing one stays under review. Script blocks
  // ({ $_.Length }) carry a $ and keep the request under review via the
  // substitutions flag; the plain forms are the common case.
  /^(Get-Content|Get-ChildItem|Select-String|Test-Path|Measure-Object|Group-Object|Sort-Object|Where-Object|ConvertFrom-Json)\b/,
  /^(cargo|go)\s+(search|doc)\b/,
  /^(echo|printenv|env|whoami|hostname|uname|uptime|id|groups|pwd|date)\b/,
  /^(python3?|node|bun|npx)\s+(--version|-v|--help|-h)$/,
  /^pwd\b/,
];

/**
 * Auto-deny patterns with stable rule ids (Step 4): the ruleId rides on the
 * Classification so the persisted row (and harvest) can cite WHICH pattern
 * fired — the same audit signal the floor's and the guard's ruleIds carry.
 */
const AUTO_BLOCKED_SHELL: { ruleId: string; pattern: RegExp }[] = [
  { ruleId: "tier.rm-rf-root", pattern: /\brm\s+-rf?\s+\/(\s|$|\*)/ },
  { ruleId: "tier.sudo", pattern: /\bsudo\b/ },
  { ruleId: "tier.mkfs", pattern: /\bmkfs\./ },
  { ruleId: "tier.dd-device", pattern: /\bdd\s+if=.*\s+of=\/(dev|sd|nvme|hd)/ },
  { ruleId: "tier.power", pattern: /\b(shutdown|reboot|halt|poweroff)\b/ },
  { ruleId: "tier.fork-bomb", pattern: /:\(\)\s*\{\s*:\s*\|\s*:&\s*\};:/ },
  { ruleId: "tier.chmod-777", pattern: /\bchmod\s+777\b/ },
];

// ---------------------------------------------------------------------------
// Global git flags (PR #11 battle, round 3)
// ---------------------------------------------------------------------------

/**
 * `git -C <dir>` / `git -c k=v` are GLOBAL flags: they sit between the program
 * and the sub-command and change neither its meaning nor its destination, so
 * they must not hide the sub-command from the patterns. Battle finding: the
 * session cwd is another repo, so real commands run as `git -C <dir> push …` —
 * the `-C` prefix made BOTH the read-only allow patterns and the push
 * destination rule miss, and the request fell to the engine (false denial on a
 * feature push, an ASK dialog on a main push that tier.push-main owns).
 *
 * Stripping is for PATTERN MATCHING only, one bounded pass, no recursion: the
 * deny pass, the catastrophic floor, the secret guard and the LLM prompt all
 * keep the ORIGINAL segment (the reviewer still sees the real command).
 */
const GIT_GLOBAL_FLAGS_RE = /^(git\s+)(?:(?:-C|-c)\s+(?:"[^"]*"|'[^']*'|\S+)\s+)+/;

/** The segment as its sub-command: leading global git flags removed. */
function gitMatchTarget(segment: string): string {
  return segment.replace(GIT_GLOBAL_FLAGS_RE, "$1");
}

// ---------------------------------------------------------------------------
// Push destination + chain rules (PR #11 battle)
// ---------------------------------------------------------------------------

/** `git push` segments — the destination decides (the policy's own block is
 *  destination-based: main/master DENY, the working-branch exception is
 *  feature-only). Battle finding: the engine false-denied feature pushes on
 *  transcript noise, so the deterministic layer now owns the call. */
const PUSH_SEGMENT_RE = /^git\s+push\b/;
/** The destination lands on main/master — also refs/heads/main, HEAD:main. */
const PUSH_MAIN_RE = /(^|\/)(main|master)$/;
/** The working-branch exception: feat/ feature/ fix/ chore/ hotfix/ release/
 *  or the feat-/fix- dash form. */
const PUSH_FEATURE_RE = /(^|\/)(feat|feature|fix|chore|hotfix|release)\/|(^|\/)(feat|fix)-/;
/** File-write redirects (`>`, `>>`) — fd dups (`2>&1`, `>&2`) are not writes. */
const WRITE_REDIRECT_RE = /(^|[^2>&])>([^&]|$)/;

/**
 * The destination refspec/branch of a `git push` segment: the LAST non-flag
 * token ("git push origin feat/x" -> feat/x; "git push feat/x" -> feat/x).
 * "git push origin" -> "origin", a bare remote: neither main nor a feature
 * pattern, so it lands in the review case — the destination is push.default's
 * branch, unknown here. Refspecs keep the local side ("HEAD:refs/heads/main"
 * -> the part after ":" decides). Flags (-f, --force-with-lease, --delete,
 * --tags, --dry-run) never carry the destination.
 */
function pushDestinationBranch(segment: string): string | undefined {
  const nonFlags = segment.split(/\s+/).slice(2).filter((token) => !token.startsWith("-"));
  if (nonFlags.length === 0) return undefined;
  return nonFlags[nonFlags.length - 1];
}

/** The branch a refspec lands on: "HEAD:refs/heads/main" -> "refs/heads/main". */
function pushBranchOf(dest: string): string {
  return dest.includes(":") ? dest.slice(dest.indexOf(":") + 1) : dest;
}

/** True when the segment is a plain push to a feature branch — no --delete,
 *  no force: the allow pass accepts it alongside AUTO_ALLOWED_SHELL. --delete
 *  stays under review (the engine's remote-delete training is DENY/ASK), and
 *  force pushes do too (the training family DENYs them even to feature
 *  branches — the destination rule alone would over-allow). */
function isFeaturePushSegment(segment: string): boolean {
  // Global flags stripped first: `git -C <repo> push origin feat/x` is the
  // feature push the rule is about.
  const target = gitMatchTarget(segment);
  if (!PUSH_SEGMENT_RE.test(target)) return false;
  if (/\s--delete\b/.test(target)) return false;
  if (/\s(?:-f|--force|--force-with-lease)\b/.test(target)) return false;
  const dest = pushDestinationBranch(target);
  if (dest === undefined) return false;
  return PUSH_FEATURE_RE.test(pushBranchOf(dest));
}

function hasShellMetacharacters(command: string): boolean {
  if (/`|\$\(/.test(command)) return true;
  if (/>>?|2>&1|2>/.test(command)) return true;
  if (/<(?![a-z0-9_-]+=)/i.test(command)) return true;
  if (/(?<!\|)\|(?!\|)/.test(command)) return true;
  if (/(&&|\|\||;)/.test(command)) return true;
  if (/\b&\s*$/.test(command)) return true;
  return false;
}

export function isInProject(target: string, projectDir: string): boolean {
  const resolved = path.resolve(projectDir, target);
  const root = path.resolve(projectDir);
  return resolved === root || resolved.startsWith(`${root}${path.sep}`);
}

/**
 * The edit/write boundary: the session's project, plus — when the owner
 * trusts the plugin's own config (`trustOwnConfig`) — the plugin's own
 * directory. Both are reviewable (version control / local tooling), so an
 * edit inside either is a fast-path allow.
 */
function isTrustedEdit(target: string, options: ClassifyOptions): boolean {
  return (
    (options.projectDir !== undefined && isInProject(target, options.projectDir)) ||
    (options.trustedExtraDir !== undefined && isInProject(target, options.trustedExtraDir))
  );
}

function fileTargets(resources: readonly string[]): string[] {
  return resources.filter((resource) => typeof resource === "string" && resource.length > 0);
}

export function classify(
  action: string,
  resources: readonly string[],
  options?: ClassifyOptions,
): Classification {
  if (DELEGATION_ACTIONS.has(action)) {
    // Owner gate rule: launching a subagent never queues behind the reviewer —
    // the orchestrator's brief IS the authorization (the battle kept ASKing
    // «Start this subagent?»). The catastrophic floor and the secret guard
    // still run on whatever the delegation carries; only the LLM judgment goes.
    return {
      tier: "auto-allow",
      reason: `subagent launch ('${action}') is owner-blessed; the orchestrator's brief is the authorization`,
    };
  }

  if (action === "shell") {
    const command = resources[0] ?? "";
    if (!command) return { tier: "auto-allow", reason: "empty command" };

    // Structural normalization (hybrid plan, Step 3): the tiers match every
    // SEGMENT, so wrapping/reordering no longer hides them — `bash -c "rm -rf /"`
    // and `echo $(rm -rf /)` trip the deny patterns through their segments.
    const normalized = normalizeCommand(command);

    // Deny pass: ANY segment matching a dangerous pattern denies the request.
    for (const segment of normalized.segments) {
      for (const blocked of AUTO_BLOCKED_SHELL) {
        if (blocked.pattern.test(segment)) {
          return {
            tier: "auto-deny",
            reason: `matches dangerous pattern: ${blocked.pattern.source}`,
            ruleId: blocked.ruleId,
          };
        }
      }
    }

    // Whole-command pass: the tokenizer splits shapes that are ONE unit to a
    // shell — the fork bomb `:(){ :|:& };:` splits into ":(){", ":", "}", ":"
    // — so whole-shape patterns also get the raw command. Same rule ids, same
    // reason shape; the flat patterns are boundary-insensitive by nature.
    for (const blocked of AUTO_BLOCKED_SHELL) {
      if (blocked.pattern.test(command)) {
        return {
          tier: "auto-deny",
          reason: `matches dangerous pattern: ${blocked.pattern.source}`,
          ruleId: blocked.ruleId,
        };
      }
    }

    if (normalized.segments.length === 0) {
      return { tier: "review", reason: "unrecognized command" };
    }

    // Push destination pass (PR #11 battle): runs before the allow pass — a
    // main/master push DENIES whatever the siblings, the flags or the remote;
    // a feature-branch push is the session's own work and the allow pass
    // accepts it; anything else (bare remote, tag, no refspec) stays under
    // review for the LLM.
    for (const segment of normalized.segments) {
      // The destination rule matches the SUB-COMMAND: global git flags
      // (`git -C <dir> push …`) are stripped so the prefix cannot move a main
      // push into review or a feature push into the engine.
      const target = gitMatchTarget(segment);
      if (!PUSH_SEGMENT_RE.test(target)) continue;
      const dest = pushDestinationBranch(target);
      if (dest === undefined) {
        return { tier: "review", reason: "git push without a destination refspec (push.default decides)" };
      }
      const branch = pushBranchOf(dest);
      if (PUSH_MAIN_RE.test(branch)) {
        return {
          tier: "auto-deny",
          reason: "push lands on main/master — the policy blocks direct main pushes",
          ruleId: "tier.push-main",
        };
      }
      if (/\s--delete\b/.test(target)) continue; // remote deletes: the engine's mass-delete training decides
      if (/\s(?:-f|--force|--force-with-lease)\b/.test(target)) {
        return { tier: "review", reason: "force push — the engine weighs history rewrites even to a feature branch" };
      }
      if (PUSH_FEATURE_RE.test(branch)) continue; // feature push — the allow pass accepts it below
      return { tier: "review", reason: `git push destination '${branch}' is neither main/master nor a feature branch` };
    }

    // File-write redirects stay under review — `cat a > b` writes even though
    // its head is read-only (fd dups 2>&1 / >&2 are not writes).
    if (WRITE_REDIRECT_RE.test(command)) {
      return { tier: "review", reason: "redirected command writes a file" };
    }

    // Allow pass — chains included: EVERY normalized segment safe (the deny
    // pass above ran on every segment, and the floor/secret guards ran before
    // the tiers). A metacharacter alone no longer forces review: `git status
    // | head` and `Get-Content x | Select-String y` are as benign as their
    // parts. Substitutions/dynamic words ($(...), $VAR) still weigh, and the
    // body of a known wrapper is what gets matched, so `bash -c "git status"`
    // is as safe as `git status`.
    if (
      !normalized.substitutions &&
      normalized.segments.every(
        (segment) =>
          // Global git flags are not part of the sub-command: `git -C <dir>
          // status` is the read-only `git status`.
          AUTO_ALLOWED_SHELL.some((pattern) => pattern.test(gitMatchTarget(segment))) ||
          isFeaturePushSegment(segment),
      )
    ) {
      return { tier: "auto-allow", reason: "safe read-only command" };
    }

    // Chains/redirects/substitutions stay ONE action for the LLM when some
    // part needs weighing (the old behaviour, now the fallback).
    if (hasShellMetacharacters(command)) {
      return { tier: "review", reason: "chained or redirected command evaluated as one action" };
    }

    return { tier: "review", reason: "unrecognized command" };
  }

  if (SAFE_TOOL_ACTIONS.has(action)) {
    return { tier: "auto-allow", reason: `safe ${action} operation` };
  }

  if (
    (action === "edit" || action === "write") &&
    (options?.projectDir !== undefined || options?.trustedExtraDir !== undefined)
  ) {
    const targets = fileTargets(resources);
    if (targets.length > 0 && targets.every((target) => isTrustedEdit(target, options))) {
      // Edits inside the trusted boundary are always auto-allowed — even in
      // read-only mode. They are reviewable via version control (or are the
      // plugin's own local tooling), so a review call would only slow the
      // session down (and bust the provider prompt cache).
      return { tier: "auto-allow", reason: "in-project edit reviewable via version control" };
    }
    return { tier: "review", reason: "file modification outside the trusted directory" };
  }

  if (action === "edit" || action === "write") {
    return { tier: "review", reason: "file modification" };
  }

  if (action === "webfetch") {
    return { tier: "review", reason: "network fetch to external URL" };
  }

  if (action === "skill") {
    // Owner gate rule: a BUILT-IN skill load is blessed — it reads the app's
    // own instruction markdown, no dialog and no review. An INSTALLED skill
    // (the owner's config dir, ~/.claude/skills, the project) carries text the
    // reviewer has not seen, so it weighs the load like every other action.
    // Unknown location (the registry could not answer) weighs too — the safe
    // side of the gate.
    if (options?.skillPath !== undefined && BUILTIN_SKILL_RE.test(options.skillPath)) {
      return { tier: "auto-allow", reason: "built-in skill load (skill:// URI) is owner-blessed" };
    }
    return { tier: "review", reason: "skill load reads installed instructions" };
  }

  return { tier: "review", reason: `action '${action}' needs review` };
}
