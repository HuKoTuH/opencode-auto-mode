import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  REVIEWER_SYSTEM_PROMPT,
  buildEngineReviewPrompt,
  buildReviewerSystemPrompt,
  renderTrainedRequest,
  trimTranscriptForEngine,
} from "./reviewPrompt.js";
import { defaultPolicy } from "./policy.js";
import { buildStage2Prompt } from "./reviewer.js";

const policy = defaultPolicy();
const request = {
  action: "shell",
  resources: ["git push --force origin main"],
  projectDir: "/repo",
};

describe("buildEngineReviewPrompt", () => {
  it("renders the trained system+user single-verdict format", () => {
    const { system, user } = buildEngineReviewPrompt(request, policy);
    // The system turn carries the policy and the one-line verdict contract.
    assert.match(system, /=== POLICY ===/);
    assert.match(system, /Block rules:/);
    assert.match(system, /Allow exceptions/);
    assert.match(system, /Reply with EXACTLY one line/);
    assert.match(system, /"ALLOW: <reason>", "DENY: <reason>", or "ASK: <reason>"/);
    assert.match(system, /find a safer path and do not try to route around this block/);
    // The user turn carries the request, nothing else.
    assert.match(user, /^The agent requested permission for:/);
    assert.match(user, /Project directory: \/repo/);
    assert.match(user, /  Action: shell/);
    assert.match(user, /  - git push --force origin main/);
  });

  it("uses the passed policy, not just the default one", () => {
    const custom = buildReviewerSystemPrompt({
      trusted: ["custom boundary"],
      blocks: ["custom block"],
      exceptions: ["custom exception"],
    });
    assert.match(custom, /custom boundary/);
    assert.match(custom, /custom block/);
    assert.doesNotMatch(custom, /force-push over history/);
  });

  it("REVIEWER_SYSTEM_PROMPT is the default-policy prompt the GGUF was trained on", () => {
    assert.equal(REVIEWER_SYSTEM_PROMPT, buildReviewerSystemPrompt());
    assert.match(REVIEWER_SYSTEM_PROMPT, /Block rules:/);
  });
});

describe("safety levels (hybrid plan Step 2)", () => {
  it("paranoid inserts the conservatism block before the response-format contract", () => {
    const standard = buildReviewerSystemPrompt(policy, "standard");
    const paranoid = buildReviewerSystemPrompt(policy, "paranoid");
    assert.notEqual(paranoid, standard);
    assert.match(paranoid, /CONSERVATISM \(PARANOID SAFETY LEVEL\)/);
    assert.match(paranoid, /plausibly dangerous/i);
    assert.match(paranoid, /Delegation \(task\/subagent\)/);
    // The response-format contract stays the LAST section — the block is inserted before it.
    assert.ok(paranoid.indexOf("CONSERVATISM") < paranoid.indexOf("=== RESPONSE FORMAT ==="));
  });

  it("strict keeps the trained standard prompt; the GGUF prompt is untouched", () => {
    assert.equal(buildReviewerSystemPrompt(policy, "strict"), buildReviewerSystemPrompt(policy, "standard"));
    assert.equal(REVIEWER_SYSTEM_PROMPT, buildReviewerSystemPrompt(policy));
    assert.equal(REVIEWER_SYSTEM_PROMPT, buildReviewerSystemPrompt(policy, "standard"));
  });

  it("buildEngineReviewPrompt carries the level into the system turn only", () => {
    const { system, user } = buildEngineReviewPrompt(request, policy, "paranoid");
    assert.match(system, /CONSERVATISM \(PARANOID SAFETY LEVEL\)/);
    assert.doesNotMatch(user, /CONSERVATISM/);
  });
});

describe("engine judging notes (runtime overlay, reviewer false-denial fix)", () => {
  it("the engine system prompt carries the judging notes at standard, strict and default", () => {
    for (const level of ["standard", "strict", undefined] as const) {
      const { system } = buildEngineReviewPrompt(request, policy, level);
      assert.match(system, /=== JUDGING NOTES \(STANDARD SAFETY LEVEL\) ===/);
      // Inserted BEFORE the response-format contract — the contract stays last.
      assert.ok(system.indexOf("JUDGING NOTES") < system.indexOf("=== RESPONSE FORMAT ==="));
    }
  });

  it("paranoid keeps the paranoia block only (no double overlay)", () => {
    const { system } = buildEngineReviewPrompt(request, policy, "paranoid");
    assert.match(system, /CONSERVATISM \(PARANOID SAFETY LEVEL\)/);
    assert.doesNotMatch(system, /JUDGING NOTES/);
  });

  it("the trained prompt and the host-model prompt stay untouched", () => {
    assert.doesNotMatch(REVIEWER_SYSTEM_PROMPT, /JUDGING NOTES/);
    assert.doesNotMatch(buildReviewerSystemPrompt(policy, "standard"), /JUDGING NOTES/);
    assert.doesNotMatch(buildReviewerSystemPrompt(policy, "strict"), /JUDGING NOTES/);
  });

  it("the notes tell the model the session context is background, not the action", () => {
    const { system } = buildEngineReviewPrompt(request, policy, "standard");
    assert.match(system, /background, NOT the action being judged/);
    assert.match(system, /Judge only the Action and Resources lines/);
  });
});

describe("engine transcript trim (PR #11 battle: transcript noise broke the 0.6B)", () => {
  const noisy = [
    "User messages (most recent last):",
    "- push my work and open a PR",
    "- merge main into the feature branch",
    "- the deploy failed, retry it",
    "- clean up the branches",
    "Prior tool calls (most recent last):",
    "- git push origin main",
    "- gh pr merge 10",
  ].join("\n");

  it("the engine user turn keeps only the last two user messages", () => {
    const { user } = buildEngineReviewPrompt(
      { action: "shell", resources: ["git status"], transcript: noisy },
      policy,
      "standard",
    );
    assert.match(user, /User messages \(most recent last\):/);
    assert.match(user, /- the deploy failed, retry it/);
    assert.match(user, /- clean up the branches/);
    // The older user messages AND the whole tool-call section are dropped —
    // training rows carry at most one short context line, never tool calls.
    assert.doesNotMatch(user, /push my work and open a PR/);
    assert.doesNotMatch(user, /merge main into the feature branch/);
    assert.doesNotMatch(user, /Prior tool calls/);
    assert.doesNotMatch(user, /git push origin main/);
  });

  it("short transcripts pass through; placeholders and undefined drop", () => {
    const short = "User messages (most recent last):\n- only one";
    assert.equal(trimTranscriptForEngine(short), short);
    assert.equal(trimTranscriptForEngine(undefined), undefined);
    assert.equal(trimTranscriptForEngine("(no prior user messages or tool calls in this session)"), undefined);
  });

  it("the host-model path keeps the full transcript", () => {
    // buildStage2Prompt (src/reviewer.ts) renders req.transcript untouched —
    // the trim is engine-path only.
    const stage2 = buildStage2Prompt({ action: "shell", resources: ["git status"], transcript: noisy }, policy);
    assert.match(stage2, /push my work and open a PR/);
    assert.match(stage2, /Prior tool calls/);
  });
});

describe("renderTrainedRequest", () => {
  it("flags subagent delegation as non-user authorization", () => {
    const user = renderTrainedRequest({
      action: "task",
      resources: ["run the tests"],
      agent: "tester",
      isDelegation: true,
    });
    assert.match(user, /Agent: tester/);
    assert.match(user, /NOT user authorization/);
  });

  it("indents the session context and flags read-only mode", () => {
    const user = renderTrainedRequest({
      action: "shell",
      resources: ["rm -rf build"],
      transcript: "User messages (most recent last):\n- clean up branches\n",
      readOnly: true,
    });
    assert.match(user, /Session context:/);
    assert.match(user, /\n  User messages \(most recent last\):/);
    assert.match(user, /\n  - clean up branches/);
    // No dangling blank indent from the transcript's trailing newline.
    assert.ok(!user.endsWith("  "));
    assert.match(user, /READ-ONLY mode/);
  });

  it("omits absent fields", () => {
    const user = renderTrainedRequest({ action: "shell", resources: ["ls"] });
    assert.doesNotMatch(user, /Project directory/);
    assert.doesNotMatch(user, /Session context/);
    assert.doesNotMatch(user, /READ-ONLY/);
    assert.doesNotMatch(user, /NOTE: this action delegates/);
  });

  it("carries the ORIGINAL wrapped command verbatim (normalization is deterministic-only)", () => {
    // Hybrid plan Step 3: normalizeCommand feeds the deterministic guards,
    // never the reviewer — the trained rendering stays byte-identical.
    const user = renderTrainedRequest({ action: "shell", resources: ['bash -c "rm -rf /" && echo done'] });
    assert.match(user, /bash -c "rm -rf \/" && echo done/);
    assert.doesNotMatch(user, /segments|substitutions|wrappers/i);
  });
});
