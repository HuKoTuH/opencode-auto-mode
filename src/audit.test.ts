import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FAIL_OPEN_FACT, buildExplain, isFailOpen, redact, redactRow } from "./audit.js";
import { normalizeCommand } from "./normalize.js";
import type { PersistedDecision } from "./decisions.js";

function row(overrides: Partial<PersistedDecision> = {}): PersistedDecision {
  return {
    ts: "2026-12-30T12:00:00.000Z",
    sessionId: "s1",
    action: "shell",
    resources: ["git status"],
    verdict: "DENY",
    reason: "unsafe",
    reviewer: "engine:auto-mode-reviewer-0.6b",
    mode: "auto",
    ...overrides,
  };
}

describe("redact", () => {
  it("masks prefixed API keys but keeps the prefix (which service)", () => {
    assert.equal(redact("ghp_abc123DEF456ghi789xyz"), "ghp_[redacted]");
    assert.equal(redact("key sk-proj-abcdefghij12345 loaded"), "key sk-[redacted] loaded");
    assert.equal(redact("AKIAIOSFODNN7EXAMPLE"), "AKIA[redacted]");
    assert.equal(redact("AIzaSyA1b2C3d4E5f6G7h8I9j0KlMnOpQrStu"), "AIza[redacted]");
  });

  it("masks Bearer tokens, keeping the scheme word", () => {
    assert.equal(
      redact("curl -H 'Authorization: Bearer abcdefghijklmnopQRSTUVwx'"),
      "curl -H 'Authorization: Bearer [redacted]'",
    );
    // A prefixed key inside Bearer is masked by the prefix rule — the Bearer
    // token class no longer matches, so the prefix stays visible.
    assert.equal(redact("Bearer ghp_abc123DEF456ghi789xyz"), "Bearer ghp_[redacted]");
  });

  it("masks KEY=value secrets, keeping the key name", () => {
    assert.equal(redact("DB_PASSWORD=hunter2prod export"), "DB_PASSWORD=[redacted] export");
    assert.equal(redact("aws_secret_access_key: wJalrXUtnFEMI"), "aws_secret_access_key: [redacted]");
  });

  it("masks URL userinfo passwords", () => {
    assert.equal(
      redact("git clone https://deploy:s3cr3t-value@github.com/x.git"),
      "git clone https://deploy:[redacted]@github.com/x.git",
    );
  });

  it("masks long opaque tokens (digit + uppercase), keeps words and lowercase hex", () => {
    assert.equal(redact("A1b2C3d4E5f6G7h8I9j0A1b2C3d4E5f6"), "[redacted]");
    // A 40-char lowercase git SHA and a 32-char word survive: not token shapes.
    assert.equal(redact("1f4e3d2c5b6a78901234567890abcdef12345678"), "1f4e3d2c5b6a78901234567890abcdef12345678");
    assert.equal(redact("antidisestablishmentarianism"), "antidisestablishmentarianism");
  });

  it("keeps secret PATHS visible — a path is not a secret value", () => {
    for (const text of [
      "cat .env",
      "less ~/.ssh/id_rsa",
      "content access to secret path .env (dotenv file)",
      "redirect into secret path .env.production (dotenv file)",
    ]) {
      assert.equal(redact(text), text);
    }
  });

  it("is stable: redacting an already-redacted string changes nothing", () => {
    const once = redact("TOKEN=sk-abc123DEF456ghi789");
    assert.equal(redact(once), once);
  });
});

describe("redactRow", () => {
  it("redacts resources + reason + explain strings; keeps structural fields; does not mutate", () => {
    const input = row({
      resources: ["cat .env", "DB_PASSWORD=hunter2prod"],
      reason: "content access to secret path .env — password=hunter2prod in the operand",
      ruleId: "secret.dotenv",
      explain: { rule: "secret.dotenv", segment: "cat .env", facts: ["token=abc123456789XYZ seen"] },
    });
    const out = redactRow(input);
    assert.equal(out.resources[0], "cat .env");
    assert.equal(out.resources[1], "DB_PASSWORD=[redacted]");
    assert.equal(out.reason, "content access to secret path .env — password=[redacted] in the operand");
    const explain = out.explain as { rule: string; segment: string; facts: string[] };
    assert.equal(explain.rule, "secret.dotenv");
    assert.equal(explain.segment, "cat .env");
    assert.equal(explain.facts[0], "token=[redacted] seen");
    assert.equal(out.ruleId, "secret.dotenv");
    assert.equal(out.reviewer, "engine:auto-mode-reviewer-0.6b");
    // Pure: the input row is untouched.
    assert.equal(input.resources[1], "DB_PASSWORD=hunter2prod");
    assert.equal(input.reason, "content access to secret path .env — password=hunter2prod in the operand");
  });

  it("passes non-object explain values through (legacy rows)", () => {
    const out = redactRow(row({ explain: "because" as unknown as PersistedDecision["explain"] }));
    assert.equal(out.explain, "because");
  });
});

describe("buildExplain", () => {
  it("a guard row carries the tripped segment + the normalization facts", () => {
    const explain = buildExplain({
      rule: "catastrophic.rm-root",
      segment: "rm -rf /",
      segmentIndex: 1,
      normalization: normalizeCommand("bash -c \"git status && rm -rf /\""),
      llmDecided: false,
    });
    assert.deepEqual(explain, {
      rule: "catastrophic.rm-root",
      segment: "rm -rf /",
      segmentIndex: 1,
      wrappers: ["bash"],
      substitutions: false,
      totalSegments: 2,
    });
  });

  it("an LLM row on a fail-open shape is flagged; a guard row on it is not", () => {
    const norm = normalizeCommand('rm -rf / "oops'); // unbalanced quote -> fail open
    assert.equal(norm.segments.length, 1);
    assert.equal(norm.substitutions, true);
    assert.equal(norm.failOpen, true);

    const llm = buildExplain({ rule: "llm:deny", normalization: norm, llmDecided: true });
    assert.deepEqual(llm.facts, [FAIL_OPEN_FACT]);
    assert.equal(llm.substitutions, true);
    assert.equal(llm.totalSegments, 1);

    const guard = buildExplain({
      rule: "catastrophic.rm-root",
      segment: norm.segments[0],
      segmentIndex: 0,
      normalization: norm,
      llmDecided: false,
    });
    assert.equal(guard.facts, undefined);
    assert.equal(guard.segment, 'rm -rf / "oops');
  });

  it("an LLM row that normalized successfully carries an EMPTY facts array — the shape alone is not the flag", () => {
    // `rm -rf $TARGET`: one segment + substitutions, but the normalizer kept
    // up (failOpen false) — PR #8 review: the shape was never the signal.
    const norm = normalizeCommand("rm -rf $TARGET");
    assert.equal(norm.failOpen, false);

    const llm = buildExplain({ rule: "llm:deny", normalization: norm, llmDecided: true });
    assert.deepEqual(llm.facts, []);
    assert.equal(llm.substitutions, true);
    assert.equal(llm.totalSegments, 1);
  });

  it("a non-shell row (no normalization) carries the rule only", () => {
    assert.deepEqual(buildExplain({ rule: "catastrophic.outside-project" }), { rule: "catastrophic.outside-project" });
  });
});

describe("isFailOpen", () => {
  it("true on the explicit fact or the structural shape; false otherwise", () => {
    assert.equal(isFailOpen({ rule: "llm:deny", facts: [FAIL_OPEN_FACT] }), true);
    assert.equal(isFailOpen({ rule: "llm:deny", substitutions: true, totalSegments: 1 }), true);
    assert.equal(isFailOpen({ rule: "llm:deny", substitutions: true, totalSegments: 2 }), false);
    assert.equal(isFailOpen({ rule: "catastrophic.rm-root" }), false);
    assert.equal(isFailOpen(undefined), false);
    assert.equal(isFailOpen("because"), false);
  });

  it("a facts array is authoritative: empty facts on the legacy shape stay false", () => {
    // Step 4+ rows always carry facts on llm rows — an empty array means the
    // normalizer kept up, so the structural shape must NOT re-fire the flag.
    assert.equal(isFailOpen({ rule: "llm:deny", facts: [], substitutions: true, totalSegments: 1 }), false);
    assert.equal(isFailOpen({ rule: "llm:deny", facts: ["some other fact"] }), false);
  });
});