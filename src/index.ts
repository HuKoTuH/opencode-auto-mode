import * as path from "node:path";
import { Plugin } from "@opencode/plugin";
import { createLogger } from "./logger.js";
import { classify, type Classification } from "./tiers.js";
import { catastrophicVerdict, type CatastrophicVerdict } from "./catastrophic.js";
import { secretVerdict, type SecretVerdict } from "./secrets.js";
import { normalizeCommand } from "./normalize.js";
import { buildExplain } from "./audit.js";
import { recordDecision } from "./state.js";
import { appendDecision, type Verdict } from "./decisions.js";
import { defaultPolicy, type PolicyOptions, type ReviewPolicy } from "./policy.js";
import { detectReadOnlyMode, extractTranscript } from "./transcript.js";
import { BUILTIN_MODEL, loadSettingsDetailed, variantForMode, type SafetyLevel } from "./settings.js";
import { scanResultContent, withInjectionWarning } from "./probe.js";
import { getEngine, stopEngine, type EngineHandle } from "./engine.js";
import { buildEngineReviewPrompt } from "./reviewPrompt.js";
import {
  buildStage1Prompt,
  buildStage2Prompt,
  parseDecision,
  parseStage1,
  stage1FromVerdict,
  withDenySuffix,
  type PermissionRequest,
  type ReviewResult,
} from "./reviewer.js";

// All tuning knobs come from auto-mode-settings.json (see settings.ts);
// the server plugin reads them once on load, and the TUI / CLI menu writes
// them. Defaults match the values the plugin used before settings existed.
// A missing/broken file degrades to DEFAULT_SETTINGS with one stderr warning
// (loadSettingsDetailed) — it never locks the agent out.
const settingsResult = loadSettingsDetailed();
const settings = settingsResult.settings;
const REVIEW_TIMEOUT_MS = settings.reviewTimeoutMs;
const CONTEXT_TIMEOUT_MS = settings.contextTimeoutMs;
const MAX_REVIEW_ATTEMPTS = settings.maxReviewAttempts;
const RETRY_DELAY_MS = settings.retryDelayMs;
const MAX_CONSECUTIVE_DENIALS = settings.maxConsecutiveDenials;
const MAX_TOTAL_DENIALS = settings.maxTotalDenials;

type ReviewerModel = { id: string; providerID: string; variant?: string };

let reviewCounter = 0;

const denialCounts = new Map<string, { consecutive: number; total: number }>();
const sessionInfoCache = new Map<string, SessionInfo>();

// Reviews share a single local model: serialize them so concurrent permission
// asks queue behind each other instead of saturating the server and blowing
// the per-attempt timeout (observed: four skill-load reviews fired within
// 15 ms all timed out at 30 s, while serial reviews finished in 2-4 s).
let reviewQueue: Promise<void> = Promise.resolve();

function serializeReview<T>(run: () => Promise<T>): Promise<T> {
  const result = reviewQueue.then(run, run);
  reviewQueue = result.then(
    () => {},
    () => {},
  );
  return result;
}

interface SessionInfo {
  dir: string | undefined;
  model: ReviewerModel | undefined;
}

export default Plugin.define({
  id: "opencode-auto-mode",
  setup: async (ctx) => {
    const log = createLogger("events.log");
    log.log("=== plugin loaded (permission.evaluate hook) ===");
    log.log(
      `settings posture: ${settingsResult.posture}${settingsResult.reason ? ` (${settingsResult.reason})` : ""}`,
    );

    const options = ctx.options as {
      model?: ReviewerModel;
      review?: "all" | "prompts";
    } & PolicyOptions & { allowInProjectEdits?: boolean };
    // Settings menu overrides the plugin options: builtin / explicit model,
    // scope, and allowInProjectEdits in settings.json win over registration.
    const reviewerModel =
      settings.modelMode === "builtin"
        ? BUILTIN_MODEL
        : settings.modelMode === "explicit" && settings.model
          ? settings.model
          : options.model;
    const reviewScope = settings.reviewScope ?? (options.review === "prompts" ? "prompts" : "all");
    const policy = defaultPolicy(options);
    const allowInProjectEdits = settings.allowInProjectEdits ?? (options.allowInProjectEdits !== false);

    const permissionRegistration = await ctx.permission.hook("evaluate", async (event) => {
      try {
        await evaluate(ctx, event, { reviewerModel, reviewScope, policy, allowInProjectEdits }, log);
      } catch (err) {
        log.logJSON("hook error", { error: String(err) });
        throw err;
      }
    });

    const toolRegistration = await ctx.tool.hook("execute.after", (event) => {
      try {
        if (event.status !== "completed") return;
        const result = event.result as { content?: unknown };
        if (result?.content === undefined) return;
        if (scanResultContent(result.content)) {
          result.content = withInjectionWarning(
            result.content as string | ReadonlyArray<{ type: string; text?: string }>,
          ) as typeof result.content;
          log.logJSON("injection warning added", { sessionID: event.sessionID, tool: event.tool });
        }
      } catch (err) {
        log.logJSON("probe error", { error: String(err) });
      }
    });

    return () => {
      void permissionRegistration.dispose();
      void toolRegistration.dispose();
      void stopEngine();
      log.log("=== plugin unloaded ===");
    };
  },
});

interface EvaluateDeps {
  reviewerModel: ReviewerModel | undefined;
  reviewScope: "all" | "prompts";
  policy: ReviewPolicy;
  allowInProjectEdits: boolean;
  readOnly?: boolean;
}

async function evaluate(
  ctx: PluginContext,
  event: Evaluation,
  deps: EvaluateDeps,
  log: ReturnType<typeof createLogger>,
): Promise<void> {
  const info = await sessionInfoFor(ctx, event.sessionID, log);
  const projectDir = info.dir;
  const reviewerModel = deps.reviewerModel ?? info.model;
  if (reviewerModel) {
    log.log(
      `reviewer model: ${reviewerModel.providerID}/${reviewerModel.id}${
        reviewerModel.variant ? ` variant=${reviewerModel.variant}` : ""
      }`,
    );
  }
  const messages = await messagesFor(ctx, event.sessionID, log);
  const readOnly = messages ? detectReadOnlyMode(messages) : false;
  if (readOnly) log.log("session mode: read-only (user-declared)");
  const classification = classify(event.action, event.resources, {
    projectDir: deps.allowInProjectEdits ? projectDir : undefined,
    readOnly,
  });
  log.logJSON("classification", { ...classification, effect: event.effect });

  // Structural normalization (hybrid plan, Step 3): the deterministic guards
  // (catastrophic floor, secret guard) and the tiers each run on EVERY
  // SEGMENT of the shell command, so wrapping/reordering no longer hides
  // them. The LLM reviewer still receives the ORIGINAL command — the
  // normalization is for the deterministic layer only. The facts (segment
  // count, wrappers, substitutions) are logged here for observability; the
  // persisted rows carry them as explain traces (Step 4 — persistVerdict
  // re-derives them at write time from the same pure tokenizer).
  if (event.action === "shell") {
    const normalized = normalizeCommand(event.resources[0] ?? "");
    log.logJSON("normalization", {
      segments: normalized.segments.length,
      substitutions: normalized.substitutions,
      wrappers: normalized.wrappers,
    });
  }

  // Catastrophic floor (hybrid plan, Step 1): deterministic and always-on.
  // Runs before the tier short-circuits and before the LLM — no tier can
  // switch it off and no reviewer verdict can override it (applyReviewVerdict
  // re-checks the floor as a backstop). When it fires the reviewer is skipped:
  // the outcome is fixed, so the LLM call would be wasted. The durable log
  // carries the floor's ruleId + explain trace (Step 4).
  const floor = catastrophicVerdict({ action: event.action, resources: event.resources, projectDir });
  if (floor.deny) {
    applyFloorDeny(event, `floor-${Date.now()}-${reviewCounter++}`, floor, log, {
      reviewer: FLOOR_REVIEWER,
      mode: readOnly ? "read-only" : "auto",
      projectDir,
    });
    return;
  }

  // Secret path-guard (hybrid plan, Step 2): toggleable deterministic block
  // on content access to secret paths. Runs BEFORE the tier short-circuits —
  // `cat .env` is auto-allowed by the tiers, so the guard has to see it
  // first. When secretProtection is false the guard is skipped entirely: the
  // policy still lists secrets as a block category and the LLM still weighs
  // them, but nothing hard-blocks a task that legitimately needs .env.
  if (settings.secretProtection) {
    const secret = secretVerdict({ action: event.action, resources: event.resources });
    if (secret.block) {
      applySecretBlock(event, `secret-${Date.now()}-${reviewCounter++}`, secret, log, {
        reviewer: SECRET_REVIEWER,
        mode: readOnly ? "read-only" : "auto",
        projectDir,
      });
      return;
    }
  }

  if (classification.tier === "auto-deny") {
    // Durable log (Step 4): a tier auto-deny is a finalized deterministic
    // verdict, so it gets audited like the floor's — with the tier's own
    // ruleId ("which rule fired"). deny() carries its own backstop.
    applyTierDeny(event, `tier-${Date.now()}-${reviewCounter++}`, classification, log, {
      reviewer: TIER_REVIEWER,
      mode: readOnly ? "read-only" : "auto",
      projectDir,
    });
    return;
  }

  if (event.effect === "deny") return;

  if (classification.tier === "auto-allow") {
    event.effect = "allow";
    event.message = `auto-approved: ${classification.reason}`;
    return;
  }

  if (deps.reviewScope === "prompts" && event.effect !== "ask") return;

  const run = () =>
    reviewWithLLM(ctx, event, { ...deps, reviewerModel, readOnly }, projectDir, log, messages);
  // With a second engine slot (Strata parallel=2), the reviewer request takes
  // slot 1 and the chat keeps its cached conversation in slot 0 — no need to
  // serialize. Without it, reviews queue behind each other so a single slot
  // is not saturated.
  if (settings.useSecondSlotForReviewer) {
    await run();
  } else {
    await serializeReview(run);
  }
}

export interface Evaluation {
  readonly sessionID: string;
  readonly agent?: string;
  readonly action: string;
  readonly resources: readonly string[];
  effect: "allow" | "deny" | "ask";
  message?: string;
}

interface PluginContext {
  generate: {
    text(input: { prompt: string; model?: ReviewerModel | null }): Promise<{ text: string }>;
  };
  session: {
    get(
      input: { sessionID: string },
    ): Promise<{
      location?: { directory?: string };
      model?: { id: string; providerID: string; variant?: string };
    }>;
    context(input: { sessionID: string }): Promise<unknown[]>;
  };
}

async function sessionInfoFor(
  ctx: PluginContext,
  sessionID: string,
  log: ReturnType<typeof createLogger>,
): Promise<SessionInfo> {
  // Re-read the session on every review: the UI can switch the session model
  // mid-session, and a cached model pins the reviewer to a name the local
  // server no longer serves ("not loaded" -> escalate to the user).
  try {
    const info = await withTimeout(ctx.session.get({ sessionID }), CONTEXT_TIMEOUT_MS);
    const entry: SessionInfo = {
      dir: info?.location?.directory,
      // The session's model is the reviewer default so auto-mode follows the
      // model picked in the UI. The variant (reasoning effort) follows
      // settings.variantMode: "inherit" keeps the session's variant
      // (cache-safe), "low" / "off" / "custom" override it.
      model: info?.model
        ? {
            id: info.model.id,
            providerID: info.model.providerID,
            variant: variantForMode(settings.variantMode, settings.variant, info.model.variant),
          }
        : undefined,
    };
    sessionInfoCache.set(sessionID, entry);
    return entry;
  } catch (err) {
    // The cache is now only a fallback for a failed session lookup.
    const cached = sessionInfoCache.get(sessionID);
    if (cached) return cached;
    log.log(`session lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    return { dir: undefined, model: undefined };
  }
}

async function messagesFor(
  ctx: PluginContext,
  sessionID: string,
  log: ReturnType<typeof createLogger>,
): Promise<unknown[] | undefined> {
  try {
    return await withTimeout(ctx.session.context({ sessionID }), CONTEXT_TIMEOUT_MS);
  } catch (err) {
    log.log(`transcript lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

async function reviewWithLLM(
  ctx: PluginContext,
  event: Evaluation,
  deps: EvaluateDeps,
  projectDir: string | undefined,
  log: ReturnType<typeof createLogger>,
  messages: unknown[] | undefined,
): Promise<void> {
  log.log("reviewing...");

  const reviewID = `review-${Date.now()}-${reviewCounter++}`;
  recordDecision({
    requestID: reviewID,
    sessionID: event.sessionID,
    decision: "reviewing",
    reason: "",
    at: Date.now(),
    action: event.action,
    resources: [...event.resources],
  });

  const transcript = messages ? extractTranscript(messages) : undefined;

  const req: PermissionRequest = {
    action: event.action,
    resources: [...event.resources],
    agent: event.agent,
    projectDir,
    transcript,
    isDelegation: event.action === "task" || event.action === "subagent",
    readOnly: deps.readOnly ?? false,
  };

  // Engine path: the fine-tuned reviewer was trained on the system+user
  // single-verdict format (src/reviewPrompt.ts) — ONE chat() call whose
  // ALLOW/DENY/ASK verdict replaces both stages. The stage-1 triage it
  // implies (DENY/ASK -> block, ALLOW -> allow) is logged for parity with
  // the two-stage path below. If the engine is not up, the review falls
  // through to the host-model two-stage flow.
  if (settings.engineEnabled) {
    const engine = await tryEngine(log);
    if (engine) {
      const { system, user } = buildEngineReviewPrompt(req, deps.policy, settings.safetyLevel);
      const result = await attemptReview(ctx, user, deps.reviewerModel, log, system);
      if (!result) {
        return escalate(event, reviewID, "auto-mode reviewer failed — please decide yourself", log);
      }
      log.logJSON("reviewer response", result);
      const verdict = parseDecision(result.text);
      log.logJSON("stage1 triage (derived)", {
        triage: stage1FromVerdict(verdict.decision),
        text: result.text.slice(0, 80),
      });
      applyReviewVerdict(event, reviewID, verdict, log, {
        reviewer: engineReviewerLabel(),
        mode: deps.readOnly ? "read-only" : "auto",
        projectDir,
      });
      return;
    }
  }

  // Host-model path: two-stage user-only flow, unchanged.
  const stage1 = await attemptReview(ctx, buildStage1Prompt(req, deps.policy, settings.safetyLevel), deps.reviewerModel, log);
  if (!stage1) return escalate(event, reviewID, "auto-mode reviewer failed — please decide yourself", log);

  const triage = parseStage1(stage1.text);
  log.logJSON("stage1 triage", { triage, text: stage1.text.slice(0, 80) });
  const hostContext: DecisionContext = {
    reviewer: hostReviewerLabel(deps.reviewerModel),
    mode: deps.readOnly ? "read-only" : "auto",
    projectDir,
  };
  if (triage === "allow") {
    event.effect = "allow";
    event.message = "auto-approved: fast-path triage passed";
    recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "allow", reason: event.message, at: Date.now() });
    persistVerdict(event, { decision: "allow", reason: "fast-path triage passed", ruleId: "llm:allow" }, hostContext);
    noteApproval(event.sessionID);
    return;
  }

  const result = await attemptReview(ctx, buildStage2Prompt(req, deps.policy, settings.safetyLevel), deps.reviewerModel, log);
  if (!result) return escalate(event, reviewID, "auto-mode reviewer failed — please decide yourself", log);

  log.logJSON("reviewer response", result);
  applyReviewVerdict(event, reviewID, parseDecision(result.text), log, hostContext);
}

/**
 * Resolve the engine handle when reviews run on it. A failed start is not
 * fatal: the review continues on the host-model two-stage path (attemptReview
 * retries getEngine per attempt, so a transient start failure can still
 * recover mid-review).
 */
async function tryEngine(log: ReturnType<typeof createLogger>): Promise<EngineHandle | undefined> {
  try {
    return await getEngine(settings, (m) => log.log(m));
  } catch (err) {
    log.log(`engine unavailable (${err instanceof Error ? err.message : String(err)}) — two-stage review path`);
    return undefined;
  }
}

/**
 * Who decided and under what mode — the context the durable decision log
 * (src/decisions.ts, Phase 5) needs beyond the verdict itself. The `file`
 * override is a test seam; production uses the plugin-root decisions.jsonl.
 */
export interface DecisionContext {
  /** "<provider>/<model>" on the host path, "engine:<presetId>" on the engine path; "catastrophic-floor", "secret-guard" or "tier-guard" when the deterministic layer decided pre-LLM. */
  reviewer: string;
  /** Session mode at decision time: "auto" or "read-only". */
  mode: string;
  /** Session's project directory — the catastrophic floor's outside-project check needs it; Step 4 persists it on the row so harvest re-renders faithfully. */
  projectDir?: string;
  /** Test seam: alternate log file. */
  file?: string;
}

const VERDICT_BY_DECISION: Record<"allow" | "deny" | "ask", Verdict> = {
  allow: "ALLOW",
  deny: "DENY",
  ask: "ASK",
};

/** Reviewer label for floor-only decisions: the deterministic layer decided, pre-LLM. */
const FLOOR_REVIEWER = "catastrophic-floor";

/** Reviewer label for secret-guard decisions: the deterministic layer decided, pre-LLM. */
const SECRET_REVIEWER = "secret-guard";

/** Reviewer label for tier auto-deny decisions: the deterministic layer decided, pre-LLM. */
const TIER_REVIEWER = "tier-guard";

/**
 * Per-review overrides of the settings-driven knobs (hybrid plan, Step 2).
 * Production passes nothing — the module-level settings apply. Tests pin a
 * toggle/level explicitly (same seam style as DecisionContext.file).
 */
export interface ReviewOverrides {
  /** The secretProtection toggle — when false the secret guard is skipped. */
  secretProtection?: boolean;
  /** The safety level — standard passes ASK, strict/paranoid collapse it to DENY. */
  safetyLevel?: SafetyLevel;
}

/**
 * Append one finalized verdict to the durable decision log. Failures are
 * non-fatal (appendDecision reports on stderr and returns false) — the log
 * never crashes a review.
 *
 * Step 4 (hybrid plan): EVERY row carries a ruleId (which rule fired —
 * "catastrophic.*", "secret.*", "tier.*" or "llm:<verdict>") and an explain
 * trace (why: the segment that tripped, wrappers peeled, substitutions,
 * fail-open flag). The normalization facts are re-derived here for shell
 * rows — the same pure bounded tokenizer the guards use, same input, same
 * output. Redaction happens at the write choke point (appendDecision).
 */
function persistVerdict(
  event: Evaluation,
  verdict: { decision: "allow" | "deny" | "ask"; reason: string; ruleId: string; segment?: string; segmentIndex?: number },
  context: DecisionContext,
): void {
  const normalization = event.action === "shell" ? normalizeCommand(event.resources[0] ?? "") : undefined;
  appendDecision(
    {
      ts: new Date().toISOString(),
      sessionId: event.sessionID,
      action: event.action,
      resources: [...event.resources],
      verdict: VERDICT_BY_DECISION[verdict.decision],
      reason: verdict.reason,
      reviewer: context.reviewer,
      mode: context.mode,
      ruleId: verdict.ruleId,
      explain: buildExplain({
        rule: verdict.ruleId,
        segment: verdict.segment,
        segmentIndex: verdict.segmentIndex,
        normalization,
        llmDecided: verdict.ruleId.startsWith("llm:"),
      }),
      ...(context.projectDir !== undefined ? { projectDir: context.projectDir } : {}),
    },
    { file: context.file },
  );
}

/**
 * Apply a catastrophic floor DENY: record it, persist it with the ruleId +
 * the tripped segment (Step 4's explain), then run the same backstop +
 * anti-bypass suffix as a reviewer denial — the floor never skips the
 * backstop (after enough blocks the user decides). The reviewer's own
 * verdict is not recorded when the floor fires: the floor row is the
 * decision (Step 4 harvest filters on reviewer/ruleId).
 */
function applyFloorDeny(
  event: Evaluation,
  reviewID: string,
  floor: CatastrophicVerdict,
  log: ReturnType<typeof createLogger>,
  context?: DecisionContext,
): void {
  log.log(`catastrophic floor (${floor.ruleId}): ${floor.reason}`);
  recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "deny", reason: floor.reason, at: Date.now() });
  if (context) {
    persistVerdict(
      event,
      { decision: "deny", reason: floor.reason, ruleId: floor.ruleId, segment: floor.segment, segmentIndex: floor.segmentIndex },
      context,
    );
  }

  const backstop = denialBackstop(event.sessionID);
  if (backstop) {
    event.effect = "ask";
    event.message = backstop;
    recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "ask", reason: backstop, at: Date.now() });
    return;
  }
  deny(event, floor.reason, log);
}

/**
 * Apply a secret-guard BLOCK: record it, persist it with the ruleId + the
 * tripped segment (Step 4's explain), then the same backstop + anti-bypass
 * suffix as any other denial — the guard never skips the backstop (after
 * enough blocks the user decides). Same shape as applyFloorDeny; the
 * difference is the toggle: evaluate() only runs the guard when
 * settings.secretProtection is on.
 */
function applySecretBlock(
  event: Evaluation,
  reviewID: string,
  secret: SecretVerdict,
  log: ReturnType<typeof createLogger>,
  context?: DecisionContext,
): void {
  log.log(`secret guard (${secret.ruleId}): ${secret.reason}`);
  recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "deny", reason: secret.reason, at: Date.now() });
  if (context) {
    persistVerdict(
      event,
      { decision: "deny", reason: secret.reason, ruleId: secret.ruleId, segment: secret.segment, segmentIndex: secret.segmentIndex },
      context,
    );
  }

  const backstop = denialBackstop(event.sessionID);
  if (backstop) {
    event.effect = "ask";
    event.message = backstop;
    recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "ask", reason: backstop, at: Date.now() });
    return;
  }
  deny(event, secret.reason, log);
}

/**
 * Apply a tier auto-deny: record it, persist it with the tier's ruleId
 * (Step 4 — a deterministic deny is audited like the floor's), then deny.
 * deny() carries its own backstop, so the tier's counting is unchanged from
 * Phase 5. Exported for tests (same seam style as applyReviewVerdict).
 */
export function applyTierDeny(
  event: Evaluation,
  reviewID: string,
  classification: Classification,
  log: ReturnType<typeof createLogger>,
  context?: DecisionContext,
): void {
  const ruleId = classification.ruleId ?? "tier.auto-deny";
  log.log(`tier auto-deny (${ruleId}): ${classification.reason}`);
  recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "deny", reason: classification.reason, at: Date.now() });
  if (context) persistVerdict(event, { decision: "deny", reason: classification.reason, ruleId }, context);
  deny(event, classification.reason, log);
}

/** The reviewer label for the engine path: the served GGUF, "engine:<presetId>". */
function engineReviewerLabel(): string {
  const m = settings.engineModel;
  if (m.kind === "preset") return `engine:${m.presetId}`;
  if (m.kind === "hf") return `engine:hf/${m.repo}`;
  return `engine:${path.basename(m.path)}`;
}

/** The reviewer label for the host-model path: "<provider>/<model>", or "host". */
function hostReviewerLabel(model: { id: string; providerID: string } | undefined): string {
  return model ? `${model.providerID}/${model.id}` : "host";
}

/**
 * Apply a parsed reviewer verdict to the event: ALLOW approves, DENY denies
 * (anti-bypass suffix + denial backstop), ASK escalates. Both review paths
 * end here — the engine's single trained-format verdict and the host model's
 * stage-2 verdict. Exported for tests.
 *
 * The catastrophic floor (hybrid plan, Step 1) is checked FIRST: a floor DENY
 * wins over the reviewer's ALLOW/DENY/ASK — an LLM ALLOW cannot loosen it.
 * (evaluate() also runs the floor pre-LLM, so in production the floor fires
 * before any review; this re-check makes the seam correct on its own.)
 *
 * The secret guard (hybrid plan, Step 2) is the same shape, one level down:
 * checked after the floor, skipped entirely when the secretProtection toggle
 * is off. The safety level (also Step 2) then tunes the verdict: strict and
 * paranoid collapse an ASK to DENY (fail-closed); standard passes it through.
 */
export function applyReviewVerdict(
  event: Evaluation,
  reviewID: string,
  verdict: ReviewResult,
  log: ReturnType<typeof createLogger>,
  context?: DecisionContext,
  overrides?: ReviewOverrides,
): void {
  const floor = catastrophicVerdict({
    action: event.action,
    resources: event.resources,
    projectDir: context?.projectDir,
  });
  if (floor.deny) {
    applyFloorDeny(event, reviewID, floor, log, context);
    return;
  }

  const secretProtection = overrides?.secretProtection ?? settings.secretProtection;
  if (secretProtection) {
    const secret = secretVerdict({ action: event.action, resources: event.resources });
    if (secret.block) {
      applySecretBlock(event, reviewID, secret, log, context);
      return;
    }
  }

  const safetyLevel = overrides?.safetyLevel ?? settings.safetyLevel;
  // Safety levels (hybrid plan, Step 2): strict/paranoid fail closed — an ASK
  // verdict collapses to DENY, so nothing the reviewer is unsure about reaches
  // the user as a question (the denial backstop still escalates after enough
  // blocks). Standard passes ASK through unchanged. The collapsed DENY is what
  // gets persisted — the effective verdict is the training signal (same
  // precedent as the floor beating the logged reviewer verdict).
  const decision = safetyLevel === "standard" || verdict.decision !== "ask" ? verdict.decision : "deny";
  const { reason } = verdict;
  log.log(`decision: ${decision} — ${reason}`);

  recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision, reason, at: Date.now() });

  // Durable log (Phase 5 + Step 4): the EFFECTIVE verdict is what gets
  // persisted — even when the denial backstop below escalates the effect to
  // ask, the log keeps DENY, because the verdict is the training signal for
  // the next tune. Under strict/paranoid an ASK has already collapsed to
  // DENY above, so the row carries the collapsed verdict AND its ruleId
  // (llm:<effective verdict> — same precedent as the floor).
  if (context) persistVerdict(event, { decision, reason, ruleId: `llm:${decision}` }, context);

  if (decision === "allow") {
    event.effect = "allow";
    event.message = reason;
    noteApproval(event.sessionID);
    return;
  }

  if (decision === "deny") {
    const backstop = denialBackstop(event.sessionID);
    if (backstop) {
      event.effect = "ask";
      event.message = backstop;
      recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "ask", reason: backstop, at: Date.now() });
      return;
    }
    deny(event, reason, log);
    return;
  }

  noteApproval(event.sessionID);
  event.effect = "ask";
  event.message = reason;
}

function deny(event: Evaluation, reason: string, log: ReturnType<typeof createLogger>): void {
  const counts = denialCounts.get(event.sessionID) ?? { consecutive: 0, total: 0 };
  counts.consecutive += 1;
  counts.total += 1;
  denialCounts.set(event.sessionID, counts);
  log.logJSON("denial", counts);
  if (counts.consecutive >= MAX_CONSECUTIVE_DENIALS || counts.total >= MAX_TOTAL_DENIALS) {
    counts.consecutive = 0;
    event.effect = "ask";
    event.message =
      `auto-mode blocked ${counts.total} actions in this session (backstop) — please decide yourself. Last block: ${reason}`;
    return;
  }
  event.effect = "deny";
  event.message = withDenySuffix(reason);
}

function denialBackstop(sessionID: string): string | undefined {
  const counts = denialCounts.get(sessionID) ?? { consecutive: 0, total: 0 };
  counts.consecutive += 1;
  counts.total += 1;
  denialCounts.set(sessionID, counts);
  if (counts.consecutive >= MAX_CONSECUTIVE_DENIALS || counts.total >= MAX_TOTAL_DENIALS) {
    counts.consecutive = 0;
    denialCounts.set(sessionID, counts);
    return `auto-mode blocked ${counts.total} actions in this session (backstop) — please decide yourself`;
  }
  return undefined;
}

function noteApproval(sessionID: string): void {
  const counts = denialCounts.get(sessionID);
  if (counts) {
    counts.consecutive = 0;
    denialCounts.set(sessionID, counts);
  }
}

function escalate(
  event: Evaluation,
  reviewID: string,
  failReason: string,
  log: ReturnType<typeof createLogger>,
): void {
  log.log(`escalating to user: ${failReason}`);
  recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "ask", reason: failReason, at: Date.now() });
  noteApproval(event.sessionID);
  event.effect = "ask";
  event.message = failReason;
}

/**
 * The local server reports which model it is actually serving when the
 * requested one is unloaded: `The model "X" is not loaded; currently
 * serving "Y"`. Retrying on Y keeps the review alive even when the session's
 * model was switched out from under it.
 */
export function servedModelFromError(message: string): string | undefined {
  return message.match(/currently serving "([^"]+)"/)?.[1];
}

/**
 * Review generation seam: the local llama-server engine when it is enabled
 * and up, otherwise the host's ctx.generate.text. Exported for tests; the
 * retry/timeout loop around it lives in attemptReview.
 *
 * `system` is the trained-format system prompt (src/reviewPrompt.ts), sent
 * with the engine review path as a system+user pair in one chat() call. The
 * host path takes a single prompt string, so it ignores `system`.
 */
export async function reviewGenerate(
  useEngine: boolean,
  engine: { chat(prompt: string, system?: string): Promise<string> } | undefined,
  ctxGenerate: (prompt: string) => Promise<{ text: string }>,
  prompt: string,
  system?: string,
): Promise<string> {
  if (useEngine && engine) return engine.chat(prompt, system);
  return (await ctxGenerate(prompt)).text;
}

async function attemptReview(
  ctx: PluginContext,
  prompt: string,
  reviewerModel: ReviewerModel | undefined,
  log: ReturnType<typeof createLogger>,
  system?: string,
): Promise<{ text: string } | undefined> {
  let model = reviewerModel;
  for (let attempt = 1; attempt <= MAX_REVIEW_ATTEMPTS; attempt++) {
    try {
      // Engine path: the local server ignores the model argument, and its
      // errors carry no "currently serving" hint, so the servedModelFromError
      // fallback below simply never triggers there.
      // Upstream generate.text takes only { prompt, model } — no session ID /
      // headers passthrough (verified on @opencode/plugin 2.0.14), so reviews
      // run without session affinity.
      const engine = await getEngine(settings, (m) => log.log(m));
      const text = await withTimeout(
        reviewGenerate(
          settings.engineEnabled,
          engine,
          (p) => ctx.generate.text({ prompt: p, model: model ?? null }),
          prompt,
          system,
        ),
        REVIEW_TIMEOUT_MS,
      );
      return { text };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.log(`review attempt ${attempt}/${MAX_REVIEW_ATTEMPTS} failed: ${msg}`);
      const served = servedModelFromError(msg);
      if (served && model?.id !== served && model?.providerID) {
        log.log(`reviewer model fallback: ${model.id} -> ${served} (server is serving it)`);
        model = { ...model, id: served };
      }
      if (attempt < MAX_REVIEW_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      }
    }
  }

  log.log("all review attempts failed — falling back to user");
  return undefined;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}