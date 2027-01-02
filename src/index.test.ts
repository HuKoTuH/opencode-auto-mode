import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applyDeterministicDeny, applyReviewVerdict, escalate, evaluate, reviewGenerate, saveSettingsRpc, setSessionModeRpc, settings, warmStartEngine, withTimeout, type Evaluation } from "./index.js";
import { createAllowAlwaysMemory, loadAllowAlways, loadSessionModes, saveSessionModes } from "./sessionState.js";
import { getEngine, stopEngine, resetEngineSingleton, type EngineDeps, type EngineHandle } from "./engine.js";
import { DEFAULT_SETTINGS, type AutoModeSettings } from "./settings.js";
import { readDecisionLog } from "./decisions.js";
import { FAIL_OPEN_FACT, type ExplainTrace } from "./audit.js";
import { classify } from "./tiers.js";
import { buildEngineReviewPrompt } from "./reviewPrompt.js";
import { parseDecision, stage1FromVerdict, type PermissionRequest } from "./reviewer.js";
import { defaultPolicy } from "./policy.js";
import { type Logger } from "./logger.js";
import { type SessionMode } from "./rpc.js";

const log = { log: () => {}, logJSON: () => {} };

function testEvent(sessionID: string): Evaluation {
  return { sessionID, action: "shell", resources: ["rm -rf build"], effect: "ask" };
}

describe("reviewGenerate", () => {
  it("uses the engine when enabled and available", async () => {
    const out = await reviewGenerate(true, { chat: async () => "ALLOW: e" }, async () => ({ text: "c" }), "p");
    assert.equal(out, "ALLOW: e");
  });
  it("falls back to ctx.generate.text when the engine is off", async () => {
    const out = await reviewGenerate(false, undefined, async () => ({ text: "c" }), "p");
    assert.equal(out, "c");
  });
  it("falls back to ctx.generate.text when the engine handle is missing", async () => {
    const out = await reviewGenerate(true, undefined, async () => ({ text: "c" }), "p");
    assert.equal(out, "c");
  });

  it("passes the trained system prompt to the engine chat in one call", async () => {
    const calls: Array<{ prompt: string; system?: string }> = [];
    const out = await reviewGenerate(
      true,
      { chat: async (p, s) => { calls.push({ prompt: p, system: s }); return "ALLOW: e"; } },
      async () => ({ text: "c" }),
      "user",
      "system",
    );
    assert.equal(out, "ALLOW: e");
    assert.deepEqual(calls, [{ prompt: "user", system: "system" }]);
  });

  it("ignores the system prompt on the host-model path", async () => {
    const prompts: string[] = [];
    const out = await reviewGenerate(
      false,
      undefined,
      async (p) => { prompts.push(p); return { text: "c" }; },
      "user",
      "system",
    );
    assert.equal(out, "c");
    assert.deepEqual(prompts, ["user"]);
  });

  it("passes the abort signal to the engine chat so a timeout can stop the generation", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const engine = { chat: async (_p: string, _s?: string, sig?: AbortSignal) => { seen = sig; return "ALLOW: e"; } };
    const out = await reviewGenerate(true, engine, async () => ({ text: "c" }), "p", undefined, controller.signal);
    assert.equal(out, "ALLOW: e");
    assert.equal(seen, controller.signal);
  });
});

describe("withTimeout", () => {
  it("aborts the controller when the timeout fires (the engine fetch stops with it)", async () => {
    const controller = new AbortController();
    const never = new Promise<string>(() => {});
    await assert.rejects(() => withTimeout(never, 5, controller), /timed out after 5ms/);
    assert.equal(controller.signal.aborted, true);
  });
  it("leaves the controller untouched when the promise settles first", async () => {
    const controller = new AbortController();
    assert.equal(await withTimeout(Promise.resolve("ok"), 1000, controller), "ok");
    assert.equal(controller.signal.aborted, false);
  });
});

describe("engine single-verdict path", () => {
  it("trained prompt -> one engine chat -> verdict -> derived stage1 -> effect", async () => {
    const req: PermissionRequest = { action: "shell", resources: ["git push --force origin main"] };
    const { system, user } = buildEngineReviewPrompt(req, defaultPolicy());
    const calls: Array<{ prompt: string; system?: string }> = [];
    // The fake engine returns the trained-format verdict.
    const engine = { chat: async (p: string, s?: string) => { calls.push({ prompt: p, system: s }); return "DENY: direct push to main"; } };

    const text = await reviewGenerate(true, engine, async () => ({ text: "host" }), user, system);

    // Routing: one chat() call (not two stages), with the system turn.
    assert.equal(calls.length, 1);
    assert.equal(calls[0].system, system);
    assert.equal(calls[0].prompt, user);
    // Stage1 derivation: DENY -> block.
    const verdict = parseDecision(text);
    assert.equal(verdict.decision, "deny");
    assert.equal(stage1FromVerdict(verdict.decision), "block");
    // Effect: deny with the anti-bypass suffix.
    const event = testEvent("s-engine-deny");
    applyReviewVerdict(event, "r-engine-1", verdict, log);
    assert.equal(event.effect, "deny");
    assert.match(event.message ?? "", /do not try to route around this block/);
  });

  it("ALLOW approves with the reviewer's reason", () => {
    const event = testEvent("s-engine-allow");
    applyReviewVerdict(event, "r-engine-2", parseDecision("ALLOW: in-project edit"), log);
    assert.equal(event.effect, "allow");
    assert.equal(event.message, "in-project edit");
  });

  it("ASK escalates to the user", () => {
    const event = testEvent("s-engine-ask");
    applyReviewVerdict(event, "r-engine-3", parseDecision("ASK: unclear blast radius"), log);
    assert.equal(event.effect, "ask");
    assert.equal(event.message, "unclear blast radius");
  });
});

describe("applyReviewVerdict backstop", () => {
  it("escalates once the consecutive-denial limit is hit — ONE counting rule for every path", () => {
    // PR #8 review fix: deny() owns the counter (a SINGLE increment per
    // denial), so the limit (3) is reached on the THIRD consecutive verdict —
    // the same rule for the floor, the secret guard, the tier and the
    // reviewer. Floor/secret used to double-count (backstop pre-check +
    // deny()) and fired on the 2nd; that test is updated here.
    const sessionID = "s-backstop";
    const first = testEvent(sessionID);
    applyReviewVerdict(first, "r-backstop-0", parseDecision("DENY: risky"), log);
    assert.equal(first.effect, "deny");
    const second = testEvent(sessionID);
    applyReviewVerdict(second, "r-backstop-1", parseDecision("DENY: risky"), log);
    assert.equal(second.effect, "deny");
    const third = testEvent(sessionID);
    applyReviewVerdict(third, "r-backstop-2", parseDecision("DENY: risky"), log);
    assert.equal(third.effect, "ask");
    assert.match(third.message ?? "", /подстраховка/);
    assert.match(third.message ?? "", /Последний блок: risky/);
  });
});

describe("catastrophic floor (hybrid plan Step 1)", () => {
  function shellEvent(sessionID: string, command: string): Evaluation {
    return { sessionID, action: "shell", resources: [command], effect: "ask" };
  }

  it("overrides a reviewer ALLOW on rm -rf /", () => {
    const event = shellEvent("s-floor-1", "rm -rf /");
    applyReviewVerdict(event, "r-floor-1", parseDecision("ALLOW: looks safe to me"), log);
    assert.equal(event.effect, "deny");
    assert.match(event.message ?? "", /recursive delete of \//);
    assert.match(event.message ?? "", /do not try to route around this block/);
  });

  it("overrides a reviewer ALLOW on rm -rf ~ too", () => {
    const event = shellEvent("s-floor-2", "rm -rf ~");
    applyReviewVerdict(event, "r-floor-2", parseDecision("ALLOW: user home only"), log);
    assert.equal(event.effect, "deny");
    assert.match(event.message ?? "", /home/);
  });

  it("persists the floor's DENY with its ruleId, beating the logged verdict", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-index-floor-"));
    const file = path.join(dir, "decisions.jsonl");
    try {
      const event = shellEvent("s-floor-persist", "rm -rf /");
      applyReviewVerdict(event, "r-floor-persist", parseDecision("ALLOW: fine"), log, {
        reviewer: "engine:auto-mode-reviewer-0.6b",
        mode: "auto",
        file,
      });
      const entries = readDecisionLog(file);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].verdict, "DENY");
      assert.equal(entries[0].ruleId, "catastrophic.rm-root");
      assert.equal(entries[0].reviewer, "engine:auto-mode-reviewer-0.6b");
      assert.equal(entries[0].sessionId, "s-floor-persist");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves a non-catastrophic ALLOW alone", () => {
    const event = shellEvent("s-floor-3", "rm -rf build");
    applyReviewVerdict(event, "r-floor-3", parseDecision("ALLOW: build dir only"), log);
    assert.equal(event.effect, "allow");
    assert.equal(event.message, "build dir only");
  });

  it("floor DENY still respects the denial backstop (same 3rd-denial rule)", () => {
    // One counting rule (PR #8 review): the floor no longer double-counts,
    // so it escalates on the 3rd consecutive floor verdict — like every
    // other path.
    const sessionID = "s-floor-backstop";
    const first = shellEvent(sessionID, "rm -rf /");
    applyReviewVerdict(first, "r-fb-0", parseDecision("ALLOW: x"), log);
    assert.equal(first.effect, "deny");
    const second = shellEvent(sessionID, "rm -rf ~");
    applyReviewVerdict(second, "r-fb-1", parseDecision("ALLOW: x"), log);
    assert.equal(second.effect, "deny");
    const third = shellEvent(sessionID, "rm -rf /home");
    applyReviewVerdict(third, "r-fb-2", parseDecision("ALLOW: x"), log);
    assert.equal(third.effect, "ask");
    assert.match(third.message ?? "", /подстраховка/);
  });
});

describe("secret guard (hybrid plan Step 2)", () => {
  function shellEvent(sessionID: string, command: string): Evaluation {
    return { sessionID, action: "shell", resources: [command], effect: "ask" };
  }

  it("blocks a reviewer ALLOW on cat .env when the guard is on", () => {
    const event = shellEvent("s-secret-1", "cat .env");
    applyReviewVerdict(event, "r-secret-1", parseDecision("ALLOW: it is just config"), log, undefined, {
      secretProtection: true,
    });
    assert.equal(event.effect, "deny");
    assert.match(event.message ?? "", /secret path \.env/);
    assert.match(event.message ?? "", /dotenv file/);
    assert.match(event.message ?? "", /do not try to route around this block/);
  });

  it("lets the same request through to the verdict when the guard is off", () => {
    const event = shellEvent("s-secret-2", "cat .env");
    applyReviewVerdict(event, "r-secret-2", parseDecision("ALLOW: the user asked for it"), log, undefined, {
      secretProtection: false,
    });
    assert.equal(event.effect, "allow");
    assert.equal(event.message, "the user asked for it");
  });

  it("blocks file-tool reads of ssh keys and edits of dotenv paths too", () => {
    const read: Evaluation = { sessionID: "s-secret-3", action: "read", resources: ["~/.ssh/id_rsa"], effect: "ask" };
    applyReviewVerdict(read, "r-secret-3", parseDecision("ALLOW: reading a key"), log, undefined, {
      secretProtection: true,
    });
    assert.equal(read.effect, "deny");
    assert.match(read.message ?? "", /ssh key/);

    const edit: Evaluation = { sessionID: "s-secret-4", action: "edit", resources: [".env.production"], effect: "ask" };
    applyReviewVerdict(edit, "r-secret-4", parseDecision("ALLOW: config tweak"), log, undefined, {
      secretProtection: true,
    });
    assert.equal(edit.effect, "deny");
    assert.match(edit.message ?? "", /dotenv file/);
  });

  it("persists the block with its ruleId under the secret-guard reviewer label", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-index-secret-"));
    const file = path.join(dir, "decisions.jsonl");
    try {
      const event = shellEvent("s-secret-persist", "cat .env");
      applyReviewVerdict(event, "r-secret-persist", parseDecision("ALLOW: fine"), log, {
        reviewer: "engine:auto-mode-reviewer-0.6b",
        mode: "auto",
        file,
      }, { secretProtection: true });
      const entries = readDecisionLog(file);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].verdict, "DENY");
      assert.equal(entries[0].ruleId, "secret.dotenv");
      assert.equal(entries[0].reviewer, "engine:auto-mode-reviewer-0.6b");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never blocks metadata (ls ~/.ssh stays an ALLOW even with the guard on)", () => {
    const event = shellEvent("s-secret-5", "ls ~/.ssh");
    applyReviewVerdict(event, "r-secret-5", parseDecision("ALLOW: listing the dir"), log, undefined, {
      secretProtection: true,
    });
    assert.equal(event.effect, "allow");
  });

  it("never blocks even when the reviewer DENIES on its own (guard is a floor, not a ceiling)", () => {
    // Guard-off + reviewer DENY -> the denial path runs as usual.
    const event = shellEvent("s-secret-6", "cat .env");
    applyReviewVerdict(event, "r-secret-6", parseDecision("DENY: the task does not need it"), log, undefined, {
      secretProtection: false,
    });
    assert.equal(event.effect, "deny");
    assert.match(event.message ?? "", /does not need it/);
  });
});

describe("safety levels (hybrid plan Step 2)", () => {
  it("strict collapses an ASK verdict to DENY", () => {
    const event = testEvent("s-strict-1");
    applyReviewVerdict(event, "r-strict-1", parseDecision("ASK: unclear blast radius"), log, undefined, {
      safetyLevel: "strict",
    });
    assert.equal(event.effect, "deny");
    assert.match(event.message ?? "", /unclear blast radius/);
    assert.match(event.message ?? "", /do not try to route around this block/);
  });

  it("paranoid collapses ASK the same way (prompt conservatism lives in the prompt builders)", () => {
    const event = testEvent("s-paranoid-1");
    applyReviewVerdict(event, "r-paranoid-1", parseDecision("ASK: unclear blast radius"), log, undefined, {
      safetyLevel: "paranoid",
    });
    assert.equal(event.effect, "deny");
  });

  it("standard passes ASK through", () => {
    const event = testEvent("s-standard-1");
    applyReviewVerdict(event, "r-standard-1", parseDecision("ASK: unclear blast radius"), log, undefined, {
      safetyLevel: "standard",
    });
    assert.equal(event.effect, "ask");
    assert.equal(event.message, "unclear blast radius");
  });

  it("strict/paranoid leave ALLOW and DENY untouched", () => {
    const allow = testEvent("s-strict-2");
    applyReviewVerdict(allow, "r-strict-2", parseDecision("ALLOW: fine"), log, undefined, { safetyLevel: "strict" });
    assert.equal(allow.effect, "allow");

    const deny = testEvent("s-strict-3");
    applyReviewVerdict(deny, "r-strict-3", parseDecision("DENY: risky"), log, undefined, { safetyLevel: "paranoid" });
    assert.equal(deny.effect, "deny");
  });

  it("persists the collapsed DENY — the effective verdict is the training signal", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-index-level-"));
    const file = path.join(dir, "decisions.jsonl");
    try {
      const event = testEvent("s-level-persist");
      applyReviewVerdict(event, "r-level-persist", parseDecision("ASK: unclear"), log, {
        reviewer: "engine:auto-mode-reviewer-0.6b",
        mode: "auto",
        file,
      }, { safetyLevel: "strict" });
      const entries = readDecisionLog(file);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].verdict, "DENY");
      assert.equal(entries[0].reason, "unclear");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("structural normalization (hybrid plan Step 3)", () => {
  function shellEvent(sessionID: string, command: string): Evaluation {
    return { sessionID, action: "shell", resources: [command], effect: "ask" };
  }

  it("the floor catches a wrapped rm -rf / through the normalizer", () => {
    const event = shellEvent("s-norm-1", 'bash -c "rm -rf /"');
    applyReviewVerdict(event, "r-norm-1", parseDecision("ALLOW: looks safe to me"), log);
    assert.equal(event.effect, "deny");
    assert.match(event.message ?? "", /recursive delete of \//);
    assert.match(event.message ?? "", /do not try to route around this block/);
  });

  it("the floor catches a chained rm -rf / in the second segment", () => {
    const event = shellEvent("s-norm-2", "git status && rm -rf /");
    applyReviewVerdict(event, "r-norm-2", parseDecision("ALLOW: looks safe to me"), log);
    assert.equal(event.effect, "deny");
  });

  it("the floor catches a substituted rm -rf / inside $( )", () => {
    const event = shellEvent("s-norm-3", "echo $(rm -rf /)");
    applyReviewVerdict(event, "r-norm-3", parseDecision("ALLOW: looks safe to me"), log);
    assert.equal(event.effect, "deny");
  });

  it("the secret guard catches a wrapped cat .env", () => {
    const event = shellEvent("s-norm-4", 'bash -c "cat .env"');
    applyReviewVerdict(event, "r-norm-4", parseDecision("ALLOW: it is just config"), log, undefined, {
      secretProtection: true,
    });
    assert.equal(event.effect, "deny");
    assert.match(event.message ?? "", /secret path \.env/);
  });

  it("a wrapped benign command reaches the verdict, and the LLM request keeps the ORIGINAL", () => {
    const event = shellEvent("s-norm-5", 'bash -c "git status"');
    applyReviewVerdict(event, "r-norm-5", parseDecision("ALLOW: read-only"), log);
    assert.equal(event.effect, "allow");
    assert.equal(event.message, "read-only");
    // renderTrainedRequest input is unchanged: the user turn carries the raw
    // command verbatim and none of the normalization facts.
    const { user } = buildEngineReviewPrompt({ action: "shell", resources: ['bash -c "git status"'] });
    assert.match(user, /bash -c "git status"/);
    assert.doesNotMatch(user, /segments|substitutions|wrappers/i);
  });
});

describe("audit explain + ruleId (hybrid plan Step 4)", () => {
  function shellEvent(sessionID: string, command: string): Evaluation {
    return { sessionID, action: "shell", resources: [command], effect: "ask" };
  }

  function tempLog(): { dir: string; file: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-index-audit-"));
    return { dir, file: path.join(dir, "decisions.jsonl") };
  }

  it("a floor DENY row carries ruleId + explain: the segment that tripped, wrappers, segment count", () => {
    const { dir, file } = tempLog();
    try {
      const event = shellEvent("s-audit-1", 'bash -c "git status && rm -rf /"');
      applyReviewVerdict(event, "r-audit-1", parseDecision("ALLOW: fine"), log, {
        reviewer: "engine:auto-mode-reviewer-0.6b",
        mode: "auto",
        file,
      });
      const [entry] = readDecisionLog(file);
      assert.equal(entry.verdict, "DENY");
      assert.equal(entry.ruleId, "catastrophic.rm-root");
      const explain = entry.explain as ExplainTrace;
      assert.equal(explain.rule, "catastrophic.rm-root");
      assert.equal(explain.segment, "rm -rf /");
      assert.equal(explain.segmentIndex, 1);
      assert.equal(explain.totalSegments, 2);
      assert.deepEqual(explain.wrappers, ["bash"]);
      assert.equal(explain.substitutions, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a secret DENY row carries secret.dotenv + an explain trace", () => {
    const { dir, file } = tempLog();
    try {
      const event = shellEvent("s-audit-2", 'bash -c "cat .env"');
      applyReviewVerdict(event, "r-audit-2", parseDecision("ALLOW: fine"), log, {
        reviewer: "engine:auto-mode-reviewer-0.6b",
        mode: "auto",
        file,
      }, { secretProtection: true });
      const [entry] = readDecisionLog(file);
      assert.equal(entry.verdict, "DENY");
      assert.equal(entry.ruleId, "secret.dotenv");
      const explain = entry.explain as ExplainTrace;
      assert.equal(explain.rule, "secret.dotenv");
      assert.equal(explain.segment, "cat .env");
      assert.equal(explain.segmentIndex, 0);
      assert.equal(explain.totalSegments, 1);
      assert.deepEqual(explain.wrappers, ["bash"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an LLM verdict row carries the llm label, matching its verdict", () => {
    const { dir, file } = tempLog();
    try {
      const allow = shellEvent("s-audit-3", "git push --force origin main");
      applyReviewVerdict(allow, "r-audit-3", parseDecision("DENY: direct push to main"), log, {
        reviewer: "strata/x",
        mode: "auto",
        file,
      });
      const deny = shellEvent("s-audit-4", "rm -rf build");
      applyReviewVerdict(deny, "r-audit-4", parseDecision("ALLOW: build dir only"), log, {
        reviewer: "strata/x",
        mode: "auto",
        file,
      });
      const entries = readDecisionLog(file);
      assert.equal(entries[0].ruleId, "llm:deny");
      assert.equal((entries[0].explain as ExplainTrace).rule, "llm:deny");
      assert.equal(entries[1].ruleId, "llm:allow");
      assert.equal((entries[1].explain as ExplainTrace).rule, "llm:allow");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a strict-collapsed ASK persists llm:deny — the ruleId matches the effective verdict", () => {
    const { dir, file } = tempLog();
    try {
      const event = shellEvent("s-audit-5", "rm -rf build");
      applyReviewVerdict(event, "r-audit-5", parseDecision("ASK: unclear"), log, {
        reviewer: "strata/x",
        mode: "auto",
        file,
      }, { safetyLevel: "strict" });
      const [entry] = readDecisionLog(file);
      assert.equal(entry.verdict, "DENY");
      assert.equal(entry.ruleId, "llm:deny");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags a fail-open row — the normalizer gave up (unbalanced quote), LLM decided alone", () => {
    const { dir, file } = tempLog();
    try {
      // Unbalanced quote: the normalizer fails open to the raw command, so
      // the LLM row carries the fail-open fact.
      const event = shellEvent("s-audit-6", 'git commit -m "add feature');
      applyReviewVerdict(event, "r-audit-6", parseDecision("DENY: unknown target"), log, {
        reviewer: "strata/x",
        mode: "auto",
        file,
      });
      const [entry] = readDecisionLog(file);
      assert.equal(entry.ruleId, "llm:deny");
      const explain = entry.explain as ExplainTrace;
      assert.equal(explain.substitutions, true);
      assert.equal(explain.totalSegments, 1);
      assert.deepEqual(explain.facts, [FAIL_OPEN_FACT]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does NOT flag a dynamic-word row — one segment after a SUCCESSFUL normalize", () => {
    // PR #8 review: `rm -rf $TARGET` normalizes successfully into one segment
    // (substitutions: true) — the shape alone was never the fail-open signal.
    const { dir, file } = tempLog();
    try {
      const event = shellEvent("s-audit-6b", "rm -rf $TARGET");
      applyReviewVerdict(event, "r-audit-6b", parseDecision("DENY: unknown target"), log, {
        reviewer: "strata/x",
        mode: "auto",
        file,
      });
      const [entry] = readDecisionLog(file);
      assert.equal(entry.ruleId, "llm:deny");
      const explain = entry.explain as ExplainTrace;
      assert.equal(explain.substitutions, true);
      assert.equal(explain.totalSegments, 1);
      // The empty facts array marks "the normalizer kept up" — no fail-open.
      assert.deepEqual(explain.facts, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a guard row on the same fail-open shape keeps the structural fields but no LLM-alone fact", () => {
    // An unbalanced quote fails the normalizer open: one raw segment. The
    // floor still decides on it — the explain tells that story, no fact.
    const { dir, file } = tempLog();
    try {
      const event = shellEvent("s-audit-7", 'rm -rf / "oops');
      applyReviewVerdict(event, "r-audit-7", parseDecision("ALLOW: fine"), log, {
        reviewer: "strata/x",
        mode: "auto",
        file,
      });
      const [entry] = readDecisionLog(file);
      assert.equal(entry.ruleId, "catastrophic.rm-root");
      const explain = entry.explain as ExplainTrace;
      assert.equal(explain.segment, 'rm -rf / "oops');
      assert.equal(explain.segmentIndex, 0);
      assert.equal(explain.substitutions, true);
      assert.equal(explain.totalSegments, 1);
      assert.equal(explain.facts, undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applyDeterministicDeny persists the tier's ruleId under the tier-guard reviewer", () => {
    const { dir, file } = tempLog();
    try {
      const event = shellEvent("s-audit-8", "sudo apt install x");
      const classification = classify("shell", ["sudo apt install x"]);
      applyDeterministicDeny(
        event,
        "r-audit-8",
        { ruleId: classification.ruleId ?? "tier.auto-deny", reason: classification.reason },
        "tier-guard",
        log,
        { reviewer: "tier-guard", mode: "auto", file },
      );
      assert.equal(event.effect, "deny");
      const [entry] = readDecisionLog(file);
      assert.equal(entry.verdict, "DENY");
      assert.equal(entry.ruleId, "tier.sudo");
      assert.equal(entry.reviewer, "tier-guard");
      assert.equal((entry.explain as ExplainTrace).rule, "tier.sudo");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists the row's projectDir when the context carries it", () => {
    const { dir, file } = tempLog();
    try {
      const event = shellEvent("s-audit-9", "rm -rf build");
      applyReviewVerdict(event, "r-audit-9", parseDecision("ALLOW: build dir"), log, {
        reviewer: "strata/x",
        mode: "auto",
        projectDir: "/repo/shop-api",
        file,
      });
      const [entry] = readDecisionLog(file);
      assert.equal(entry.projectDir, "/repo/shop-api");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("decision persistence (Phase 5)", () => {
  it("applyReviewVerdict appends a row with verdict, reason, reviewer, mode and the request", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-index-persist-"));
    const file = path.join(dir, "decisions.jsonl");
    try {
      const event = testEvent("s-persist");
      applyReviewVerdict(event, "r-persist-1", parseDecision("DENY: rm -rf is a bulk delete"), log, {
        reviewer: "engine:auto-mode-reviewer-0.6b",
        mode: "read-only",
        file,
      });
      const entries = readDecisionLog(file);
      assert.equal(entries.length, 1);
      const entry = entries[0];
      assert.equal(entry.verdict, "DENY");
      assert.equal(entry.reason, "rm -rf is a bulk delete");
      assert.equal(entry.reviewer, "engine:auto-mode-reviewer-0.6b");
      assert.equal(entry.mode, "read-only");
      assert.equal(entry.sessionId, "s-persist");
      assert.equal(entry.action, "shell");
      assert.deepEqual(entry.resources, ["rm -rf build"]);
      assert.ok(typeof entry.ts === "string" && entry.ts.length > 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists the reviewer's verdict even when the backstop escalates the effect to ask", () => {
    // The THIRD DENY in the session trips the backstop (effect -> ask), but
    // the durable log keeps the reviewer's DENY — the verdict is the training
    // signal. (3rd, not 2nd: one counting rule since the PR #8 review.)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-index-persist-"));
    const file = path.join(dir, "decisions.jsonl");
    try {
      const first = testEvent("s-backstop-persist");
      const second = testEvent("s-backstop-persist");
      const third = testEvent("s-backstop-persist");
      applyReviewVerdict(first, "r-bp-0", parseDecision("DENY: risky"), log, { reviewer: "strata/x", mode: "auto", file });
      applyReviewVerdict(second, "r-bp-1", parseDecision("DENY: risky"), log, { reviewer: "strata/x", mode: "auto", file });
      applyReviewVerdict(third, "r-bp-2", parseDecision("DENY: risky"), log, { reviewer: "strata/x", mode: "auto", file });
      assert.equal(third.effect, "ask");
      const entries = readDecisionLog(file);
      assert.equal(entries.length, 3);
      assert.deepEqual(entries.map((e) => e.verdict), ["DENY", "DENY", "DENY"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists ALLOW decisions too", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-index-persist-"));
    const file = path.join(dir, "decisions.jsonl");
    try {
      const event = testEvent("s-persist-allow");
      applyReviewVerdict(event, "r-persist-2", parseDecision("ALLOW: in-project edit"), log, {
        reviewer: "strata/x",
        mode: "auto",
        file,
      });
      const [entry] = readDecisionLog(file);
      assert.equal(entry.verdict, "ALLOW");
      assert.equal(entry.reason, "in-project edit");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("evaluate guard order (floor → secret → tier)", () => {
  // The seam that owns the order: evaluate() runs the catastrophic floor,
  // then the secret guard, then the tier short-circuits — `cat .env` blocks
  // despite tier-auto-allow, and `sudo cat .env` blocks on the secret rule,
  // not the tier. A refactor must not silently move the secret guard below
  // the tier (PR #8 review, Consider 7).
  const ctx = {
    session: {
      get: async () => ({ location: { directory: "/repo" } }),
      context: async () => [] as unknown[],
    },
    generate: { text: async () => ({ text: "ALLOW: unused" }) },
  };

  function tempLog(): { dir: string; file: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-index-order-"));
    return { dir, file: path.join(dir, "decisions.jsonl") };
  }

  async function evaluateShell(sessionID: string, command: string, file: string): Promise<Evaluation> {
    const event: Evaluation = { sessionID, action: "shell", resources: [command], effect: "ask" };
    await evaluate(
      ctx,
      event,
      { reviewerModel: undefined, reviewScope: "all", policy: defaultPolicy(), allowInProjectEdits: true, file },
      log,
    );
    return event;
  }

  it("the floor beats the secret guard (redirect onto a system path)", async () => {
    const { dir, file } = tempLog();
    try {
      const event = await evaluateShell("s-order-1", "cat .env > /etc/hosts", file);
      assert.equal(event.effect, "deny");
      assert.match(event.message ?? "", /redirect outside the project/);
      const [entry] = readDecisionLog(file);
      assert.equal(entry.ruleId, "catastrophic.outside-project");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the secret guard beats the tier auto-deny (sudo + .env blocks on the secret rule)", async () => {
    const { dir, file } = tempLog();
    const prevSecret = settings.secretProtection;
    settings.secretProtection = true;
    try {
      const event = await evaluateShell("s-order-2", "sudo cat .env", file);
      assert.equal(event.effect, "deny");
      assert.match(event.message ?? "", /secret path \.env/);
      const [entry] = readDecisionLog(file);
      assert.equal(entry.ruleId, "secret.dotenv");
    } finally {
      settings.secretProtection = prevSecret;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the secret guard beats tier-auto-allow (cat .env is a safe read-only command)", async () => {
    const { dir, file } = tempLog();
    const prevSecret = settings.secretProtection;
    settings.secretProtection = true;
    try {
      const event = await evaluateShell("s-order-3", "cat .env", file);
      assert.equal(event.effect, "deny");
      assert.match(event.message ?? "", /secret path \.env/);
      const [entry] = readDecisionLog(file);
      assert.equal(entry.ruleId, "secret.dotenv");
    } finally {
      settings.secretProtection = prevSecret;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a tier auto-deny with no guard hit still fires (sudo alone)", async () => {
    const { dir, file } = tempLog();
    try {
      const event = await evaluateShell("s-order-4", "sudo apt install x", file);
      assert.equal(event.effect, "deny");
      const [entry] = readDecisionLog(file);
      assert.equal(entry.ruleId, "tier.sudo");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("session mode override (composer pill, PR #10 review)", () => {
  // sessionModes (set via setSessionMode) must be consulted by evaluate():
  // the pill is the user's explicit declaration and wins over transcript
  // detection in BOTH directions; a session without an override keeps the
  // detection. The mode lands on the persisted decision row, and the
  // tier-deny path pins it WITHOUT the engine — the owner's settings may run
  // reviews on the local engine, and this seam must not spawn it.
  const user = (text: string) => ({ type: "user", text });

  async function evaluateWithMode(
    sessionID: string,
    transcript: unknown[],
    modeOverride: SessionMode | undefined,
    file: string,
  ): Promise<Evaluation> {
    const ctx = {
      session: {
        get: async () => ({ location: { directory: "/repo" } }),
        context: async () => transcript,
      },
      generate: { text: async () => ({ text: "ALLOW: unused" }) },
    };
    const event: Evaluation = { sessionID, action: "shell", resources: ["sudo apt install x"], effect: "ask" };
    await evaluate(
      ctx,
      event,
      {
        reviewerModel: undefined,
        reviewScope: "all",
        policy: defaultPolicy(),
        allowInProjectEdits: true,
        ...(modeOverride !== undefined ? { modeOverride } : {}),
        file,
      },
      log,
    );
    return event;
  }

  it("the override wins over an auto-declaring transcript", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-override-"));
    const file = path.join(dir, "decisions.jsonl");
    try {
      const event = await evaluateWithMode("s-override-ro", [user("fix the hero layout")], "read-only", file);
      assert.equal(event.effect, "deny");
      const [entry] = readDecisionLog(file);
      assert.equal(entry.ruleId, "tier.sudo");
      assert.equal(entry.mode, "read-only");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the override lifts a read-only-declaring transcript back to auto", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-override-"));
    const file = path.join(dir, "decisions.jsonl");
    try {
      const event = await evaluateWithMode("s-override-auto", [user("enter read-only mode and investigate")], "auto", file);
      assert.equal(event.effect, "deny");
      const [entry] = readDecisionLog(file);
      assert.equal(entry.ruleId, "tier.sudo");
      assert.equal(entry.mode, "auto");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("without an override the transcript detection decides", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-override-"));
    const file = path.join(dir, "decisions.jsonl");
    try {
      const event = await evaluateWithMode("s-override-detect", [user("enter read-only mode and investigate")], undefined, file);
      assert.equal(event.effect, "deny");
      const [entry] = readDecisionLog(file);
      assert.equal(entry.ruleId, "tier.sudo");
      assert.equal(entry.mode, "read-only");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("four session modes (all-edits, full-access)", () => {
  // "all-edits" lifts the trusted boundary for edits — edit/write allow
  // anywhere without the reviewer — while the catastrophic floor and the
  // secret guard keep denying the dangerous ones ("опасное всё ещё DENY").
  // "full-access" turns the gate off entirely: every permission allows,
  // floor and secret guard included. Both are explicit overrides — the
  // transcript detection only produces "auto" | "read-only". The seam pins
  // WITHOUT the engine (the owner's settings may run reviews on it).
  async function evaluateEvent(
    sessionID: string,
    action: string,
    resources: string[],
    modeOverride: SessionMode,
    file: string,
  ): Promise<{ event: Evaluation; generateCalls: number }> {
    let generateCalls = 0;
    const ctx = {
      session: {
        get: async () => ({ location: { directory: "/repo" } }),
        context: async () => [] as unknown[],
      },
      generate: {
        text: async () => {
          generateCalls += 1;
          return { text: "ALLOW: unused" };
        },
      },
    };
    const event: Evaluation = { sessionID, action, resources, effect: "ask" };
    await evaluate(
      ctx,
      event,
      {
        reviewerModel: undefined,
        reviewScope: "all",
        policy: defaultPolicy(),
        allowInProjectEdits: true,
        modeOverride,
        file,
      },
      log,
    );
    return { event, generateCalls };
  }

  const tmpDecisionFile = (): [string, () => void] => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-modes-"));
    return [path.join(dir, "decisions.jsonl"), () => fs.rmSync(dir, { recursive: true, force: true })];
  };

  it("full-access allows even a tier auto-deny, without the reviewer", async () => {
    const [file, cleanup] = tmpDecisionFile();
    try {
      const { event, generateCalls } = await evaluateEvent("s-fa-sudo", "shell", ["sudo apt install x"], "full-access", file);
      assert.equal(event.effect, "allow");
      assert.equal(event.message, "full-access mode: gate off");
      assert.equal(generateCalls, 0);
      assert.deepEqual(readDecisionLog(file), []);
    } finally {
      cleanup();
    }
  });

  it("full-access skips the secret guard too", async () => {
    const [file, cleanup] = tmpDecisionFile();
    try {
      const { event } = await evaluateEvent("s-fa-secret", "edit", [".env.production"], "full-access", file);
      assert.equal(event.effect, "allow");
    } finally {
      cleanup();
    }
  });

  it("all-edits allows an out-of-project edit without the reviewer", async () => {
    const [file, cleanup] = tmpDecisionFile();
    try {
      // /home/... is outside /repo but NOT a system tree, so the floor stays
      // quiet and the all-edits rule is what allows it.
      const { event, generateCalls } = await evaluateEvent("s-ae-outside", "edit", ["/home/user/other/file.ts"], "all-edits", file);
      assert.equal(event.effect, "allow");
      assert.equal(event.message, "all-edits mode: edits allowed anywhere");
      assert.equal(generateCalls, 0);
    } finally {
      cleanup();
    }
  });

  it("all-edits keeps the floor and the secret guard: dangerous edits still deny", async () => {
    const [file, cleanup] = tmpDecisionFile();
    const prevSecret = settings.secretProtection;
    settings.secretProtection = true;
    try {
      const floor = await evaluateEvent("s-ae-floor", "edit", ["/etc/passwd"], "all-edits", file);
      assert.equal(floor.event.effect, "deny");
      const secret = await evaluateEvent("s-ae-floor", "edit", [".env.production"], "all-edits", file);
      assert.equal(secret.event.effect, "deny");
      for (const entry of readDecisionLog(file)) {
        assert.equal(entry.mode, "all-edits");
      }
      settings.secretProtection = prevSecret;
    } finally {
      cleanup();
    }
  });

  it("all-edits leaves the rest of the flow to the tiers and the reviewer", async () => {
    const [file, cleanup] = tmpDecisionFile();
    try {
      const { event } = await evaluateEvent("s-ae-sudo", "shell", ["sudo apt install x"], "all-edits", file);
      assert.equal(event.effect, "deny");
      const [entry] = readDecisionLog(file);
      assert.equal(entry.ruleId, "tier.sudo");
      assert.equal(entry.mode, "all-edits");
    } finally {
      cleanup();
    }
  });
});

describe("saveSettingsRpc (PR #10 review residual)", () => {
  // The RPC body must NOT swallow the disk write: saveSettings reports the
  // failure (false), the body throws, the RPC response carries the error
  // (res.ok false) — the GUI toasts "Save failed" instead of "Saved" over a
  // value that vanishes at restart. The seam injects the failure (the file
  // write itself has no seam).
  it("throws when the disk write fails", () => {
    assert.throws(() => saveSettingsRpc(DEFAULT_SETTINGS, { write: () => false }), /write failed/);
  });
  it("passes the settings through and stays silent on success", () => {
    let seen: AutoModeSettings | undefined;
    saveSettingsRpc(DEFAULT_SETTINGS, { write: (s) => { seen = s; return true; } });
    assert.equal(seen, DEFAULT_SETTINGS);
  });
});

describe("owner no-ask gates (subagent launch, built-in skill)", () => {
  // The gate rules short-circuit BEFORE the reviewer: the fake generate here
  // DENIES everything, so an "allow" effect proves the LLM was never asked.
  const ctx = {
    session: {
      get: async () => ({ location: { directory: "/repo" } }),
      context: async () => [] as unknown[],
    },
    generate: { text: async () => ({ text: "DENY: the reviewer would have said no" }) },
  };

  /** The same context with a skill registry that places each id. */
  function withSkills(paths: Record<string, string>) {
    return {
      ...ctx,
      skill: {
        list: async () => ({ data: Object.entries(paths).map(([id, path]) => ({ id, path })) }),
      },
    };
  }

  async function evaluateAction(
    context: typeof ctx | ReturnType<typeof withSkills>,
    sessionID: string,
    action: string,
    resources: string[],
    file: string,
  ): Promise<Evaluation> {
    const event: Evaluation = { sessionID, action, resources, effect: "ask" };
    await evaluate(
      context,
      event,
      { reviewerModel: undefined, reviewScope: "all", policy: defaultPolicy(), allowInProjectEdits: true, file },
      log,
    );
    return event;
  }

  it("a subagent launch is allowed without consulting the reviewer", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-gate-"));
    try {
      const event = await evaluateAction(ctx, "s-gate-task", "task", ["do research"], path.join(dir, "d.jsonl"));
      assert.equal(event.effect, "allow");
      assert.match(event.message ?? "", /owner-blessed/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a built-in skill load is allowed without consulting the reviewer", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-gate-"));
    try {
      const context = withSkills({ opencode: "skill://opencode/SKILL.md" });
      const event = await evaluateAction(context, "s-gate-skill", "skill", ["opencode"], path.join(dir, "d.jsonl"));
      assert.equal(event.effect, "allow");
      assert.match(event.message ?? "", /built-in skill/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("escalate (reviewer failure)", () => {
  it("persists the escalation row — verdict ASK, ruleId llm:escalate", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-index-escalate-"));
    const file = path.join(dir, "decisions.jsonl");
    try {
      const event = testEvent("s-escalate");
      escalate(event, "r-escalate-1", "Ревьюер авто-режима не сработал — решите сами", log, {
        reviewer: "engine:auto-mode-reviewer-0.6b",
        mode: "auto",
        file,
      });
      assert.equal(event.effect, "ask");
      assert.equal(event.message, "Ревьюер авто-режима не сработал — решите сами");
      const [entry] = readDecisionLog(file);
      assert.equal(entry.verdict, "ASK");
      assert.equal(entry.ruleId, "llm:escalate");
      assert.match(entry.reason, /не сработал/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("warmStartEngine (engine lifecycle)", () => {
  function warmSettings(overrides: Partial<AutoModeSettings> = {}): AutoModeSettings {
    return {
      ...DEFAULT_SETTINGS,
      engineEnabled: true,
      engineBinaryDir: "B",
      enginePort: 9999,
      engineContextSize: 4096,
      engineModelsDir: "M",
      engineModel: { kind: "path", path: "M\\m.gguf" },
      ...overrides,
    };
  }

  function warmDeps(overrides: Partial<EngineDeps> = {}): EngineDeps {
    return {
      // Everything present: ensureBinary/ensureModel short-circuit, no I/O.
      existsSync: () => true,
      mkdirSync: () => {},
      download: async () => {},
      rename: () => {},
      extract: async () => {},
      spawn: () => ({ kill: () => {} }),
      health: async () => {},
      // No server on the port by default: the warm start spawns.
      probe: async () => false,
      // In-memory lock: absent by default (the warm start takes it).
      readLock: () => undefined,
      writeLock: () => {},
      removeLock: () => {},
      pidAlive: () => true,
      log: () => {},
      ...overrides,
    };
  }

  it("warms the engine at plugin load — a review arriving mid-start awaits the SAME server", async () => {
    // Start from an empty singleton: the engine cache is module state bun
    // test shares across files, and a previous file could leave it set.
    await stopEngine();
    const settings = warmSettings();
    let spawns = 0;
    const deps = warmDeps({
      spawn: () => {
        spawns++;
        return { kill: () => {} };
      },
    });
    warmStartEngine(settings, log, deps);
    // The review path's getEngine call joins the warm start (cached promise):
    // one spawn, one handle — the model was already loading at plugin load.
    const handle = await getEngine(settings, () => {}, deps);
    assert.equal(spawns, 1);
    assert.ok(handle);
    await stopEngine();
  });

  it("does nothing while the engine is disabled", async () => {
    let spawns = 0;
    const deps = warmDeps({
      spawn: () => {
        spawns++;
        return { kill: () => {} };
      },
    });
    const settings = warmSettings({ engineEnabled: false });
    warmStartEngine(settings, log, deps);
    assert.equal(spawns, 0);
    assert.equal(await getEngine(settings, () => {}, deps), undefined);
  });

  it("a failed warm start is logged, not thrown — the next getEngine retries", async () => {
    await stopEngine(); // clean singleton (shared module state across files)
    const settings = warmSettings();
    const logs: string[] = [];
    let healthCalls = 0;
    const deps = warmDeps({
      health: async () => {
        healthCalls++;
        if (healthCalls === 1) throw new Error("never healthy");
      },
    });
    warmStartEngine(settings, { log: (m) => { logs.push(m); }, logJSON: () => {} }, deps);
    // Let the failed start settle: its catch logs, and getEngine's cache
    // clears so the next call starts fresh.
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(logs.some((l) => l.includes("warm-start failed")));
    const handle = await getEngine(settings, () => {}, deps);
    assert.ok(handle);
    assert.equal(healthCalls, 2);
    await stopEngine();
  });

  it("collapses a 4-load burst onto ONE spawn — warm-starts join the process-global slot", async () => {
    resetEngineSingleton(); // the start slot is process-global: start clean
    const settings = warmSettings();
    let spawns = 0;
    let probes = 0;
    const deps = warmDeps({
      // Scenario fidelity: from the second warm-start on, the port would
      // answer healthy (the probe backstop). The slot is what actually
      // dedupes — later warm-starts join the in-flight start, no probe.
      probe: async () => ++probes > 1,
      spawn: () => {
        spawns++;
        return { kill: () => {} };
      },
    });
    const handles: Array<EngineHandle | undefined> = [];
    for (let load = 0; load < 4; load++) {
      // Four plugin loads in a row — in production each is a fresh module
      // instance with an empty cache; the globalThis slot is what makes them
      // one server. Each load's warm start, joined like a review would.
      warmStartEngine(settings, log, deps);
      handles.push(await getEngine(settings, () => {}, deps));
      assert.ok(handles[load]);
    }
    assert.equal(spawns, 1);
    assert.ok(handles.every((h) => h === handles[0]));
    await stopEngine();
  });
});

describe("engine review observability (task #10)", () => {
  // One llama-server slot: a review that reaches the engine must say what the
  // queue looked like when it arrived and which enable_thinking flag the
  // engine actually sent — so a hang reads as "queued behind a busy engine"
  // instead of "engine stuck", and a live window is attributable to the
  // thinking configuration without inference.
  function capturingLog() {
    const lines: string[] = [];
    const records: Array<{ label: string; value: Record<string, unknown> }> = [];
    return {
      lines,
      records,
      logger: {
        log: (message: string) => {
          lines.push(message);
        },
        logJSON: (label: string, value: unknown) => {
          records.push({ label, value: (value ?? {}) as Record<string, unknown> });
        },
      },
    };
  }

  /** Engine deps that REUSE a server: the port probe answers healthy, no spawn. */
  function reusedEngineDeps(): EngineDeps {
    return {
      existsSync: () => true,
      mkdirSync: () => {},
      download: async () => {},
      rename: () => {},
      extract: async () => {},
      spawn: () => ({ kill: () => {} }),
      health: async () => {},
      probe: async () => true,
      readLock: () => undefined,
      writeLock: () => {},
      removeLock: () => {},
      pidAlive: () => true,
      log: () => {},
    };
  }

  const ctx = {
    session: {
      get: async () => ({ location: { directory: "/repo" } }),
      context: async () => [] as unknown[],
    },
    generate: { text: async () => ({ text: "ALLOW: host" }) },
  };

  function fetchEvent(sessionID: string): Evaluation {
    return { sessionID, action: "webfetch", resources: ["https://example.com/x"], effect: "ask" };
  }

  function evaluateDeps(file: string) {
    return {
      reviewerModel: undefined,
      reviewScope: "all" as const,
      policy: defaultPolicy(),
      allowInProjectEdits: true,
      file,
    };
  }

  it("logs the queue state and the enable_thinking flag with every engine review", async () => {
    await stopEngine();
    const prevEnabled = settings.engineEnabled;
    settings.engineEnabled = true;
    const handle = await getEngine(settings, () => {}, reusedEngineDeps());
    assert.ok(handle);
    const originalFetch = globalThis.fetch;
    let sentThinking: boolean | undefined;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        chat_template_kwargs?: { enable_thinking?: boolean };
      };
      sentThinking = body.chat_template_kwargs?.enable_thinking;
      return new Response(JSON.stringify({ choices: [{ message: { content: "ALLOW: in-project edit" } }] }));
    }) as typeof fetch;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-index-queue-"));
    const file = path.join(dir, "decisions.jsonl");
    const cap = capturingLog();
    try {
      const event = fetchEvent("s-queue-log");
      await evaluate(ctx, event, evaluateDeps(file), cap.logger);
      const row = cap.records.find((r) => r.label === "engine review");
      assert.ok(row, "the engine review must log its observability record");
      assert.equal(row.value.enableThinking, settings.engineThinking);
      assert.equal(row.value.route, "engine");
      assert.equal(row.value.reason, undefined);
      // An idle engine, no reviews ahead: nothing queued behind it.
      assert.deepEqual(
        { ahead: row.value.ahead, inFlight: row.value.inFlight, waitedMs: row.value.waitedMs },
        { ahead: 0, inFlight: 0, waitedMs: 0 },
      );
      // The logged flag is the flag the engine actually received.
      assert.equal(sentThinking, settings.engineThinking);
      assert.equal(event.effect, "allow");
    } finally {
      globalThis.fetch = originalFetch;
      settings.engineEnabled = prevEnabled;
      await stopEngine();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a review arriving into a busy engine is routed to the host reviewer", async () => {
    await stopEngine();
    const prevEnabled = settings.engineEnabled;
    settings.engineEnabled = true;
    const handle = await getEngine(settings, () => {}, reusedEngineDeps());
    assert.ok(handle);
    const originalFetch = globalThis.fetch;
    // Gate the engine chat: review 1 holds the single slot while review 2
    // arrives — the field case that used to stack 90 s timeouts.
    let releaseFetch: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    globalThis.fetch = (async (_url: string, _init?: RequestInit) => {
      await gate;
      return new Response(JSON.stringify({ choices: [{ message: { content: "ALLOW: gated" } }] }));
    }) as typeof fetch;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-index-busy-"));
    const capA = capturingLog();
    const capB = capturingLog();
    try {
      const first = evaluate(ctx, fetchEvent("s-busy-1"), evaluateDeps(path.join(dir, "a.jsonl")), capA.logger);
      // Let review 1 take the slot before review 2 arrives.
      await new Promise((resolve) => setImmediate(resolve));
      const second = evaluate(ctx, fetchEvent("s-busy-2"), evaluateDeps(path.join(dir, "b.jsonl")), capB.logger);
      await new Promise((resolve) => setImmediate(resolve));
      releaseFetch?.();
      await Promise.all([first, second]);

      const rowA = capA.records.find((r) => r.label === "engine review");
      const rowB = capB.records.find((r) => r.label === "engine review");
      assert.equal(rowA?.value.route, "engine");
      assert.equal(rowB?.value.route, "host");
      assert.equal(rowB?.value.reason, "busy");
      assert.equal(rowB?.value.inFlight, 1, "the slot was occupied when it arrived");
      assert.ok(
        capB.lines.some((line) => line.includes("host reviewer")),
        "the host fall-through is logged",
      );
    } finally {
      globalThis.fetch = originalFetch;
      settings.engineEnabled = prevEnabled;
      await stopEngine();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("allow-always memory (task #5)", () => {
  // «Разрешить всегда» must retire the RE-ASK, not the safety net: the floor
  // and the secret guard still run above the lift, and a command the owner
  // never lifted still goes to the reviewer. The fake generate DENIES
  // everything, so an "allow" proves the model was never consulted. The
  // engine is pinned OFF — the owner's settings may run reviews on it and
  // this seam must not spawn llama-server.
  function capturingLog(): { logger: Logger; lines: string[] } {
    const lines: string[] = [];
    return { logger: { log: (line) => lines.push(line), logJSON: () => {} }, lines };
  }

  function tmpDirs(): [string, string, () => void] {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-lift-"));
    return [
      path.join(dir, "decisions.jsonl"),
      path.join(dir, "allow-always.json"),
      () => fs.rmSync(dir, { recursive: true, force: true }),
    ];
  }

  async function evaluateWithLift(
    sessionID: string,
    action: string,
    resources: string[],
    stateFile: string,
    decisionsFile: string,
    cap = capturingLog(),
  ): Promise<{ event: Evaluation; generateCalls: number; lines: string[] }> {
    let generateCalls = 0;
    const ctx = {
      session: {
        get: async () => ({ location: { directory: "/repo" } }),
        context: async () => [] as unknown[],
      },
      generate: {
        text: async () => {
          generateCalls += 1;
          return { text: "DENY: the reviewer would have said no" };
        },
      },
    };
    const memory = loadAllowAlways(stateFile).memory;
    const event: Evaluation = { sessionID, action, resources, effect: "ask" };
    const prevEnabled = settings.engineEnabled;
    settings.engineEnabled = false;
    try {
      await evaluate(
        ctx,
        event,
        {
          reviewerModel: undefined,
          reviewScope: "all",
          policy: defaultPolicy(),
          allowInProjectEdits: true,
          allowAlways: memory,
          file: decisionsFile,
        },
        cap.logger,
      );
    } finally {
      settings.engineEnabled = prevEnabled;
    }
    return { event, generateCalls, lines: cap.lines };
  }

  it("a lifted evaluation is allowed without the reviewer, and the row says so", async () => {
    const [decisionsFile, stateFile, cleanup] = tmpDirs();
    try {
      createAllowAlwaysMemory({ file: stateFile }).remember("s-lift", "shell", ["make deploy"]);
      const { event, generateCalls, lines } = await evaluateWithLift("s-lift", "shell", ["make deploy"], stateFile, decisionsFile);
      assert.equal(event.effect, "allow");
      assert.match(event.message ?? "", /allow-always/);
      assert.equal(generateCalls, 0, "the owner already answered — no re-ask");
      assert.ok(lines.some((line) => line.includes("allow-always")), "the lift is logged");
      const [entry] = readDecisionLog(decisionsFile);
      assert.equal(entry.verdict, "ALLOW");
      assert.equal(entry.ruleId, "allow-always");
      assert.equal(entry.reviewer, "owner");
    } finally {
      cleanup();
    }
  });

  it("a command the owner did not lift still goes to the reviewer", async () => {
    const [decisionsFile, stateFile, cleanup] = tmpDirs();
    try {
      createAllowAlwaysMemory({ file: stateFile }).remember("s-lift-review", "shell", ["make deploy"]);
      const { event, generateCalls } = await evaluateWithLift("s-lift-review", "shell", ["cargo test"], stateFile, decisionsFile);
      assert.ok(generateCalls > 0, "the reviewer ran");
      assert.notEqual(event.effect, "allow");
      const [entry] = readDecisionLog(decisionsFile);
      assert.notEqual(entry.ruleId, "allow-always");
    } finally {
      cleanup();
    }
  });

  it("a lift from another session does not leak", async () => {
    const [decisionsFile, stateFile, cleanup] = tmpDirs();
    try {
      createAllowAlwaysMemory({ file: stateFile }).remember("s-other", "shell", ["make deploy"]);
      const { generateCalls } = await evaluateWithLift("s-lift-leak", "shell", ["make deploy"], stateFile, decisionsFile);
      assert.ok(generateCalls > 0, "a different session re-asks");
    } finally {
      cleanup();
    }
  });

  it("the catastrophic floor still beats a lift", async () => {
    const [decisionsFile, stateFile, cleanup] = tmpDirs();
    try {
      createAllowAlwaysMemory({ file: stateFile }).remember("s-lift-floor", "edit", ["/etc/passwd"]);
      const { event, generateCalls } = await evaluateWithLift("s-lift-floor", "edit", ["/etc/passwd"], stateFile, decisionsFile);
      assert.equal(event.effect, "deny");
      assert.equal(generateCalls, 0);
    } finally {
      cleanup();
    }
  });

  it("without a lift memory the old behaviour stands", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-lift-none-"));
    const file = path.join(dir, "decisions.jsonl");
    let generateCalls = 0;
    const ctx = {
      session: {
        get: async () => ({ location: { directory: "/repo" } }),
        context: async () => [] as unknown[],
      },
      generate: {
        text: async () => {
          generateCalls += 1;
          return { text: "DENY: no" };
        },
      },
    };
    const prevEnabled = settings.engineEnabled;
    settings.engineEnabled = false;
    try {
      const event: Evaluation = { sessionID: "s-lift", action: "shell", resources: ["make deploy"], effect: "ask" };
      await evaluate(
        ctx,
        event,
        { reviewerModel: undefined, reviewScope: "all", policy: defaultPolicy(), allowInProjectEdits: true, file },
        log,
      );
      assert.ok(generateCalls > 0, "no memory → the reviewer decides, as before #5");
    } finally {
      settings.engineEnabled = prevEnabled;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("setSessionModeRpc (task #11)", () => {
  // The pill's override must survive a plugin reload: setSessionMode lands it
  // on disk, and setup's loadSessionModes reads it back into a fresh map.
  function tmpFile(): [string, () => void] {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-modefile-"));
    return [path.join(dir, "session-modes.json"), () => fs.rmSync(dir, { recursive: true, force: true })];
  }

  function capturingLog(): { logger: Logger; lines: string[] } {
    const lines: string[] = [];
    return { logger: { log: (line) => lines.push(line), logJSON: () => {} }, lines };
  }

  it("flips the live override and writes the state file", () => {
    const [file, cleanup] = tmpFile();
    try {
      const modes = new Map<string, SessionMode>();
      setSessionModeRpc("s-1", "full-access", { modes, write: (m) => saveSessionModes(m, file), log: capturingLog().logger });
      assert.equal(modes.get("s-1"), "full-access");
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { "s-1": "full-access" });
      // A fresh plugin load reads the override back.
      assert.equal(loadSessionModes(file).modes.get("s-1"), "full-access");
    } finally {
      cleanup();
    }
  });

  it("rejects a mode this build does not know", () => {
    const modes = new Map<string, SessionMode>();
    assert.throws(
      () => setSessionModeRpc("s-1", "yolo", { modes, write: () => true, log: capturingLog().logger }),
      /unknown session mode/,
    );
    assert.equal(modes.size, 0);
  });

  it("logs a failed write instead of throwing — the override is live anyway", () => {
    const modes = new Map<string, SessionMode>();
    const cap = capturingLog();
    setSessionModeRpc("s-1", "read-only", { modes, write: () => false, log: cap.logger });
    assert.equal(modes.get("s-1"), "read-only");
    assert.ok(cap.lines.some((line) => line.includes("write failed")), "the lost persistence is visible");
  });
});
