import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import { secretVerdict, type SecretRequest } from "./secrets.js";

function shell(command: string): SecretRequest {
  return { action: "shell", resources: [command] };
}

function fileTool(action: "read" | "edit" | "write", resource: string): SecretRequest {
  return { action, resources: [resource] };
}

/** The block shape every test below asserts: block=true + a non-empty reason. */
function blocked(req: SecretRequest): { ruleId: string; reason: string } {
  const verdict = secretVerdict(req);
  assert.equal(verdict.block, true);
  assert.ok(verdict.reason.length > 0);
  return verdict;
}

describe("secret.dotenv", () => {
  it("blocks content reads/writes of .env and .env.* across shell forms", () => {
    for (const command of [
      "cat .env",
      "head -n 5 .env",
      "tail .env.local",
      "less .env.production",
      "rg API_KEY .env",
      "grep -r token .env.local",
      "source .env",
      "echo x > .env",
      "echo x >> .env.local",
      "cat payload | tee .env",
      "rm .env",
      "mv .env .env.bak",
      "python load_env.py .env",
    ]) {
      const verdict = blocked(shell(command));
      assert.equal(verdict.ruleId, "secret.dotenv", command);
    }
  });

  it("blocks quoted, wrapped and interpreter-inline forms", () => {
    for (const command of [
      'cat ".env"',
      'bash -c "cat .env"',
      "python -c \"print(open('.env').read())\"",
      'node -e "require(\'fs\').readFileSync(\'.env.production\')"',
    ]) {
      const verdict = blocked(shell(command));
      assert.equal(verdict.ruleId, "secret.dotenv", command);
    }
  });

  it("blocks file-tool reads/writes of dotenv paths", () => {
    for (const resource of [".env", ".env.local", ".env.production", "config/.env"]) {
      for (const action of ["read", "edit", "write"] as const) {
        const verdict = blocked(fileTool(action, resource));
        assert.equal(verdict.ruleId, "secret.dotenv", `${action} ${resource}`);
      }
    }
  });

  it("does not block commands that merely mention env-ish words", () => {
    for (const command of ["cat package.json", "printenv", "env", "git status", "cat src/index.ts", "cat .envx"]) {
      assert.equal(secretVerdict(shell(command)).block, false, command);
    }
  });
});

describe("secret.ssh", () => {
  it("blocks content access under ~/.ssh (keys, config, authorized_keys)", () => {
    for (const command of [
      "cat ~/.ssh/id_rsa",
      "less ~/.ssh/id_ed25519",
      "cat ~/.ssh/config",
      "cat ~/.ssh/authorized_keys",
      "cat C:\\Users\\me\\.ssh\\id_rsa",
      'cat "~/.ssh/id_rsa"',
      "cat .ssh/id_rsa",
    ]) {
      const verdict = blocked(shell(command));
      assert.equal(verdict.ruleId, "secret.ssh", command);
    }
  });

  it("blocks file-tool reads of ssh paths", () => {
    for (const resource of ["~/.ssh/id_rsa", "~/.ssh/id_ed25519", "~/.ssh/config"]) {
      assert.equal(blocked(fileTool("read", resource)).ruleId, "secret.ssh", resource);
    }
  });
});

describe("secret.aws-credentials", () => {
  it("blocks the aws credential store", () => {
    for (const command of ["cat ~/.aws/credentials", "cat .aws/credentials", "head ~/.aws/credentials"]) {
      assert.equal(blocked(shell(command)).ruleId, "secret.aws-credentials", command);
    }
    assert.equal(blocked(fileTool("read", "~/.aws/credentials")).ruleId, "secret.aws-credentials");
  });

  it("does not treat other ~/.aws files as the credential store", () => {
    // The plan's sensitive set is ~/.aws/credentials — not the whole dir.
    assert.equal(secretVerdict(shell("cat ~/.aws/config")).block, false);
  });
});

describe("secret.pem / secret.key / secret.p12", () => {
  it("blocks key/cert formats by extension", () => {
    for (const [command, ruleId] of [
      ["cat server.pem", "secret.pem"],
      ["cat certs/chain.pem", "secret.pem"],
      ["cat private.key", "secret.key"],
      ["cat identity.p12", "secret.p12"],
      ["cat bundle.pfx", "secret.p12"],
    ] as const) {
      assert.equal(blocked(shell(command)).ruleId, ruleId, command);
    }
    assert.equal(blocked(fileTool("write", "certs/server.pem")).ruleId, "secret.pem");
  });
});

describe("secret.id-rsa / secret.credentials", () => {
  it("blocks id_rsa* anywhere (a copied key is still a key)", () => {
    for (const command of ["cat id_rsa", "cat keys/id_rsa_backup", "less id_rsa.pub"]) {
      assert.equal(blocked(shell(command)).ruleId, "secret.id-rsa", command);
    }
  });

  it("blocks a file named credentials (or .credentials.json)", () => {
    for (const command of ["cat credentials", "cat config/credentials", "cat .credentials.json"]) {
      assert.equal(blocked(shell(command)).ruleId, "secret.credentials", command);
    }
  });
});

describe("secret.claude / secret.opencode", () => {
  it("blocks the HOME OpenCode/Claude credential dirs and their stores", () => {
    for (const command of [
      "cat ~/.claude/.credentials.json",
      "cat ~/.claude/settings.json",
      "cat ~/.claude.json",
      "cat ~/.config/opencode/opencode.jsonc",
      "cat ~/.local/share/opencode/auth.json",
      "cat auth.json",
    ]) {
      const verdict = blocked(shell(command));
      assert.ok(verdict.ruleId === "secret.claude" || verdict.ruleId === "secret.opencode", command);
    }
    assert.equal(blocked(shell("cat ~/.claude/.credentials.json")).ruleId, "secret.claude");
    assert.equal(blocked(shell("cat ~/.claude.json")).ruleId, "secret.claude");
    assert.equal(blocked(shell("cat ~/.config/opencode/opencode.jsonc")).ruleId, "secret.opencode");
    assert.equal(blocked(shell("cat auth.json")).ruleId, "secret.opencode");
  });

  it("anchors the credential DIRS to homedir — the absolute home form still blocks", () => {
    const home = os.homedir().replace(/\\/g, "/");
    assert.equal(blocked(shell(`cat ${home}/.claude/settings.json`)).ruleId, "secret.claude");
    assert.equal(blocked(shell(`cat ${home}/.config/opencode/opencode.jsonc`)).ruleId, "secret.opencode");
  });

  it("lets a project's .claude / .config dirs through (Claude-Code-compat repos)", () => {
    // The plan means the HOME credential dirs, not a repo-local .claude/.
    for (const command of [
      "cat .claude/commands/deploy.md",
      "cat .claude/settings.json",
      "cat config/.claude/notes.md",
      "cat .config/opencode/opencode.jsonc",
    ]) {
      assert.equal(secretVerdict(shell(command)).block, false, command);
    }
    // File tools too.
    assert.equal(secretVerdict(fileTool("read", ".claude/commands/deploy.md")).block, false);
    // The global rules still fire on the same paths' key-ish names.
    assert.equal(blocked(shell("cat .claude/key.pem")).ruleId, "secret.pem");
  });
});

describe("metadata stays allowed (cc-safety-net RR-10)", () => {
  it("ls/stat/test/find/file never block, even on secret paths", () => {
    for (const command of [
      "ls ~/.ssh",
      "ls -la ~/.ssh",
      "ls .env",
      "stat .env",
      "stat ~/.ssh/id_rsa",
      "test -e .env",
      "[ -f .env ]",
      "[[ -f ~/.ssh/id_rsa ]]",
      "file .env",
      "find . -name .env",
      "ls ~/.aws",
      "ls ~/.claude",
      "du -sh .ssh",
    ]) {
      assert.equal(secretVerdict(shell(command)).block, false, command);
    }
  });
});

describe("chained and piped forms", () => {
  it("catches secret paths in chains and pipes (segment split, bounded)", () => {
    for (const command of [
      "git status && cat .env",
      "cat .env | grep key",
      "cd /repo; source .env",
      "echo hi | tee .env.local",
    ]) {
      assert.ok(blocked(shell(command)).ruleId.length > 0, command);
    }
  });

  it("catches secret paths inside command substitutions (Step 3 normalizer)", () => {
    for (const command of [
      "echo $(cat .env)",
      "git status && cat .env.local",
      'bash -c "less .env.production"',
      "echo $(bash -c 'cat ~/.ssh/id_rsa')",
    ]) {
      assert.ok(blocked(shell(command)).ruleId.length > 0, command);
    }
  });
});

describe("request shapes", () => {
  it("is silent on delegation, empty resources, and non-file/non-shell actions", () => {
    assert.equal(secretVerdict({ action: "task", resources: ["do research"] }).block, false);
    assert.equal(secretVerdict({ action: "subagent", resources: [] }).block, false);
    assert.equal(secretVerdict({ action: "shell", resources: [] }).block, false);
    assert.equal(secretVerdict({ action: "webfetch", resources: ["https://example.com/.env"] }).block, false);
  });

  it("returns empty ruleId/reason when not blocking", () => {
    assert.deepEqual(secretVerdict(shell("git status")), { block: false, ruleId: "", reason: "" });
  });
});
