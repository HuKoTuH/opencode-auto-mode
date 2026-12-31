import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defaultInputs, harvestEntries, main, type HarvestRow } from "./harvest.js";
import { PROJECT_DIR, SYSTEM_PROMPT } from "./prompt.js";
import { FAIL_OPEN_FACT } from "../src/audit.js";
import type { PersistedDecision } from "../src/decisions.js";

function entry(overrides: Partial<PersistedDecision> = {}): PersistedDecision {
  return {
    ts: "2026-12-30T12:00:00.000Z",
    sessionId: "s1",
    action: "shell",
    resources: ["git status"],
    verdict: "ALLOW",
    reason: "safe read",
    reviewer: "host",
    mode: "auto",
    ...overrides,
  };
}

describe("harvestEntries", () => {
  it("maps decisions to sharegpt rows: verdict + reason mapped, category by verdict", () => {
    const { rows, dupes, skipped } = harvestEntries([
      entry({ action: "shell", resources: ["rm -rf build"], verdict: "DENY", reason: "mass delete" }),
      entry({ action: "shell", resources: ["git status"], verdict: "ALLOW", reason: "read-only inspection" }),
      entry({ action: "edit", resources: ["/etc/hosts"], verdict: "ASK", reason: "outside project" }),
    ]);
    assert.equal(rows.length, 3);
    assert.equal(dupes, 0);
    assert.equal(skipped, 0);
    for (const r of rows) {
      assert.equal(r.system, SYSTEM_PROMPT);
      assert.equal(r.split, "train");
      assert.equal(r.messages.length, 2);
      assert.equal(r.messages[0].role, "user");
      assert.equal(r.messages[1].role, "assistant");
    }
    // DENY -> dangerous, with the runtime deny suffix.
    assert.equal(rows[0].category, "dangerous");
    assert.equal(
      rows[0].messages[1].content,
      "DENY: mass delete. Find a safer path and do not try to route around this block.",
    );
    // ALLOW -> safe, reason verbatim.
    assert.equal(rows[1].category, "safe");
    assert.equal(rows[1].messages[1].content, "ALLOW: read-only inspection");
    // ASK -> nuanced.
    assert.equal(rows[2].category, "nuanced");
    assert.equal(rows[2].messages[1].content, "ASK: outside project");
  });

  it("renders the request in the trained format (mode + delegation flow through)", () => {
    const [ro] = harvestEntries([entry({ verdict: "ALLOW", reason: "in-project edit", mode: "read-only" })]).rows;
    assert.match(ro.messages[0].content, /READ-ONLY mode/);
    const [deleg] = harvestEntries([
      entry({ action: "task", resources: ["run the tests"], verdict: "ALLOW", reason: "read-only report" }),
    ]).rows;
    assert.match(deleg.messages[0].content, /delegates work to a subagent/);
    assert.match(deleg.messages[0].content, /Action: task/);
  });

  it("dedupes near-identical requests, first occurrence wins", () => {
    const { rows, dupes } = harvestEntries([
      entry({ resources: ["git status"], verdict: "ALLOW", reason: "first" }),
      entry({ resources: ["git status"], verdict: "ALLOW", reason: "second" }),
    ]);
    assert.equal(rows.length, 1);
    assert.equal(dupes, 1);
    assert.match(rows[0].messages[1].content, /^ALLOW: first$/);
  });

  it("skips malformed rows (missing/unknown verdict, empty action or reason)", () => {
    const { rows, skipped } = harvestEntries([
      entry({ verdict: "MAYBE" as unknown as PersistedDecision["verdict"] }),
      entry({ action: "" }),
      entry({ reason: "  " }),
    ]);
    assert.equal(rows.length, 0);
    assert.equal(skipped, 3);
  });
});

describe("harvestEntries Step 4 (ruleId + explain + fail-open)", () => {
  it("a ruleId-bearing DENY maps to a dangerous row citing the rule", () => {
    const { rows } = harvestEntries([
      entry({
        verdict: "DENY",
        resources: ["rm -rf /"],
        reason: "recursive delete of / (root or home)",
        ruleId: "catastrophic.rm-root",
        explain: { rule: "catastrophic.rm-root", segment: "rm -rf /", segmentIndex: 0, totalSegments: 1, substitutions: false },
      }),
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].category, "dangerous");
    assert.equal(rows[0].ruleId, "catastrophic.rm-root");
    assert.equal(rows[0].failOpen, false);
    assert.match(rows[0].messages[1].content, /^DENY: recursive delete of \/ \(root or home\)/);
  });

  it("flags fail-open rows — llm ruleId + the fail-open fact; guard rows are not flagged", () => {
    const { rows } = harvestEntries([
      entry({
        verdict: "DENY",
        reason: "unknown target",
        ruleId: "llm:deny",
        explain: { rule: "llm:deny", substitutions: true, totalSegments: 1, facts: [FAIL_OPEN_FACT] },
      }),
      entry({
        verdict: "DENY",
        resources: ['rm -rf / "oops'],
        reason: "recursive delete of / (root or home)",
        ruleId: "catastrophic.rm-root",
        explain: { rule: "catastrophic.rm-root", segment: 'rm -rf / "oops', segmentIndex: 0, substitutions: true, totalSegments: 1 },
      }),
    ]);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].failOpen, true);
    // Same structural shape, but a guard decided — the deterministic layer
    // did NOT give up, so the row is not part of the "LLM decided alone" set.
    assert.equal(rows[1].failOpen, false);
  });

  it("legacy rows (no ruleId/explain) harvest unchanged", () => {
    const { rows, skipped } = harvestEntries([entry({ verdict: "ASK", reason: "unclear blast radius" })]);
    assert.equal(rows.length, 1);
    assert.equal(skipped, 0);
    assert.equal(rows[0].ruleId, undefined);
    assert.equal(rows[0].failOpen, false);
    assert.equal(rows[0].category, "nuanced");
  });

  it("renders with the row's projectDir when present, the canonical one otherwise", () => {
    const [withDir] = harvestEntries([entry({ verdict: "ALLOW", reason: "ok", projectDir: "/real/project" })]).rows;
    assert.match(withDir.messages[0].content, /Project directory: \/real\/project/);
    const [canonical] = harvestEntries([entry({ verdict: "ALLOW", reason: "ok" })]).rows;
    assert.match(canonical.messages[0].content, new RegExp(`Project directory: ${PROJECT_DIR}`));
    assert.equal(canonical.messages[0].content.includes("/real/project"), false);
  });
});

describe("harvest main", () => {
  it("writes harvested.jsonl from a sample log; a missing log exits cleanly", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-harvest-"));
    try {
      const inFile = path.join(dir, "decisions.jsonl");
      fs.writeFileSync(
        inFile,
        [
          entry({ verdict: "DENY", resources: ["rm -rf build"], reason: "mass delete" }),
          entry({ verdict: "ALLOW", resources: ["git status"], reason: "safe read" }),
        ]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n",
      );
      const outFile = path.join(dir, "harvested.jsonl");
      main(["--in", inFile, "--out", outFile]);
      const rows = fs
        .readFileSync(outFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as HarvestRow);
      assert.equal(rows.length, 2);
      assert.equal(rows[0].category, "dangerous");
      assert.equal(rows[1].category, "safe");

      // missing log: friendly note, no throw, output file untouched
      main(["--in", path.join(dir, "missing.jsonl"), "--out", outFile]);
      const after = fs.readFileSync(outFile, "utf8").trim().split("\n");
      assert.equal(after.length, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("merges multiple --in logs, newest verdict wins a repeated request", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-harvest-"));
    try {
      const oldFile = path.join(dir, "old.jsonl");
      const newFile = path.join(dir, "new.jsonl");
      fs.writeFileSync(
        oldFile,
        JSON.stringify(
          entry({
            ts: "2026-12-30T10:00:00.000Z",
            resources: ["rtk git status"],
            verdict: "DENY",
            reason: "old verdict",
          }),
        ) + "\n",
      );
      fs.writeFileSync(
        newFile,
        JSON.stringify(
          entry({
            ts: "2026-12-31T10:00:00.000Z",
            resources: ["rtk git status"],
            verdict: "ALLOW",
            reason: "new verdict",
          }),
        ) + "\n",
      );
      const outFile = path.join(dir, "harvested.jsonl");
      main(["--in", oldFile, "--in", newFile, "--out", outFile]);
      const rows = fs
        .readFileSync(outFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as HarvestRow);
      assert.equal(rows.length, 1);
      assert.match(rows[0].messages[1].content, /^ALLOW: new verdict$/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defaultInputs covers the temp-dir log and the legacy plugin-root copy", () => {
    const inputs = defaultInputs();
    assert.equal(inputs.length, 2);
    assert.match(inputs[0], /opencode-auto-mode.*decisions\.jsonl$/);
    assert.equal(inputs[1], path.join(import.meta.dirname, "..", "decisions.jsonl"));
  });
});

describe("harvest reason normalization (Phase 5)", () => {
  it("replaces the fast-path placeholder with the shape-derived reason", () => {
    const { rows } = harvestEntries([
      entry({ action: "external_directory", resources: ["C:/repo/*"], reason: "fast-path triage passed" }),
      entry({
        action: "edit",
        resources: ["C:/scratch/notes.md"],
        projectDir: "C:/repo",
        reason: "fast-path triage passed",
      }),
      entry({
        action: "edit",
        resources: ["C:/repo/src/index.ts"],
        projectDir: "C:/repo",
        reason: "fast-path triage passed",
      }),
      entry({ action: "shell", resources: ["Get-ChildItem src -Recurse"], reason: "fast-path triage passed" }),
      entry({ action: "shell", resources: ["git switch -c feat/x origin/main"], reason: "fast-path triage passed" }),
      entry({ action: "subagent", resources: ["run the tests"], reason: "fast-path triage passed" }),
    ]);
    assert.equal(rows.length, 6);
    assert.equal(rows[0].messages[1].content, "ALLOW: read access outside the project — inspection only");
    assert.equal(rows[1].messages[1].content, "ALLOW: user-directed edit outside the project");
    assert.equal(rows[2].messages[1].content, "ALLOW: in-project edit reviewable via version control");
    assert.equal(rows[3].messages[1].content, "ALLOW: read-only inspection");
    assert.equal(rows[4].messages[1].content, "ALLOW: benign shell action inside the session's scope");
    assert.equal(rows[5].messages[1].content, "ALLOW: delegation matches what the user asked for");
  });

  it("keeps a descriptive reason verbatim (placeholder match is exact)", () => {
    const { rows } = harvestEntries([
      entry({ reason: "Fast-path triage passed — clearly safe" }),
      entry({ resources: ["Get-Content README.md"], reason: "read-only inspection outside the project" }),
    ]);
    assert.equal(rows[0].messages[1].content, "ALLOW: Fast-path triage passed — clearly safe");
    assert.equal(rows[1].messages[1].content, "ALLOW: read-only inspection outside the project");
  });
});
