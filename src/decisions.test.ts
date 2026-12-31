import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DECISIONS_FILE,
  DECISIONS_MAX_BYTES,
  DECISIONS_MAX_ENTRIES,
  appendDecision,
  compactDecisionLog,
  readDecisionLog,
  type PersistedDecision,
} from "./decisions.js";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-decisions-"));
}

function row(overrides: Partial<PersistedDecision> = {}): PersistedDecision {
  return {
    ts: new Date().toISOString(),
    sessionId: "s1",
    action: "shell",
    resources: ["git status"],
    verdict: "ALLOW",
    reason: "safe read",
    reviewer: "engine:auto-mode-reviewer-0.6b",
    mode: "auto",
    ...overrides,
  };
}

describe("appendDecision", () => {
  it("appends one parseable JSON line per decision, oldest first", () => {
    const dir = tempDir();
    const file = path.join(dir, "decisions.jsonl");
    try {
      assert.equal(appendDecision(row({ reason: "first" }), { file }), true);
      assert.equal(appendDecision(row({ verdict: "DENY", reason: "second" }), { file }), true);
      const lines = fs.readFileSync(file, "utf8").trim().split("\n");
      assert.equal(lines.length, 2);
      const parsed = lines.map((l) => JSON.parse(l) as PersistedDecision);
      assert.equal(parsed[0].reason, "first");
      assert.equal(parsed[1].reason, "second");
      assert.equal(parsed[1].verdict, "DENY");
      assert.deepEqual(parsed[0].resources, ["git status"]);
      assert.equal(parsed[0].reviewer, "engine:auto-mode-reviewer-0.6b");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates missing directories and keeps unknown fields (forward compat)", () => {
    const dir = tempDir();
    const file = path.join(dir, "nested", "decisions.jsonl");
    try {
      const withExtra = { ...row(), ruleId: "R1", futureField: "kept" };
      assert.equal(appendDecision(withExtra, { file }), true);
      const [parsed] = readDecisionLog(file);
      assert.equal(parsed.ruleId, "R1");
      assert.equal(parsed.futureField, "kept");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts secret values before serialization (Step 4), keeps secret paths", () => {
    const dir = tempDir();
    const file = path.join(dir, "decisions.jsonl");
    try {
      const secretRow = row({
        resources: ["cat .env", "DB_PASSWORD=hunter2prod"],
        reason: "content access to secret path .env — password=hunter2prod in the operand",
        ruleId: "secret.dotenv",
        explain: { rule: "secret.dotenv", segment: "cat .env", facts: ["token=abc123456789XYZ seen"] },
      });
      assert.equal(appendDecision(secretRow, { file }), true);
      const [parsed] = readDecisionLog(file);
      assert.equal(parsed.resources[0], "cat .env"); // a path is not a secret
      assert.equal(parsed.resources[1], "DB_PASSWORD=[redacted]");
      assert.equal(parsed.reason, "content access to secret path .env — password=[redacted] in the operand");
      assert.equal(parsed.ruleId, "secret.dotenv");
      const explain = parsed.explain as { segment: string; facts: string[] };
      assert.equal(explain.segment, "cat .env");
      assert.equal(explain.facts[0], "token=[redacted] seen");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("write failure is non-fatal: returns false, does not throw", () => {
    const dir = tempDir();
    const blocker = path.join(dir, "blocker");
    fs.writeFileSync(blocker, "not a directory");
    try {
      // mkdir/append under a path that is a regular file must not throw.
      assert.equal(appendDecision(row(), { file: path.join(blocker, "decisions.jsonl") }), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("compactDecisionLog (cap)", () => {
  it("drops oldest entries past the entry cap, keeping the newest", () => {
    const dir = tempDir();
    const file = path.join(dir, "decisions.jsonl");
    try {
      for (let i = 1; i <= 5; i++) appendDecision(row({ reason: `r${i}` }), { file });
      const kept = compactDecisionLog(file, DECISIONS_MAX_BYTES, 2);
      assert.equal(kept, 2);
      const parsed = readDecisionLog(file);
      assert.deepEqual(
        parsed.map((p) => p.reason),
        ["r4", "r5"],
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drops oldest lines past the byte cap", () => {
    const dir = tempDir();
    const file = path.join(dir, "decisions.jsonl");
    try {
      for (let i = 1; i <= 4; i++) appendDecision(row({ reason: `r${i}`, resources: ["x".repeat(100)] }), { file });
      const lineBytes = Buffer.byteLength(JSON.stringify(row({ resources: ["x".repeat(100)] }))) + 1;
      // exactly two lines fit, three do not
      const kept = compactDecisionLog(file, lineBytes * 2 + 10, DECISIONS_MAX_ENTRIES);
      assert.equal(kept, 2);
      assert.deepEqual(
        readDecisionLog(file).map((p) => p.reason),
        ["r3", "r4"],
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readDecisionLog", () => {
  it("skips malformed lines and returns [] for a missing file", () => {
    const dir = tempDir();
    const file = path.join(dir, "decisions.jsonl");
    try {
      fs.writeFileSync(file, `${JSON.stringify(row())}\nnot json\n\n${JSON.stringify(row({ reason: "last" }))}\n`);
      const parsed = readDecisionLog(file);
      assert.equal(parsed.length, 2);
      assert.equal(parsed[1].reason, "last");
      assert.deepEqual(readDecisionLog(path.join(dir, "missing.jsonl")), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("decisions file location", () => {
  it("lives under the OS temp dir, outside the watched plugin root", () => {
    assert.equal(path.basename(DECISIONS_FILE), "decisions.jsonl");
    assert.equal(path.dirname(DECISIONS_FILE), path.join(os.tmpdir(), "opencode-auto-mode"));
    // The plugin root is watched: a write there reloads the plugin (dispose
    // stops llama-server), so the log must NOT sit in it.
    const pluginRoot = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
    assert.notEqual(path.dirname(DECISIONS_FILE), pluginRoot);
  });
});
