import * as path from "node:path";
import { Plugin } from "@opencode/plugin";
import { createLogger } from "./logger.js";
import { classify } from "./tiers.js";
import { catastrophicVerdict } from "./catastrophic.js";
import { secretVerdict } from "./secrets.js";
import { normalizeCommand } from "./normalize.js";
import { buildExplain } from "./audit.js";
import { recordDecision } from "./state.js";
import { appendDecision, type Verdict } from "./decisions.js";
import { defaultPolicy, type PolicyOptions, type ReviewPolicy } from "./policy.js";
import { detectReadOnlyMode, extractTranscript } from "./transcript.js";
import {
  BUILTIN_MODEL,
  loadSettings,
  loadSettingsDetailed,
  saveSettings,
  variantForMode,
  type AutoModeSettings,
  type SafetyLevel,
} from "./settings.js";
import { AutoMode, SESSION_MODES, type SessionMode } from "./rpc.js";
import {
  foldPermissionEvent,
  loadAllowAlways,
  loadSessionModes,
  saveSessionModes,
  type AllowAlwaysMemory,
  type PendingAsk,
  type PermissionEvent,
  type SessionModesLoad,
} from "./sessionState.js";
import { scanResultContent, withInjectionWarning } from "./probe.js";
import {
  getEngine,
  stopEngine,
  PLUGIN_ROOT,
  createEngineQueue,
  routeEngineReview,
  attemptTimeoutMs,
  engineReviewRecord,
  type EngineDeps,
  type EngineHandle,
  type EngineQueueArrival,
  type EngineReviewBudget,
} from "./engine.js";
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
/** Exported as a TEST SEAM: the guard-order tests flip `secretProtection`
 * around it — the settings file is gitignored and differs per machine (the
 * owner's local copy may carry false while a clean clone gets the default). */
export const settings = settingsResult.settings;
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
// The queue also REPORTS itself (task #10): every review carries what the
// queue knew about it on arrival, which the engine path logs and the busy
// check uses to route a contended review to the host reviewer instead of
// stacking timeouts on the one llama-server slot.
const reviewQueue = createEngineQueue();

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
    // Guards the merge FORCED over the settings file (task #10 — the 0.6B
    // thinking guard). Logged here so an override is visible in events.log
    // instead of the effective setting silently differing from the file.
    for (const override of settingsResult.overrides) log.log(`settings: ${override}`);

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
    const policy = defaultPolicy({ ...options, trustOwnConfig: settings.trustOwnConfig });
    const allowInProjectEdits = settings.allowInProjectEdits ?? (options.allowInProjectEdits !== false);

    // Per-session mode override (the GUI composer pill). An explicit
    // setSessionMode wins over auto-detection until the user toggles again
    // or the server restarts; a session without an override uses transcript
    // detection exactly as before — the text-declaration patterns in
    // transcript.ts keep working only while no override is set.
    //
    // Task #11: the map is PERSISTED, not rebuilt empty on every plugin load —
    // the config watcher reloads the plugin on writes inside the watched dirs,
    // and each reload used to wipe the owner's mode mid-battle (the root cause
    // of "режим слетает"). Load the state file first; a missing or malformed
    // file degrades to an empty map (detection decides), and the outcome is
    // logged so a silent revert is diagnosable from events.log.
    const modesLoad: SessionModesLoad = loadSessionModes();
    const sessionModes = modesLoad.modes;
    log.log(
      modesLoad.problem === undefined
        ? `session modes restored: ${sessionModes.size} override(s)`
        : `session modes: ${modesLoad.problem} state file — starting empty`,
    );

    // Task #5 — «Разрешить всегда» sticks per session. The evaluate hook does
    // NOT carry the user's choice (PermissionEvaluation is the plugin's
    // one-way verdict channel); the choice arrives on the host's event bus as
    // permission.asked → permission.replied { reply: "once"|"always"|"reject"
    // }. Pump those events into the lift memory below, and consult it inside
    // evaluate() before the reviewer runs.
    const allowAlwaysLoad = loadAllowAlways();
    const allowAlways = allowAlwaysLoad.memory;
    log.log(
      allowAlwaysLoad.problem === undefined
        ? `allow-always restored: ${allowAlways.size()} lift(s)`
        : `allow-always: ${allowAlwaysLoad.problem} state file — starting empty`,
    );
    const pendingAsks = new Map<string, PendingAsk>();
    const eventsAbort = new AbortController();
    void pumpPermissionEvents(
      ctx.event.subscribe({ types: ["permission.asked", "permission.replied"], signal: eventsAbort.signal }),
      pendingAsks,
      allowAlways,
      log,
    );

    // Detection cache for getSessionMode (PR #10 review, item 5): the TUI
    // footer polls it every second and detection re-reads the whole session
    // context each tick. A short TTL keeps the label fresh enough (a new user
    // declaration surfaces within one TTL) while cutting the transcript reads
    // ~3x. An override set via setSessionMode always wins above the cache, so
    // a stale entry only delays the auto-declared label by at most the TTL.
    const MODE_CACHE_TTL_MS = 3000;
    const modeDetectionCache = new Map<string, { at: number; readOnly: boolean }>();

    const permissionRegistration = await ctx.permission.hook("evaluate", async (event) => {
      try {
        await evaluate(ctx, event, { reviewerModel, reviewScope, policy, allowInProjectEdits, modeOverride: sessionModes.get(event.sessionID), allowAlways }, log);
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

    // GUI bridge (gui/, the desktop window half): the settings page reads and
    // writes the settings file, the mode pill flips the override above, both
    // through Server.RpcAsync (the gui manifest declares `server-rpc`). The
    // tests never call setup(), so this registration is inert there.
    const rpcRegistration = await ctx.rpc.register(AutoMode, {
      getSettings: async () => ({ settings: loadSettings() }),
      saveSettings: async (input) => {
        saveSettingsRpc((input as { settings: AutoModeSettings }).settings);
        return {};
      },
      getSessionMode: async (input) => {
        const { sessionId } = input as { sessionId: string };
        const override = sessionModes.get(sessionId);
        if (override !== undefined) return { mode: override };
        // No override: the same detection the evaluate hook runs — a missing
        // transcript list means "auto" — served from the TTL cache above
        // (PR #10 review, item 5: the TUI footer polls every second).
        const cached = modeDetectionCache.get(sessionId);
        if (cached && Date.now() - cached.at < MODE_CACHE_TTL_MS) {
          return { mode: cached.readOnly ? "read-only" : "auto" };
        }
        const messages = await messagesFor(ctx, sessionId, log);
        const readOnly = messages ? detectReadOnlyMode(messages) : false;
        modeDetectionCache.set(sessionId, { at: Date.now(), readOnly });
        return { mode: readOnly ? "read-only" : "auto" };
      },
      setSessionMode: async (input) => {
        const { sessionId, mode } = input as { sessionId: string; mode: string };
        setSessionModeRpc(sessionId, mode, { modes: sessionModes, write: saveSessionModes, log });
        return {};
      },
    });

    // Warm start: load the model at plugin load so the first review is fast.
    // Fire-and-forget — setup does not block on the health poll, and a review
    // arriving mid-start awaits the SAME start (getEngine caches the promise).
    // The server then survives reviews; nothing per-review stops it.
    warmStartEngine(settings, log);

    return () => {
      eventsAbort.abort();
      void permissionRegistration.dispose();
      void toolRegistration.dispose();
      void rpcRegistration.dispose();
      // The runtime stop of llama-server lives HERE and on the settings toggle
      // only: a plugin unload (shutdown, or a config-watcher reload) stops the
      // server, and the warm-start above brings a fresh one up on reload.
      void stopEngine();
      log.log("=== plugin unloaded ===");
    };
  },
});

/**
 * The saveSettings RPC body, extracted for tests (PR #10 review residual):
 * the disk write is VERIFIABLE — a failed write throws, the RPC response
 * carries the error (res.ok false) and the GUI toasts "Save failed" instead
 * of "Saved" over a value that vanishes at restart. Exported for tests (same
 * seam style as evaluate/applyReviewVerdict).
 */
export interface SaveSettingsSeam {
  /** The write: production `saveSettings` (boolean — false on a failed disk write); tests inject the failure. */
  write: (settings: AutoModeSettings) => boolean;
}

export function saveSettingsRpc(settings: AutoModeSettings, seam?: SaveSettingsSeam): void {
  const write = seam?.write ?? saveSettings;
  if (!write(settings)) throw new Error("settings file write failed");
}

export interface SetSessionModeSeam {
  /** The live override map the RPC mutates (setup's sessionModes). */
  modes: Map<string, SessionMode>;
  /** The persist: production `saveSessionModes`; tests inject the failure. */
  write: (modes: Map<string, SessionMode>) => boolean;
  log: ReturnType<typeof createLogger>;
}

/**
 * The setSessionMode RPC body, extracted for tests (same seam style as
 * saveSettingsRpc): validate the mode, flip the live override, and land it on
 * disk (task #11) so a plugin reload or a server restart does not revert the
 * mode mid-battle. A FAILED WRITE IS LOGGED, NOT THROWN — unlike the settings
 * save, where the value only exists on disk: here the override is already live
 * in memory and keeps working for this session, so only its persistence is
 * lost and the pill must not toast a failure over a mode that did change.
 */
export function setSessionModeRpc(sessionId: string, mode: string, seam: SetSessionModeSeam): void {
  if (!(SESSION_MODES as readonly string[]).includes(mode)) {
    throw new Error(`unknown session mode: ${mode}`);
  }
  seam.modes.set(sessionId, mode as SessionMode);
  if (!seam.write(seam.modes)) {
    seam.log.log("session mode override: state file write failed — it will not survive a reload");
  }
}

/**
 * Task #5 — pump the host's permission events into the lift memory.
 *
 * WHY THE EVENT BUS AND NOT THE HOOK: the `permission.evaluate` hook event
 * (PermissionEvaluation) carries the evaluation and the plugin's verdict
 * channel — never the user's answer. The answer is published as
 * `permission.asked` (id, sessionID, action, resources) followed by
 * `permission.replied` (sessionID, requestID, reply: "once"|"always"|"reject"),
 * so the ask is cached and folded when the reply lands
 * (foldPermissionEvent, src/sessionState.ts). A reply of "always" records the
 * fingerprint; "once"/"reject" record nothing.
 *
 * Runs for the lifetime of the plugin and stops on dispose (the abort signal
 * passed to subscribe). A stopped pump is logged, not thrown — the gate keeps
 * working without the memory, it just asks again. The iterable is a parameter
 * (not the context) so the fold loop is testable without a host.
 */
async function pumpPermissionEvents(
  events: AsyncIterable<PermissionEvent>,
  pendingAsks: Map<string, PendingAsk>,
  memory: AllowAlwaysMemory,
  log: ReturnType<typeof createLogger>,
): Promise<void> {
  try {
    for await (const event of events) {
      if (event.type !== "permission.asked" && event.type !== "permission.replied") continue;
      if (foldPermissionEvent(pendingAsks, memory, event)) {
        log.log(`allow-always: recorded a lift from permission.replied "always"`);
      }
    }
    log.log("allow-always: event pump ended");
  } catch (err) {
    log.log(`allow-always: event pump stopped (${err instanceof Error ? err.message : String(err)})`);
  }
}

interface EvaluateDeps {
  reviewerModel: ReviewerModel | undefined;
  reviewScope: "all" | "prompts";
  policy: ReviewPolicy;
  allowInProjectEdits: boolean;
  readOnly?: boolean;
  /**
   * The per-session mode override (the GUI composer pill, the TUI toggle,
   * set via setSessionMode). When set it WINS over transcript detection —
   * the pill is the user's explicit declaration; detection is the fallback
   * for sessions that never touched it (PR #10 review). Detection only
   * produces "auto" | "read-only"; "all-edits" and "full-access" are
   * explicit choices and never detected.
   */
  modeOverride?: SessionMode;
  /**
   * Task #5 — the owner's «Разрешить всегда» lifts (src/sessionState.ts).
   * When this session already lifted this EXACT evaluation (same action +
   * same resources), evaluate() allows it without the reviewer: the host
   * asked once, the owner answered "always", and asking again is the bug.
   * Absent in tests that pin the pre-#5 behaviour.
   */
  allowAlways?: AllowAlwaysMemory;
  /** Test seam: alternate decisions.jsonl for the rows this evaluation writes (same style as DecisionContext.file). */
  file?: string;
}

/**
 * The permission-evaluate hook body. Exported for tests (same seam style as
 * applyReviewVerdict): the guard ORDER lives here — catastrophic floor →
 * secret guard → tier short-circuits — and the ordering test pins it (a
 * refactor must not move the secret guard below the tier).
 */
export async function evaluate(
  ctx: PluginContext,
  event: Evaluation,
  deps: EvaluateDeps,
  log: ReturnType<typeof createLogger>,
): Promise<void> {
  // full-access: the gate is off — every permission allows without the
  // reviewer, floor included. The override is the whole story: no session
  // lookup, no transcript, no classification.
  if (deps.modeOverride === "full-access") {
    log.log("session mode: full-access (explicit override) — gate off");
    event.effect = "allow";
    event.message = "full-access mode: gate off";
    return;
  }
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
  // PR #10 review: the composer pill's explicit override (sessionModes, set
  // via setSessionMode) wins over transcript detection — in BOTH directions,
  // including lifting read-only back to auto. Without an override the
  // detection runs exactly as before. Detection only produces "auto" or
  // "read-only"; "all-edits" and "full-access" arrive via the override only.
  const detected = messages ? detectReadOnlyMode(messages) : false;
  const mode: SessionMode =
    deps.modeOverride !== undefined ? deps.modeOverride : detected ? "read-only" : "auto";
  const readOnly = mode === "read-only";
  if (readOnly) {
    log.log(`session mode: read-only (${deps.modeOverride !== undefined ? "explicit override" : "detected"})`);
  } else if (mode === "all-edits") {
    log.log("session mode: all-edits (explicit override) — edits allowed anywhere");
  }
  const classification = classify(event.action, event.resources, {
    projectDir: deps.allowInProjectEdits ? projectDir : undefined,
    readOnly,
    // The plugin's own config is editable only when the owner trusts it
    // (trustOwnConfig, local-only by default): the session's project dir is
    // another repo, so without this the settings file sits outside the
    // boundary and every edit of it queues behind the reviewer.
    trustedExtraDir: settings.trustOwnConfig ? PLUGIN_ROOT : undefined,
    // A skill permission carries the skill's ID only; the registry knows
    // WHERE it lives, and the built-in-vs-installed rule needs that.
    skillPath: event.action === "skill" ? await skillPathFor(ctx, event.resources[0] ?? "", log) : undefined,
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

  // The context the deterministic rows carry (Step 4): who decided, the
  // session mode, the project dir — plus the test seam's log file when set.
  const guardBase = {
    mode,
    projectDir,
    ...(deps.file !== undefined ? { file: deps.file } : {}),
  };

  // Catastrophic floor (hybrid plan, Step 1): deterministic and always-on.
  // Runs before the tier short-circuits and before the LLM — no tier can
  // switch it off and no reviewer verdict can override it (applyReviewVerdict
  // re-checks the floor as a backstop). When it fires the reviewer is skipped:
  // the outcome is fixed, so the LLM call would be wasted. The durable log
  // carries the floor's ruleId + explain trace (Step 4).
  const floor = catastrophicVerdict({ action: event.action, resources: event.resources, projectDir });
  if (floor.deny) {
    applyDeterministicDeny(event, `floor-${Date.now()}-${reviewCounter++}`, floor, FLOOR_REVIEWER, log, {
      ...guardBase,
      reviewer: FLOOR_REVIEWER,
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
      applyDeterministicDeny(event, `secret-${Date.now()}-${reviewCounter++}`, secret, SECRET_REVIEWER, log, {
        ...guardBase,
        reviewer: SECRET_REVIEWER,
      });
      return;
    }
  }

  // Task #5 — «Разрешить всегда»: this session already lifted this EXACT
  // evaluation (the host asked, the owner answered "always", and the reply was
  // folded into the memory by pumpPermissionEvents). The floor and the secret
  // guard ran above, so a lift cannot smuggle a catastrophic target or a
  // secret path past the deterministic net — it only retires the REVIEWER,
  // which is the re-ask the owner was complaining about. A non-matching
  // command falls through to the tiers and the model untouched.
  if (deps.allowAlways?.has(event.sessionID, event.action, event.resources)) {
    const liftID = `allow-always-${Date.now()}-${reviewCounter++}`;
    log.log(`allow-always: ${event.action} ${event.resources.join(" ")} — lifted by the owner, no review`);
    event.effect = "allow";
    event.message = "allow-always: previously lifted by the owner";
    recordDecision({ requestID: liftID, sessionID: event.sessionID, decision: "allow", reason: event.message, at: Date.now() });
    persistVerdict(
      event,
      { decision: "allow", reason: "previously lifted by the owner", ruleId: "allow-always" },
      { ...guardBase, reviewer: OWNER_REVIEWER },
    );
    noteApproval(event.sessionID);
    return;
  }

  // all-edits: the owner lifted the trusted boundary for edits — edit/write
  // allow ANYWHERE (in- or out-of-project), no reviewer, no tier. Everything
  // else keeps the full flow below. The floor and the secret guard above ran
  // first, so the dangerous edits still deny ("опасное всё ещё DENY": a
  // catastrophic target or a secret path blocks even here).
  if (mode === "all-edits" && (event.action === "edit" || event.action === "write")) {
    log.log(`all-edits: ${event.action} allowed anywhere without review`);
    event.effect = "allow";
    event.message = "all-edits mode: edits allowed anywhere";
    return;
  }

  if (classification.tier === "auto-deny") {
    // Durable log (Step 4): a tier auto-deny is a finalized deterministic
    // verdict, so it gets audited like the floor's — with the tier's own
    // ruleId ("which rule fired"). Same applier + backstop as the floor.
    applyDeterministicDeny(
      event,
      `tier-${Date.now()}-${reviewCounter++}`,
      { ruleId: classification.ruleId ?? "tier.auto-deny", reason: classification.reason },
      TIER_REVIEWER,
      log,
      { ...guardBase, reviewer: TIER_REVIEWER },
    );
    return;
  }

  if (event.effect === "deny") return;

  if (classification.tier === "auto-allow") {
    event.effect = "allow";
    event.message = `auto-approved: ${classification.reason}`;
    return;
  }

  if (deps.reviewScope === "prompts" && event.effect !== "ask") return;

  // With a second engine slot (Strata parallel=2), the reviewer request takes
  // slot 1 and the chat keeps its cached conversation in slot 0 — no need to
  // serialize. Without it, reviews queue behind each other so a single slot
  // is not saturated. Either way the queue REPORTS what it knew about this
  // review when it arrived (task #10): the engine path logs it, and a review
  // that arrived into a busy engine is routed to the host reviewer instead of
  // stacking timeouts on the one llama-server slot.
  let admission: EngineQueueArrival | undefined;
  const run = () =>
    reviewWithLLM(
      ctx,
      event,
      { ...deps, reviewerModel, readOnly },
      projectDir,
      log,
      messages,
      admission,
    );
  await reviewQueue.run(run, {
    serialize: !settings.useSecondSlotForReviewer,
    onAdmit: (arrival) => {
      admission = arrival;
    },
  });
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
  /**
   * The skill registry. Optional on purpose: the skill rule only needs it to
   * tell a built-in skill from an installed one, and a runtime without it
   * (or a lookup that fails) simply leaves the load under review.
   */
  skill?: {
    list(input?: { location?: { directory?: string } }): Promise<{ data: Array<{ id: string; path: string }> }>;
  };
}

/**
 * Where a skill load comes from: the permission event names the skill, the
 * registry gives its location. Built-in skills are addressed by OpenCode's
 * virtual `skill://` scheme, an installed one is a file path — the tier rule
 * (src/tiers.ts) reads that as built-in vs installed. Undefined when the
 * registry is missing, the id is unknown, or the lookup times out: the load
 * then weighs like any other action.
 */
async function skillPathFor(
  ctx: PluginContext,
  id: string,
  log: ReturnType<typeof createLogger>,
): Promise<string | undefined> {
  if (!id || !ctx.skill) return undefined;
  try {
    const { data } = await withTimeout(ctx.skill.list(), CONTEXT_TIMEOUT_MS);
    return data.find((skill) => skill.id === id)?.path;
  } catch (err) {
    log.log(`skill lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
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
  /**
   * What the review queue knew about this review when it arrived and was
   * admitted (task #10): reviews ahead of it, slot occupancy, how long it
   * waited. The engine path logs it and routes a review that arrived into a
   * busy engine to the host reviewer. Undefined when the review did not come
   * through the queue (no engine, or a seam calling this directly).
   */
  admission?: EngineQueueArrival,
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
      // Queue-aware budget (task #10): the review's clock starts when it is
      // ENQUEUED, so time spent waiting for the single slot counts against the
      // budget. A review that arrived into a busy engine — or one whose budget
      // is spent — takes the host reviewer path below instead of stacking
      // per-attempt timeouts on a slot that is already busy.
      const budget: EngineReviewBudget = {
        totalMs: settings.engineReviewBudgetMs,
        attemptTimeoutMs: REVIEW_TIMEOUT_MS,
        startedAt: admission?.queuedAt ?? Date.now(),
      };
      const route = routeEngineReview(admission, budget);
      // ONE line per engine review (task #10): the enable_thinking flag the
      // engine actually sent, the route it took, and the queue state it
      // arrived into — so a hang is diagnosable as "queued behind a busy
      // engine" instead of "engine stuck", and a live window can be
      // attributed to the thinking configuration directly.
      log.logJSON("engine review", engineReviewRecord(settings, admission, route));
      if (route.route === "engine") {
        const { system, user } = buildEngineReviewPrompt(req, deps.policy, settings.safetyLevel);
        const result = await attemptReview(ctx, user, deps.reviewerModel, log, { system, budget });
        if (!result) {
          return escalate(event, reviewID, "Ревьюер авто-режима не сработал — решите сами", log, {
            reviewer: engineReviewerLabel(),
            mode: deps.modeOverride ?? (deps.readOnly ? "read-only" : "auto"),
            projectDir,
            ...(deps.file !== undefined ? { file: deps.file } : {}),
          });
        }
        log.logJSON("reviewer response", result);
        const verdict = parseDecision(result.text);
        log.logJSON("stage1 triage (derived)", {
          triage: stage1FromVerdict(verdict.decision),
          text: result.text.slice(0, 80),
        });
        applyReviewVerdict(event, reviewID, verdict, log, {
          reviewer: engineReviewerLabel(),
          mode: deps.modeOverride ?? (deps.readOnly ? "read-only" : "auto"),
          projectDir,
        });
        return;
      }
      log.log(`engine review -> host reviewer (${route.reason}) — engine busy or budget spent`);
    }
  }

  // Host-model path: two-stage user-only flow, unchanged.
  const hostContext: DecisionContext = {
    reviewer: hostReviewerLabel(deps.reviewerModel),
    mode: deps.modeOverride ?? (deps.readOnly ? "read-only" : "auto"),
    projectDir,
    ...(deps.file !== undefined ? { file: deps.file } : {}),
  };
  const stage1 = await attemptReview(ctx, buildStage1Prompt(req, deps.policy, settings.safetyLevel), deps.reviewerModel, log);
  if (!stage1) return escalate(event, reviewID, "Ревьюер авто-режима не сработал — решите сами", log, hostContext);

  const triage = parseStage1(stage1.text);
  log.logJSON("stage1 triage", { triage, text: stage1.text.slice(0, 80) });
  if (triage === "allow") {
    event.effect = "allow";
    event.message = "auto-approved: fast-path triage passed";
    recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "allow", reason: event.message, at: Date.now() });
    persistVerdict(event, { decision: "allow", reason: "fast-path triage passed", ruleId: "llm:allow" }, hostContext);
    noteApproval(event.sessionID);
    return;
  }

  const result = await attemptReview(ctx, buildStage2Prompt(req, deps.policy, settings.safetyLevel), deps.reviewerModel, log);
  if (!result) return escalate(event, reviewID, "Ревьюер авто-режима не сработал — решите сами", log, hostContext);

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
 * Warm start at plugin load (called from setup when the engine is enabled):
 * kick off getEngine so the model is loading before the first review — the
 * first review is then fast, and a review arriving mid-start awaits the SAME
 * server (getEngine caches the start promise) instead of spawning a second one.
 *
 * Lifecycle: the server is a singleton that survives reviews — the review path
 * never stops it. It stops only on plugin dispose (src/index.ts setup teardown)
 * or when the engine toggle is off (a restart then skips the warm start, and
 * getEngine returns undefined). A failed start is logged, not thrown: getEngine
 * clears its cache on failure, so the per-attempt getEngine retries in
 * attemptReview still recover a transient failure mid-review. Exported for
 * tests (same seam style as evaluate/applyReviewVerdict); `deps` is the test
 * seam for the engine deps.
 */
export function warmStartEngine(
  settings: AutoModeSettings,
  log: ReturnType<typeof createLogger>,
  deps?: EngineDeps,
): void {
  if (!settings.engineEnabled) return;
  void getEngine(settings, (m) => log.log(m), deps).catch((err) => {
    log.log(`engine warm-start failed (${err instanceof Error ? err.message : String(err)}) — reviews will retry`);
  });
}

/**
 * Who decided and under what mode — the context the durable decision log
 * (src/decisions.ts, Phase 5) needs beyond the verdict itself. The `file`
 * override is a test seam; production uses the OS-temp-dir decisions.jsonl.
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
 * Reviewer label for a «Разрешить всегда» lift (task #5): neither the
 * deterministic layer nor the model decided — the OWNER did, on an earlier
 * ask in this session, and the plugin is only remembering that. Harvest can
 * tell the three apart by this field.
 */
const OWNER_REVIEWER = "owner";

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
 * Apply a deterministic DENY — the catastrophic floor, the secret guard and
 * the tier auto-deny all land here (PR #8 review: they were three near-
 * identical appliers with TWO counting rules — floor/secret incremented the
 * denial counter twice, via a backstop pre-check AND deny(), so they
 * escalated on the 2nd consecutive denial; tier counted once and escalated
 * on the 3rd). One applier, one counting rule: deny() owns the counter
 * (SINGLE increment) and the backstop escalation (recordDecision(ask)), so
 * every deterministic path escalates to the user on the SAME threshold
 * (MAX_CONSECUTIVE_DENIALS consecutive denials).
 *
 * The row carries the guard's ruleId + the tripped segment (Step 4's
 * explain); the reviewer's own verdict is not recorded when a guard fires —
 * the guard row IS the decision (Step 4 harvest filters on reviewer/ruleId).
 * Exported for tests (same seam style as applyReviewVerdict).
 */
export function applyDeterministicDeny(
  event: Evaluation,
  reviewID: string,
  hit: { ruleId: string; reason: string; segment?: string; segmentIndex?: number },
  reviewerLabel: string,
  log: ReturnType<typeof createLogger>,
  context?: DecisionContext,
): void {
  log.log(`${reviewerLabel} (${hit.ruleId}): ${hit.reason}`);
  recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "deny", reason: hit.reason, at: Date.now() });
  if (context) {
    persistVerdict(
      event,
      { decision: "deny", reason: hit.reason, ruleId: hit.ruleId, segment: hit.segment, segmentIndex: hit.segmentIndex },
      context,
    );
  }
  deny(event, reviewID, hit.reason, log);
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
    applyDeterministicDeny(event, reviewID, floor, FLOOR_REVIEWER, log, context);
    return;
  }

  const secretProtection = overrides?.secretProtection ?? settings.secretProtection;
  if (secretProtection) {
    const secret = secretVerdict({ action: event.action, resources: event.resources });
    if (secret.block) {
      applyDeterministicDeny(event, reviewID, secret, SECRET_REVIEWER, log, context);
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
    deny(event, reviewID, reason, log);
    return;
  }

  noteApproval(event.sessionID);
  event.effect = "ask";
  event.message = reason;
}

/**
 * Russian plural for the backstop message's action count: 1 действие,
 * 2-4 действия, 5+ действий (and the 11-14 exception).
 */
function actionsPlural(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return "действие";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "действия";
  return "действий";
}

/**
 * The shared denial path: count it, then either deny (with the anti-bypass
 * suffix) or escalate to the user via the backstop. deny() OWNS the counter
 * — a SINGLE increment per denial, one counting rule for every path (the
 * floor, the secret guard, the tier and the reviewer all land here; PR #8
 * review removed the old double-counting pre-check). The escalation is a
 * decision too: it rides the durable log via recordDecision(ask), while the
 * DENY row written before this call stays the training signal.
 */
function deny(event: Evaluation, reviewID: string, reason: string, log: ReturnType<typeof createLogger>): void {
  const counts = denialCounts.get(event.sessionID) ?? { consecutive: 0, total: 0 };
  counts.consecutive += 1;
  counts.total += 1;
  denialCounts.set(event.sessionID, counts);
  log.logJSON("denial", counts);
  if (counts.consecutive >= MAX_CONSECUTIVE_DENIALS || counts.total >= MAX_TOTAL_DENIALS) {
    counts.consecutive = 0;
    const message =
      `Авто-режим заблокировал ${counts.total} ${actionsPlural(counts.total)} в этой сессии (подстраховка) — решите сами. Последний блок: ${reason}`;
    recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "ask", reason: message, at: Date.now() });
    event.effect = "ask";
    event.message = message;
    return;
  }
  event.effect = "deny";
  event.message = withDenySuffix(reason);
}

function noteApproval(sessionID: string): void {
  const counts = denialCounts.get(sessionID);
  if (counts) {
    counts.consecutive = 0;
    denialCounts.set(sessionID, counts);
  }
}

/**
 * Escalate to the user after the reviewer failed (all attempts). The
 * escalation IS a decision — with a context it rides the durable log too
 * (verdict ASK, ruleId "llm:escalate"), so harvest/audit see reviewer
 * failures instead of a silent gap. Exported for tests (same seam style as
 * applyReviewVerdict).
 */
export function escalate(
  event: Evaluation,
  reviewID: string,
  failReason: string,
  log: ReturnType<typeof createLogger>,
  context?: DecisionContext,
): void {
  log.log(`escalating to user: ${failReason}`);
  recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "ask", reason: failReason, at: Date.now() });
  if (context) persistVerdict(event, { decision: "ask", reason: failReason, ruleId: "llm:escalate" }, context);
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
 *
 * `signal` aborts the generation when the review times out (attemptReview
 * owns the controller). Only the engine path is abortable: upstream
 * generate.text takes no signal, so a timed-out host generation keeps
 * running — the engine path is the one that holds the single llama-server
 * slot, so that is where the zombie risk lives.
 */
export async function reviewGenerate(
  useEngine: boolean,
  engine: { chat(prompt: string, system?: string, signal?: AbortSignal): Promise<string> } | undefined,
  ctxGenerate: (prompt: string) => Promise<{ text: string }>,
  prompt: string,
  system?: string,
  signal?: AbortSignal,
): Promise<string> {
  if (useEngine && engine) return engine.chat(prompt, system, signal);
  return (await ctxGenerate(prompt)).text;
}

async function attemptReview(
  ctx: PluginContext,
  prompt: string,
  reviewerModel: ReviewerModel | undefined,
  log: ReturnType<typeof createLogger>,
  /**
   * `system` is the trained-format system prompt (engine path only). `budget`
   * is the review's wall budget (task #10): the per-attempt timeout is
   * clamped to what is left of it, and a spent budget stops the retries —
   * the host path runs without one (its generations are not the bottleneck).
   */
  opts: { system?: string; budget?: EngineReviewBudget } = {},
): Promise<{ text: string } | undefined> {
  const { system, budget } = opts;
  let model = reviewerModel;
  for (let attempt = 1; attempt <= MAX_REVIEW_ATTEMPTS; attempt++) {
    // Queue-aware budget (task #10): clamped to the wall budget left, so a
    // review that already waited behind a busy engine cannot stack three more
    // full timeouts on it. A spent budget ends the loop.
    const timeoutMs = budget === undefined ? REVIEW_TIMEOUT_MS : attemptTimeoutMs(budget);
    if (budget !== undefined && timeoutMs <= 0) {
      log.log(`review wall budget (${budget.totalMs}ms) spent — escalating to the user`);
      break;
    }
    // Fresh controller per attempt: when withTimeout fires it aborts the
    // controller, which aborts the engine fetch — llama-server stops the
    // generation on client disconnect, so a timed-out review frees the
    // server's single slot instead of leaving a zombie generation behind.
    const controller = new AbortController();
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
          controller.signal,
        ),
        timeoutMs,
        controller,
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

/**
 * Rejects after `ms` unless the promise settles first. When a `controller` is
 * given, the timeout aborts it so the caller can stop the underlying fetch
 * (engine chat) instead of letting the generation run on as a zombie.
 * Exported for tests.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, controller?: AbortController): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      controller?.abort();
      reject(new Error(`timed out after ${ms}ms`));
    }, ms);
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