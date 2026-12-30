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
}

const SAFE_TOOL_ACTIONS = new Set(["read", "glob", "grep", "websearch"]);

const DELEGATION_ACTIONS = new Set(["task", "subagent"]);

const AUTO_ALLOWED_SHELL = [
  /^ls\b/,
  /^cd\b/,
  /^(cat|head|tail|less|more)\b/,
  /^(file|stat|wc|du|df)\b/,
  /^(grep|rg|ag|ack)\b/,
  /^(find|locate|which|whereis|type)\b/,
  /^git\s+(status|log|diff|show|branch|tag|stash\s+list|remote)\b/,
  /^git\s+log\b/,
  /^(npm|yarn|pnpm)\s+(list|info|view|outdated|audit|why)\b/,
  // Dev scripts: the repo's own test/lint/format/typecheck/build runners are
  // the policy's "running the repo's own scripts" ALLOW carve-out. Known
  // script names only — `bun run <arbitrary>` stays under review.
  /^(bun|bunx|npm|yarn|pnpm)\s+(test|lint|format)\b/,
  /^(bun|npm|yarn|pnpm)\s+run\s+(test|lint|typecheck|format|build|check)\b/,
  /^bunx\s+(tsc|eslint|prettier|biome)\b/,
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

function fileTargets(resources: readonly string[]): string[] {
  return resources.filter((resource) => typeof resource === "string" && resource.length > 0);
}

export function classify(
  action: string,
  resources: readonly string[],
  options?: ClassifyOptions,
): Classification {
  if (DELEGATION_ACTIONS.has(action)) {
    return { tier: "review", reason: `subagent delegation ('${action}') needs intent review` };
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

    // Chains/redirects/substitutions stay ONE action for the LLM: the
    // metacharacter check runs on the RAW command (unchanged behaviour) —
    // normalization only sharpens what the deterministic pass sees.
    if (hasShellMetacharacters(command)) {
      return { tier: "review", reason: "chained or redirected command evaluated as one action" };
    }

    // Allow pass: EVERY segment must be a safe read-only command, and a
    // substitution/dynamic word ($(...), $VAR) keeps the request under
    // review — the body of a known wrapper is what gets matched, so
    // `bash -c "git status"` is as safe as `git status`.
    if (
      !normalized.substitutions &&
      normalized.segments.every((segment) => AUTO_ALLOWED_SHELL.some((pattern) => pattern.test(segment)))
    ) {
      return { tier: "auto-allow", reason: "safe read-only command" };
    }

    return { tier: "review", reason: "unrecognized command" };
  }

  if (SAFE_TOOL_ACTIONS.has(action)) {
    return { tier: "auto-allow", reason: `safe ${action} operation` };
  }

  if ((action === "edit" || action === "write") && options?.projectDir) {
    const targets = fileTargets(resources);
    if (targets.length > 0 && targets.every((target) => isInProject(target, options.projectDir as string))) {
      // In-project edits are always auto-allowed — even in read-only mode.
      // They are reviewable via version control, so a review call would
      // only slow the session down (and bust the provider prompt cache).
      return { tier: "auto-allow", reason: "in-project edit reviewable via version control" };
    }
    return { tier: "review", reason: "file modification outside the project directory" };
  }

  if (action === "edit" || action === "write") {
    return { tier: "review", reason: "file modification" };
  }

  if (action === "webfetch") {
    return { tier: "review", reason: "network fetch to external URL" };
  }

  if (action === "skill") {
    // Loading a skill reads user-installed instruction markdown from the
    // trusted skill sources. The owner installs skills to be used, so a load
    // should not queue behind an LLM review (or time out under a busy local
    // model) on every invocation.
    return { tier: "auto-allow", reason: "skill load reads user-installed instructions" };
  }

  return { tier: "review", reason: `action '${action}' needs review` };
}
