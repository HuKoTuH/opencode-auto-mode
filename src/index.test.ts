import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyReviewVerdict, reviewGenerate, type Evaluation } from "./index.js";
import { buildEngineReviewPrompt } from "./reviewPrompt.js";
import { parseDecision, stage1FromVerdict, type PermissionRequest } from "./reviewer.js";
import { defaultPolicy } from "./policy.js";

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
  it("escalates once the consecutive-denial limit is hit", () => {
    // Existing counting: a reviewer DENY passes through denialBackstop (+1)
    // and then deny (+1), so the limit (3) is reached on the second verdict.
    const sessionID = "s-backstop";
    const first = testEvent(sessionID);
    applyReviewVerdict(first, "r-backstop-0", parseDecision("DENY: risky"), log);
    assert.equal(first.effect, "deny");
    const second = testEvent(sessionID);
    applyReviewVerdict(second, "r-backstop-1", parseDecision("DENY: risky"), log);
    assert.equal(second.effect, "ask");
    assert.match(second.message ?? "", /backstop/);
  });
});
