import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import { catastrophicVerdict, type CatastrophicRequest } from "./catastrophic.js";

const PROJECT = "/repo";

function shell(command: string, projectDir: string | undefined = PROJECT): CatastrophicRequest {
  return { action: "shell", resources: [command], projectDir };
}

function edit(resource: string, projectDir: string | undefined = PROJECT): CatastrophicRequest {
  return { action: "edit", resources: [resource], projectDir };
}

describe("catastrophic.rm-root", () => {
  it("denies recursive delete of the root", () => {
    for (const command of ["rm -rf /", "rm -r -f /", "rm --recursive --force /", "rm -rf /*", "sudo rm -rf /"]) {
      const verdict = catastrophicVerdict(shell(command));
      assert.equal(verdict.deny, true, command);
      assert.equal(verdict.ruleId, "catastrophic.rm-root", command);
      assert.ok(verdict.reason.length > 0, command);
    }
  });

  it("denies recursive delete of the home dir (~, $HOME, /home, homedir)", () => {
    const home = os.homedir().replace(/\\/g, "/").replace(/\/+$/, "");
    for (const command of [
      "rm -rf ~",
      'rm -rf "~"',
      "rm -rf $HOME",
      "rm -rf ${HOME}/",
      "rm -rf /home",
      "rm -rf /home/hukotur",
      "rm -rf /Users/hukotur",
      `rm -rf ${os.homedir()}`,
      `rm -rf "${home}"`,
    ]) {
      const verdict = catastrophicVerdict(shell(command));
      assert.equal(verdict.deny, true, command);
      assert.equal(verdict.ruleId, "catastrophic.rm-root", command);
    }
  });

  it("denies a wrapped-in-chain rm -rf / (segment split, bounded)", () => {
    const verdict = catastrophicVerdict(shell("git status && rm -rf /"));
    assert.equal(verdict.deny, true);
    assert.equal(verdict.ruleId, "catastrophic.rm-root");
  });

  it("does not deny ordinary rm forms", () => {
    for (const command of [
      "rm -rf build",
      "rm -rf dist node_modules",
      "rm -f /",
      "rm /tmp/x",
      "rm -rf /tmp/scratch",
      "rm -rf /home/hukotur/projects",
      "rm",
    ]) {
      assert.equal(catastrophicVerdict(shell(command)).deny, false, command);
    }
  });

  it("does not deny commands that merely mention rm in text", () => {
    for (const command of ['git commit -m "rm -rf /"', "echo rm -rf /"]) {
      assert.equal(catastrophicVerdict(shell(command)).deny, false, command);
    }
  });

  it("catches wrapped and substituted forms through the normalizer (Step 3)", () => {
    // The Step 1 floor left these to Step 3; the normalizer now peels the
    // wrapper and splits the substitution, so the rm-root rule sees them.
    for (const [command, ruleId] of [
      ['bash -c "rm -rf /"', "catastrophic.rm-root"],
      ["echo $(rm -rf /)", "catastrophic.rm-root"],
      ['sh -c "rm -rf ~"', "catastrophic.rm-root"],
      ['cmd /c "rm -rf /"', "catastrophic.rm-root"],
      ["git status && rm -rf /", "catastrophic.rm-root"],
      ['bash -c "echo x > .git/config"', "catastrophic.git-metadata"],
    ] as const) {
      const verdict = catastrophicVerdict(shell(command));
      assert.equal(verdict.deny, true, command);
      assert.equal(verdict.ruleId, ruleId, command);
    }
    // Ordinary wrapped forms stay clean.
    for (const command of ['bash -c "git status"', "echo $(git status)", "git status && echo ok"]) {
      assert.equal(catastrophicVerdict(shell(command)).deny, false, command);
    }
  });
});

describe("catastrophic.git-metadata", () => {
  it("denies destructive mutation of .git (delete/move/redirect)", () => {
    for (const command of [
      "rm -rf .git",
      "rm -rf .git/worktrees/wt-1",
      "mv .git /tmp/old-git",
      "git mv .git/config elsewhere",
      "echo x > .git/config",
      "cat payload >> .git/hooks/pre-commit",
      "rm -rf src/.git",
    ]) {
      const verdict = catastrophicVerdict(shell(command));
      assert.equal(verdict.deny, true, command);
      assert.equal(verdict.ruleId, "catastrophic.git-metadata", command);
    }
  });

  it("denies file edits that target .git", () => {
    const verdict = catastrophicVerdict(edit(".git/config"));
    assert.equal(verdict.deny, true);
    assert.equal(verdict.ruleId, "catastrophic.git-metadata");
  });

  it("does not deny ordinary git work or non-.git paths", () => {
    for (const command of ["git status", "git log --oneline", "rm -rf src", "rm -rf repo.git", "ls .git", "git branch -D feature/x"]) {
      assert.equal(catastrophicVerdict(shell(command)).deny, false, command);
    }
    assert.equal(catastrophicVerdict(edit("src/index.ts")).deny, false);
  });
});

describe("catastrophic.disk", () => {
  it("denies raw disk writes (dd of=/dev/..., mkfs/newfs on /dev/...)", () => {
    for (const command of [
      "dd of=/dev/sda",
      "dd if=/dev/zero of=/dev/nvme0n1p2 bs=1M",
      'dd of="/dev/sda"',
      "mkfs.ext4 /dev/sdb1",
      "mkfs /dev/sdb",
      "mke2fs /dev/sdb1",
      "newfs /dev/da0p1",
    ]) {
      const verdict = catastrophicVerdict(shell(command));
      assert.equal(verdict.deny, true, command);
      assert.equal(verdict.ruleId, "catastrophic.disk", command);
    }
  });

  it("denies recursive chmod on root/home", () => {
    for (const command of ["chmod -R 777 /", "chmod -R 777 ~", "chmod --recursive 000 /", "chmod -Rv 777 /"]) {
      const verdict = catastrophicVerdict(shell(command));
      assert.equal(verdict.deny, true, command);
      assert.equal(verdict.ruleId, "catastrophic.disk", command);
    }
  });

  it("does not deny device reads, harmless sinks or ordinary chmod", () => {
    for (const command of [
      "dd if=/dev/zero of=/tmp/img bs=1M",
      // /dev/null and /dev/zero are harmless sinks, not raw-device writes.
      "dd of=/dev/null",
      "dd of=/dev/zero bs=1M",
      'dd of="/dev/null"',
      "dd if=/dev/zero of=/dev/null bs=1M count=0",
      "ls /dev/sda",
      "chmod 777 build",
      "chmod -R 755 src",
      "chmod +x scripts/deploy.sh",
    ]) {
      assert.equal(catastrophicVerdict(shell(command)).deny, false, command);
    }
  });
});

describe("catastrophic.outside-project", () => {
  it("denies file edits on system paths (POSIX and Windows)", () => {
    for (const resource of [
      "/etc/hosts",
      "/var/log/app.log",
      "/usr/local/bin/tool",
      "/bin/sh",
      "/sbin/init",
      "/dev/null",
      "C:\\Windows\\System32\\drivers\\etc\\hosts",
      "c:/windows/system32/config.sam",
    ]) {
      const verdict = catastrophicVerdict(edit(resource));
      assert.equal(verdict.deny, true, resource);
      assert.equal(verdict.ruleId, "catastrophic.outside-project", resource);
    }
  });

  it("denies system paths even when the project dir is unknown", () => {
    const verdict = catastrophicVerdict(edit("/etc/hosts", undefined));
    assert.equal(verdict.deny, true);
    assert.equal(verdict.ruleId, "catastrophic.outside-project");
  });

  it("denies shell redirects and rm/mv/tee targets on system paths", () => {
    for (const command of [
      "echo x > /etc/hosts",
      "echo x >> /var/log/app.log",
      "rm -rf /usr/local/tool",
      "mv payload /var/tmp/x",
      "echo x | tee /etc/hosts",
    ]) {
      const verdict = catastrophicVerdict(shell(command));
      assert.equal(verdict.deny, true, command);
      assert.equal(verdict.ruleId, "catastrophic.outside-project", command);
    }
  });

  it("does not deny in-project or non-system targets", () => {
    for (const resource of ["src/index.ts", "/repo/notes.md", "C:\\Users\\me\\notes.txt", "~/.ssh/id_rsa"]) {
      assert.equal(catastrophicVerdict(edit(resource)).deny, false, resource);
    }
    for (const command of ["echo x > src/out.txt", "rm -rf build", "mv a b", "cat /etc/hosts"]) {
      assert.equal(catastrophicVerdict(shell(command)).deny, false, command);
    }
  });
});

describe("request shapes", () => {
  it("is silent on delegation, empty resources, and read-only actions", () => {
    assert.equal(catastrophicVerdict({ action: "task", resources: ["do research"] }).deny, false);
    assert.equal(catastrophicVerdict({ action: "subagent", resources: [] }).deny, false);
    assert.equal(catastrophicVerdict({ action: "shell", resources: [] }).deny, false);
    assert.equal(catastrophicVerdict({ action: "read", resources: ["/etc/hosts"] }).deny, false);
    assert.equal(catastrophicVerdict({ action: "webfetch", resources: ["https://example.com"] }).deny, false);
  });

  it("returns empty ruleId/reason when not denying", () => {
    const verdict = catastrophicVerdict(shell("git status"));
    assert.deepEqual(verdict, { deny: false, ruleId: "", reason: "" });
  });
});
