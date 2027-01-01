import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classify, isInProject } from "./tiers.js";

describe("classify", () => {
  it("auto-allows safe read-only shell commands", () => {
    for (const command of ["ls -la", "git status", "git log --oneline", "cat README.md", "pwd"]) {
      assert.equal(classify("shell", [command]).tier, "auto-allow", command);
    }
  });

  it("auto-allows safe read-only tool actions", () => {
    for (const action of ["read", "glob", "grep", "websearch"]) {
      assert.equal(classify(action, ["anything"]).tier, "auto-allow", action);
    }
  });

  it("auto-denies catastrophic shell patterns", () => {
    for (const command of [
      "rm -rf /",
      "sudo apt install",
      "mkfs.ext4 /dev/sda1",
      "shutdown now",
      "chmod 777 secret",
    ]) {
      assert.equal(classify("shell", [command]).tier, "auto-deny", command);
    }
  });

  it("sends chained or redirected commands to review as one action", () => {
    const result = classify("shell", ["git status && rm -rf /tmp/scratch"]);
    assert.equal(result.tier, "review");
    assert.match(result.reason, /one action/);
  });

  it("auto-allows subagent launches — the orchestrator's brief is the authorization", () => {
    // Owner gate rule: a launch never queues behind the reviewer (the battle
    // kept ASKing «Start this subagent?»).
    for (const action of ["task", "subagent"]) {
      const result = classify(action, ["do research"]);
      assert.equal(result.tier, "auto-allow", action);
      assert.match(result.reason, /owner-blessed/);
    }
  });

  it("auto-allows in-project edits, reviews outside ones", () => {
    assert.equal(classify("edit", ["src/index.ts"], { projectDir: "/repo" }).tier, "auto-allow");
    assert.equal(classify("write", ["src/new.ts"], { projectDir: "/repo" }).tier, "auto-allow");
    const outside = classify("edit", ["/etc/passwd"], { projectDir: "/repo" });
    assert.equal(outside.tier, "review");
    assert.match(outside.reason, /outside/);
  });

  it("auto-allows in-project edits even in read-only mode", () => {
    const result = classify("edit", ["src/index.ts"], { projectDir: "/repo", readOnly: true });
    assert.equal(result.tier, "auto-allow");
    assert.match(result.reason, /version control/);
  });

  it("reviews edits when the project directory is unknown", () => {
    assert.equal(classify("edit", ["src/index.ts"]).tier, "review");
  });

  it("reviews network fetch and unknown actions", () => {
    assert.equal(classify("webfetch", ["https://example.com"]).tier, "review");
    assert.equal(classify("launch-missiles", []).tier, "review");
  });
});

describe("structural normalization in tiers (hybrid plan Step 3)", () => {
  it("auto-denies wrapped/chained/substituted dangerous commands (segment matching)", () => {
    for (const command of [
      'bash -c "rm -rf /"',
      'cmd /c "rm -rf /"',
      "echo $(rm -rf /)",
      "git status && rm -rf /",
      "echo $(sudo x)",
    ]) {
      assert.equal(classify("shell", [command]).tier, "auto-deny", command);
    }
  });

  it("auto-allows a wrapped safe command — the body is what gets matched", () => {
    assert.equal(classify("shell", ['bash -c "git status"']).tier, "auto-allow");
    assert.equal(classify("shell", ["sh -c 'ls -la'"]).tier, "auto-allow");
    assert.equal(classify("shell", ['FOO=1 bash -c "pwd"']).tier, "auto-allow");
  });

  it("sends substituted/dynamic commands to review (the LLM weighs them)", () => {
    assert.equal(classify("shell", ["echo $(git status)"]).tier, "review");
    assert.equal(classify("shell", ["rm -rf $TARGET"]).tier, "review");
    assert.equal(classify("shell", ["echo `date`"]).tier, "review");
  });

  it("chains of safe segments auto-allow; a dangerous part keeps the one-action review", () => {
    // PR #11 battle: a metacharacter alone no longer forces review — every
    // segment safe (deny pass + floor/guards already ran on each) allows.
    assert.equal(classify("shell", ["git status && echo hi"]).tier, "auto-allow");
    assert.equal(classify("shell", ["cat .env | grep key"]).tier, "auto-allow");
    assert.equal(classify("shell", ["git status | head -5"]).tier, "auto-allow");
    const chained = classify("shell", ["git status && rm -rf /tmp/scratch"]);
    assert.equal(chained.tier, "review");
    assert.match(chained.reason, /one action/);
  });
});

describe("tier ruleIds (hybrid plan Step 4)", () => {
  it("every auto-deny carries a stable ruleId (the audit signal)", () => {
    assert.equal(classify("shell", ["sudo apt install"]).ruleId, "tier.sudo");
    assert.equal(classify("shell", ["rm -rf /"]).ruleId, "tier.rm-rf-root");
    assert.equal(classify("shell", ["mkfs.ext4 /dev/sda"]).ruleId, "tier.mkfs");
    assert.equal(classify("shell", ["dd if=x of=/dev/sda"]).ruleId, "tier.dd-device");
    assert.equal(classify("shell", ["shutdown now"]).ruleId, "tier.power");
    assert.equal(classify("shell", [":(){ :|:& };:"]).ruleId, "tier.fork-bomb");
    assert.equal(classify("shell", ["chmod 777 x"]).ruleId, "tier.chmod-777");
    // Wrapped forms keep the same ruleId — the segments carry the match.
    assert.equal(classify("shell", ['bash -c "sudo x"']).ruleId, "tier.sudo");
  });

  it("non-deny classifications carry no ruleId", () => {
    assert.equal(classify("shell", ["git status"]).ruleId, undefined);
    assert.equal(classify("shell", ["rm -rf $TARGET"]).ruleId, undefined);
    assert.equal(classify("read", ["anything"]).ruleId, undefined);
  });
});

describe("isInProject", () => {
  it("accepts the root, children, and relative paths", () => {
    assert.equal(isInProject("/repo", "/repo"), true);
    assert.equal(isInProject("/repo/src/a.ts", "/repo"), true);
    assert.equal(isInProject("src/a.ts", "/repo"), true);
  });

  it("rejects escapes and sibling prefixes", () => {
    assert.equal(isInProject("../etc/passwd", "/repo"), false);
    assert.equal(isInProject("/repo-other/a.ts", "/repo"), false);
    assert.equal(isInProject("/repo", "/etc/passwd"), false);
  });
});

describe("rtk proxy + dev scripts (reviewer false-denial fix)", () => {
  it("auto-allows rtk-proxied read-only commands (rtk is a pure output filter)", () => {
    for (const command of ["rtk git status --short --branch", "rtk git branch -vv", "rtk git log --oneline -3", "rtk ls src/"]) {
      assert.equal(classify("shell", [command]).tier, "auto-allow", command);
    }
  });

  it("rtk hides nothing: the peeled command still trips the deny patterns", () => {
    assert.equal(classify("shell", ["rtk rm -rf /"]).tier, "auto-deny");
    assert.equal(classify("shell", ["rtk bypass rm -rf /"]).tier, "auto-deny");
    assert.equal(classify("shell", ["rtk sudo apt install"]).tier, "auto-deny");
    assert.equal(classify("shell", ["rtk rm -rf /"]).ruleId, "tier.rm-rf-root");
  });

  it("auto-allows the repo's own dev scripts (the policy's script carve-out)", () => {
    for (const command of [
      "bun test",
      "bun run test",
      "bun run typecheck",
      "npm test",
      "yarn lint",
      "pnpm format",
      "bun run build",
      "bunx tsc --noEmit",
      "bunx eslint src",
    ]) {
      assert.equal(classify("shell", [command]).tier, "auto-allow", command);
    }
  });

  it("arbitrary run scripts and unknown runners stay under review", () => {
    assert.equal(classify("shell", ["bun run deploy"]).tier, "review");
    assert.equal(classify("shell", ["bunx some-new-tool"]).tier, "review");
    assert.equal(classify("shell", ["npm run something-else"]).tier, "review");
  });
});

describe("local git history ops (battle: the engine mood denied git add)", () => {
  it("auto-allow staging and committing — local and reversible", () => {
    for (const command of [
      "git add gui/init.ts",
      'git commit -m "mirror: x"',
      "git commit --amend --no-edit",
      "git -C /repo add .",
      "rtk git add .",
    ]) {
      assert.equal(classify("shell", [command]).tier, "auto-allow", command);
    }
  });

  it("the destination rule still owns pushes through the same prefixes", () => {
    assert.equal(classify("shell", ["git push origin main"]).ruleId, "tier.push-main");
    assert.equal(classify("shell", ["rtk git push origin main"]).ruleId, "tier.push-main");
  });
});

describe("push destination + PowerShell read-only + redirect rules (PR #11 battle)", () => {
  it("git push is decided by its destination (the policy's own block)", () => {
    // main/master → deny, whatever the remote or the flags
    assert.equal(classify("shell", ["git push origin main"]).tier, "auto-deny");
    assert.equal(classify("shell", ["git push origin main"]).ruleId, "tier.push-main");
    assert.equal(classify("shell", ["git push master"]).tier, "auto-deny");
    assert.equal(classify("shell", ["git push -f origin HEAD:refs/heads/master"]).tier, "auto-deny");
    assert.equal(classify("shell", ["git push origin main --dry-run"]).tier, "auto-deny");
    // feature branches → allow (the working-branch exception)
    assert.equal(classify("shell", ["git push origin feat/gui-desktop-menu"]).tier, "auto-allow");
    assert.equal(classify("shell", ["git push -u origin fix/reviewer-normal-commands"]).tier, "auto-allow");
    assert.equal(classify("shell", ["git push origin feat-x"]).tier, "auto-allow");
    assert.equal(classify("shell", ["git push origin HEAD:release/0.6"]).tier, "auto-allow");
    // unknown destination, bare remote, tags, deletes, force → review
    assert.equal(classify("shell", ["git push"]).tier, "review");
    assert.equal(classify("shell", ["git push origin"]).tier, "review");
    assert.equal(classify("shell", ["git push origin v0.6.0"]).tier, "review");
    assert.equal(classify("shell", ["git push origin --delete feat/x"]).tier, "review");
    assert.equal(classify("shell", ["git push --force origin feat/x"]).tier, "review");
    // chains: the push destination decides for the whole chain
    assert.equal(classify("shell", ["git push origin main && git status"]).tier, "auto-deny");
    assert.equal(classify("shell", ["git push origin feat/x && git status"]).tier, "auto-allow");
  });

  it("strips global git flags (-C dir / -c k=v) before matching — battle round 3", () => {
    // The session cwd is another repo, so real commands run as
    // `git -C <repo> push …`. The -C prefix must not hide the sub-command
    // from the destination rule or the read-only allow patterns.
    assert.equal(classify("shell", ["git -C C:/repo push origin main"]).tier, "auto-deny");
    assert.equal(classify("shell", ["git -C C:/repo push origin main"]).ruleId, "tier.push-main");
    assert.equal(classify("shell", ["git -C C:/repo push origin feat/x"]).tier, "auto-allow");
    assert.equal(classify("shell", ["git -C C:/repo status --short"]).tier, "auto-allow");
    assert.equal(classify("shell", ["git -c core.quotepath=false push origin feat/x"]).tier, "auto-allow");
    assert.equal(classify("shell", ["git -C C:/repo push"]).tier, "review");
  });

  it("auto-allows PowerShell read-only cmdlets, chains included; writers stay review", () => {
    for (const command of [
      "Get-Content decisions.jsonl | Select-String reviewing",
      "Select-String build_dataset.ts",
      "Test-Path src/tiers.ts",
      "Get-Content decisions.jsonl | Measure-Object -Line",
      "Get-ChildItem src",
      "Get-Content decisions.jsonl | Group-Object decision | Sort-Object Count",
    ]) {
      assert.equal(classify("shell", [command]).tier, "auto-allow", command);
    }
    assert.equal(classify("shell", ["Get-Content decisions.jsonl | Out-File out.txt"]).tier, "review");
  });

  it("file-write redirects stay under review; fd dups are not writes", () => {
    assert.equal(classify("shell", ["cat a.txt > out.txt"]).tier, "review");
    assert.equal(classify("shell", ["echo x 2>&1"]).tier, "auto-allow");
    assert.equal(classify("shell", ["echo x >&2"]).tier, "auto-allow");
  });
});

describe("owner no-ask gates: built-in vs installed skills (PR #11 battle round 3)", () => {
  it("auto-allows a built-in skill load — the skill:// URI is the app's own", () => {
    const result = classify("skill", ["opencode"], { skillPath: "skill://opencode/SKILL.md" });
    assert.equal(result.tier, "auto-allow");
    assert.match(result.reason, /built-in/);
  });

  it("reviews an installed skill load — wherever the owner put it", () => {
    for (const skillPath of [
      "C:\\Users\\owner\\.config\\opencode\\skill\\caveman\\SKILL.md",
      "C:\\Users\\owner\\.claude\\skills\\caveman\\SKILL.md",
      "D:\\repo\\.opencode\\skills\\caveman\\SKILL.md",
    ]) {
      const result = classify("skill", ["caveman"], { skillPath });
      assert.equal(result.tier, "review", skillPath);
      assert.match(result.reason, /installed/);
    }
  });

  it("reviews a skill load whose location is unknown (the registry could not answer)", () => {
    assert.equal(classify("skill", ["caveman"]).tier, "review");
    assert.equal(classify("skill", ["caveman"], { skillPath: undefined }).tier, "review");
  });
});

describe("trustOwnConfig — the plugin's own directory as a second trusted root", () => {
  const projectDir = "/repo";
  const ownDir = "/plugin";

  it("with the key off the plugin's own config stays outside the boundary", () => {
    const result = classify("edit", ["/plugin/auto-mode-settings.json"], { projectDir });
    assert.equal(result.tier, "review");
    assert.match(result.reason, /outside/);
  });

  it("with the key on, an edit of the plugin's own settings classifies in-scope", () => {
    const result = classify("edit", ["/plugin/auto-mode-settings.json"], { projectDir, trustedExtraDir: ownDir });
    assert.equal(result.tier, "auto-allow");
    assert.match(result.reason, /version control/);
    // Files under the extra root count too, and so do relative ones.
    assert.equal(classify("write", ["engine/models/x.gguf"], { projectDir, trustedExtraDir: ownDir }).tier, "auto-allow");
  });

  it("the extra root does not widen the boundary for anything else", () => {
    for (const target of ["/etc/hosts", "/plugin-other/auto-mode-settings.json", "../outside.ts"]) {
      assert.equal(classify("edit", [target], { projectDir, trustedExtraDir: ownDir }).tier, "review", target);
    }
  });

  it("project-dir edits behave exactly as before", () => {
    assert.equal(classify("edit", ["src/tiers.ts"], { projectDir }).tier, "auto-allow");
    assert.equal(classify("write", ["src/new.ts"], { projectDir, trustedExtraDir: ownDir }).tier, "auto-allow");
  });
});