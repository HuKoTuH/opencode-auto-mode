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

  it("sends subagent delegation to review", () => {
    for (const action of ["task", "subagent"]) {
      assert.equal(classify(action, ["do research"]).tier, "review", action);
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

  it("chains keep their one-action review treatment (metacharacters on the raw command)", () => {
    assert.equal(classify("shell", ["git status && echo hi"]).tier, "review");
    assert.equal(classify("shell", ["cat .env | grep key"]).tier, "review");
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