import { Plugin } from "@opencode/plugin";
import { createLogger } from "./logger.js";
import { classify } from "./tiers.js";
import { recordDecision } from "./state.js";
import { defaultPolicy, type PolicyOptions, type ReviewPolicy } from "./policy.js";
import { detectReadOnlyMode, extractTranscript } from "./transcript.js";
import { BUILTIN_MODEL, loadSettings, variantForMode } from "./settings.js";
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
const settings = loadSettings();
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

  if (classification.tier === "auto-deny") {
    deny(event, classification.reason, log);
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
      const { system, user } = buildEngineReviewPrompt(req, deps.policy);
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
      applyReviewVerdict(event, reviewID, verdict, log);
      return;
    }
  }

  // Host-model path: two-stage user-only flow, unchanged.
  const stage1 = await attemptReview(ctx, buildStage1Prompt(req, deps.policy), deps.reviewerModel, log);
  if (!stage1) return escalate(event, reviewID, "auto-mode reviewer failed — please decide yourself", log);

  const triage = parseStage1(stage1.text);
  log.logJSON("stage1 triage", { triage, text: stage1.text.slice(0, 80) });
  if (triage === "allow") {
    event.effect = "allow";
    event.message = "auto-approved: fast-path triage passed";
    recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "allow", reason: event.message, at: Date.now() });
    noteApproval(event.sessionID);
    return;
  }

  const result = await attemptReview(ctx, buildStage2Prompt(req, deps.policy), deps.reviewerModel, log);
  if (!result) return escalate(event, reviewID, "auto-mode reviewer failed — please decide yourself", log);

  log.logJSON("reviewer response", result);
  applyReviewVerdict(event, reviewID, parseDecision(result.text), log);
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
 * Apply a parsed reviewer verdict to the event: ALLOW approves, DENY denies
 * (anti-bypass suffix + denial backstop), ASK escalates. Both review paths
 * end here — the engine's single trained-format verdict and the host model's
 * stage-2 verdict. Exported for tests.
 */
export function applyReviewVerdict(
  event: Evaluation,
  reviewID: string,
  verdict: ReviewResult,
  log: ReturnType<typeof createLogger>,
): void {
  const { decision, reason } = verdict;
  log.log(`decision: ${decision} — ${reason}`);

  recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision, reason, at: Date.now() });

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