import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export type ModelMode = "inherit" | "explicit" | "builtin";
export type VariantMode = "inherit" | "low" | "off" | "custom";
export type ReviewScope = "all" | "prompts";
export type EngineBackend = "cpu" | "cuda" | "vulkan";
/**
 * LLM verdict-handling conservatism (hybrid plan, Step 2): "standard" keeps
 * ALLOW/DENY/ASK (the LLM judges ambiguity), "strict" collapses ASK to DENY
 * (fail-closed), "paranoid" is strict + maximal conservatism in the reviewer
 * prompt (plausibly-dangerous -> DENY; delegation/edits outside an explicit
 * task -> DENY). The catastrophic floor and the secret guard are unaffected.
 */
export type SafetyLevel = "standard" | "strict" | "paranoid";

/** How the engine resolves its GGUF: a shipped preset, an HF repo+file, or a local path. */
export type EngineModelChoice =
  | { kind: "preset"; presetId: string }
  | { kind: "hf"; repo: string; file: string }
  | { kind: "path"; path: string };

export interface EnginePreset {
  id: string;
  label: string;
  repo: string;
  /** GGUF filename inside the HF repo. */
  file: string;
  sizeGb: number;
  blurb: string;
}

export const ENGINE_PRESETS: EnginePreset[] = [
  {
    id: "auto-mode-reviewer-0.6b",
    label: "ревьюер auto-mode 0.6B (дообученный)",
    repo: "HuKoTuH/auto-mode-reviewer-0.6b",
    file: "auto-mode-reviewer-0.6b-Q5_K_M.gguf",
    sizeGb: 0.41,
    blurb: "Дообучен под строгое ревью разрешений; проходит гейт 6/6+2/2; ~36× быстрее 4B.",
  },
  {
    id: "defiant-fable-q4-km-mtp",
    label: "Defiant Fable 9B Q4_K_M MTP (сильнейшая универсальная)",
    repo: "DavidAU/Qwen3.5-9B-The-Defiant-Fable-Uncensored-Heretic-NEO-IMATRIX-MAX-MTP-GGUF",
    file: "Qwen3.5-9B-The-Defiant-Fable-Uncnr-Heretic-NEO-MAX-MTP-Q4_K_M.gguf",
    sizeGb: 6.5,
    blurb: "640 ARC-C — обходит Qwen3.5-27B; MTP + NEO imatrix; heretic (6/100 отказов).",
  },
  {
    id: "defiant-fable-4b-q4-km",
    label: "Qwen3.5-4B Claude-OS Heretic Q4_K_M (быстрая)",
    repo: "mradermacher/Qwen3.5-4B-Claude-4.6-OS-Auto-Variable-HERETIC-UNCENSORED-THINKING-GGUF",
    file: "Qwen3.5-4B-Claude-4.6-OS-Auto-Variable-HERETIC-UNCENSORED-THINKING.Q4_K_M.gguf",
    sizeGb: 2.7,
    blurb: "DavidAU Claude-4.6-OS heretic thinking на 4B; середина скорость/качество на CPU.",
  },
  {
    id: "defiant-fable-2b-q4-km",
    label: "Qwen3.5-2B Claude-OS Heretic Q4_K_M (самая быстрая)",
    repo: "mradermacher/Qwen3.5-2B-Claude-4.6-OS-Auto-Variable-HERETIC-UNCENSORED-THINKING-GGUF",
    file: "Qwen3.5-2B-Claude-4.6-OS-Auto-Variable-HERETIC-UNCENSORED-THINKING.Q4_K_M.gguf",
    sizeGb: 1.3,
    blurb: "Та же семья Claude-OS heretic на 2B; самый лёгкий полноценный вариант для медленных CPU.",
  },
  {
    id: "zero-coder-0-8b-q4-km",
    label: "Qwen3-Zero-Coder-Reasoning 0.8B Q4_K_M imat (крошечная)",
    repo: "DavidAU/Qwen3-Zero-Coder-Reasoning-V2-0.8B-NEO-EX-GGUF",
    file: "Qwen3-Zro-Cdr-Reason-V2-0.8B-NEO-EX-D_AU-Q4_K_M-imat.gguf",
    sizeGb: 0.5,
    blurb: "DavidAU Qwen3-Zero-Coder reasoning 0.8B, NEO imatrix Q4_K_M; 528 МБ, самая быстрая из всех.",
  },
];

// Built-in reviewer model, researched for this role: a MoE with ~3B active
// parameters is the sweet spot on CPU — active params decide CPU speed, and
// 3B active is smart enough to judge authorization / blast radius. Qwen4-35B-A3B
// (this quant) is already served by Strata, so no reload is needed.
export const BUILTIN_MODEL = {
  providerID: "strata",
  id: "qwen4-35b-a3b-gsq-rco-q4_k_s-abliterated",
};

export interface AutoModeSettings {
  /** "inherit" follows the session's model; "explicit" uses `model`; "builtin" uses BUILTIN_MODEL. */
  modelMode: ModelMode;
  /** Explicit reviewer model, used only when modelMode is "explicit". */
  model?: { id: string; providerID: string };
  /**
   * When true, reviews run without serializeReview — the second engine slot
   * (Strata `parallel: 2`) holds the reviewer request, so the chat's cached
   * conversation in slot 0 is not evicted. Set Strata parallel=2 first.
   */
  useSecondSlotForReviewer: boolean;
  /**
   * Reasoning effort for reviews. "inherit" keeps the session's variant
   * (cache-safe — the provider prompt cache is keyed by effort), "low" forces
   * low, "off" disables reasoning ("none"), "custom" uses `variant`.
   */
  variantMode: VariantMode;
  /** Custom variant id, used only when variantMode is "custom". */
  variant?: string;
  /** How long one review attempt waits for generate.text before retrying. */
  reviewTimeoutMs: number;
  /** How many attempts one review stage makes before escalating to the user. */
  maxReviewAttempts: number;
  /** Pause between review attempts. */
  retryDelayMs: number;
  /** How long session lookup / transcript lookup wait before falling back. */
  contextTimeoutMs: number;
  /** Consecutive denials before the backstop asks the user. */
  maxConsecutiveDenials: number;
  /** Total denials in a session before the backstop asks the user. */
  maxTotalDenials: number;
  /** "all" reviews every permission; "prompts" only those flagged "ask". */
  reviewScope: ReviewScope;
  /** In-project edit/write auto-allow (demoted to review in read-only mode). */
  allowInProjectEdits: boolean;
  /**
   * Count the plugin's OWN directory (auto-mode-settings.json, engine assets)
   * as part of the editable trusted boundary. LOCAL-ONLY by design: the
   * default is false so the git version of the repo does not enable it — the
   * owner's own gitignored settings file switches it on for their machine,
   * where the session's project dir is a different repo and the plugin's own
   * config would otherwise sit outside the boundary.
   */
  trustOwnConfig: boolean;
  /**
   * Toggle the deterministic secret path-guard (hybrid plan, Step 2): a hard
   * block on content access to .env/keys/credentials, before the tiers and
   * the LLM. `false` skips the guard — the policy still lists secrets as a
   * block category and the LLM still weighs them, but nothing hard-blocks a
   * task that legitimately needs .env/credentials with the local reviewer.
   */
  secretProtection: boolean;
  /** LLM verdict-handling conservatism; "standard" is today's behaviour. */
  safetyLevel: SafetyLevel;
  /** Run reviews on the plugin's own llama-server instead of ctx.generate.text. */
  engineEnabled: boolean;
  /**
   * Emit the reviewer's reasoning via chat_template_kwargs.enable_thinking.
   * Default false: the A/B on the shipped reviewer (training/eval.ts
   * --thinking, 2027-01-01) puts thinking ON at 220/256 held-out vs 244/256
   * off (-9.4pp, nuanced 38 vs 51) for 12.7x the completion tokens and 3.6x
   * the wall clock. Off is also the configuration the GGUF trained in.
   */
  engineThinking: boolean;
  /**
   * Wall budget for ONE review on the engine path: the queue wait, every
   * attempt, and the retry delays between them (task #10). The engine is a
   * single llama-server slot, so a review that arrives into a busy queue used
   * to stack three full per-attempt timeouts (3 x 90 s) before escalating —
   * 270 s of the user waiting on a slot that was occupied the whole time.
   * With a budget the per-attempt timeout is clamped to what is left, and a
   * spent budget escalates instead of stacking. Default 120 s: ~10x the
   * observed median review (6-12 s in hot windows) and well under the old
   * worst case, so a healthy engine is never cut short.
   */
  engineReviewBudgetMs: number;
  /** llama.cpp build to download: cpu (default), cuda, or vulkan. */
  engineBackend: EngineBackend;
  /** Directory for the llama-server binary. Empty = <plugin>/engine/bin. */
  engineBinaryDir: string;
  /** Directory for downloaded GGUF models. Empty = <plugin>/engine/models. */
  engineModelsDir: string;
  /**
   * Which GGUF the engine serves. Default: the plugin's own fine-tuned
   * reviewer preset (auto-mode-reviewer-0.6b), so a fresh install reviews on
   * our 0.6B instead of a generic GGUF.
   */
  engineModel: EngineModelChoice;
  /** Local port for llama-server. */
  enginePort: number;
  /** Context window for the reviewer (review prompts are short). */
  engineContextSize: number;
}

export const DEFAULT_SETTINGS: AutoModeSettings = {
  modelMode: "inherit",
  variantMode: "inherit",
  useSecondSlotForReviewer: false,
  reviewTimeoutMs: 90_000,
  maxReviewAttempts: 3,
  retryDelayMs: 1_000,
  contextTimeoutMs: 3_000,
  maxConsecutiveDenials: 3,
  maxTotalDenials: 20,
  reviewScope: "all",
  allowInProjectEdits: true,
  trustOwnConfig: false,
  secretProtection: true,
  safetyLevel: "standard",
  engineEnabled: false,
  engineThinking: false,
  engineReviewBudgetMs: 120_000,
  engineBackend: "cpu",
  engineBinaryDir: "",
  engineModelsDir: "",
  engineModel: { kind: "preset", presetId: "auto-mode-reviewer-0.6b" },
  enginePort: 8123,
  engineContextSize: 8192,
};

// Settings live in the plugin's own directory, not in the global config:
// the server plugin reads them on load, and the TUI menu writes them.
// Keeping them out of opencode.jsonc avoids the permission gate that blocks
// agent edits to the global config.
const SETTINGS_FILE = new URL("../auto-mode-settings.json", import.meta.url);
// fileURLToPath, not URL.pathname: on Windows pathname keeps a leading "/"
// ("/C:/..."), which node:fs resolves against the current drive root
// instead of the plugin directory — mkdirSync/write then fail (ENOENT) and
// settings are silently never persisted.
const SETTINGS_PATH = fileURLToPath(SETTINGS_FILE);

// ---------------------------------------------------------------------------
// Degraded-state resilience (hybrid plan, Step 1)
// ---------------------------------------------------------------------------
// A settings file that is missing, malformed, or wrong-typed must never lock
// the agent out (cc-safety-net: "broken config -> safe defaults, never denies
// ordinary work"). loadSettingsDetailed reports the posture — "ready" when
// the file loaded, "degraded" when built-in defaults are in use — and emits
// ONE stderr warning naming the file + the reason. Degraded never weakens
// DEFAULT_SETTINGS or the catastrophic floor (the floor reads no settings).

export type SettingsPosture = "ready" | "degraded";

export interface SettingsLoadOptions {
  /** Test seam: alternate settings file. */
  file?: string;
  /** Test seam: warning sink. Defaults to stderr (console.error). */
  warn?: (message: string) => void;
}

export interface SettingsLoadResult {
  settings: AutoModeSettings;
  /** "ready" = the file loaded; "degraded" = built-in defaults are in use. */
  posture: SettingsPosture;
  /** Why degraded (missing file / malformed JSON / invalid value). Absent when ready. */
  reason?: string;
  /**
   * Overrides the merge FORCED over what the file said (task #10), one log
   * line each — empty when nothing fought the settings. The plugin logs these
   * at load so an override is visible in events.log instead of silent.
   */
  overrides: string[];
}

/**
 * The fine-tuned reviewer preset's GGUF was trained on the one-line
 * ALLOW/DENY/ASK verdict format (training/). Thinking breaks that contract:
 * the A/B in training/eval.ts (--thinking, 2027-01-01) measured 220/256
 * held-out with thinking ON against 244/256 off (-9.4 pp, nuanced 38 vs 51)
 * for 12.7x the completion tokens and 3.6x the wall clock. Off is also the
 * configuration the GGUF trained in — so the preset forces it off whatever
 * the settings file says. (auto-mode-settings.json once pinned true against a
 * shipped default of false: the A/B verdict never reached the machine.)
 */
export const ONE_LINE_VERDICT_PRESET_ID = "auto-mode-reviewer-0.6b";

/** True when the engine serves the one-line fine-tuned reviewer preset. */
export function isOneLineVerdictPreset(settings: AutoModeSettings): boolean {
  return (
    settings.engineModel.kind === "preset" &&
    settings.engineModel.presetId === ONE_LINE_VERDICT_PRESET_ID
  );
}

/**
 * The thinking guard: force engineThinking off for the one-line preset.
 * Returns a NEW settings object plus the override lines it applied — the
 * caller logs them, the file on disk keeps what the user wrote.
 */
export function applyThinkingGuard(settings: AutoModeSettings): {
  settings: AutoModeSettings;
  overrides: string[];
} {
  if (!isOneLineVerdictPreset(settings) || !settings.engineThinking) {
    return { settings, overrides: [] };
  }
  return {
    settings: { ...settings, engineThinking: false },
    overrides: [
      `thinking forced off for the ${ONE_LINE_VERDICT_PRESET_ID} preset — trained on one-line verdicts`,
    ],
  };
}

export function loadSettingsDetailed(opts: SettingsLoadOptions = {}): SettingsLoadResult {
  const file = opts.file ?? SETTINGS_PATH;
  const warn = opts.warn ?? ((message: string) => console.error(message));
  const degraded = (reason: string): SettingsLoadResult => {
    warn(`settings: ${file} — ${reason} — using built-in defaults`);
    return { settings: { ...DEFAULT_SETTINGS }, posture: "degraded", reason, overrides: [] };
  };

  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    return degraded(readFailureReason(err));
  }
  // A leading UTF-8 BOM (Windows editors love it) must not degrade the whole
  // file to defaults — JSON.parse rejects it ("Unrecognized token '﻿'").
  raw = raw.replace(/^\uFEFF/, "");

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return degraded(`malformed JSON (${err instanceof Error ? err.message : String(err)})`);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return degraded(`top level is ${describeValue(parsed)}, expected an object`);
  }

  const invalid = findInvalidSetting(parsed as Record<string, unknown>);
  if (invalid) return degraded(invalid);

  // Merge, then force the guards over the file (task #10): the thinking guard
  // is the only one today, and it reports what it overrode so the plugin can
  // log it instead of the setting silently differing from the file.
  const merged: AutoModeSettings = { ...DEFAULT_SETTINGS, ...(parsed as Partial<AutoModeSettings>) };
  const guard = applyThinkingGuard(merged);
  return { settings: guard.settings, posture: "ready", overrides: guard.overrides };
}

export function loadSettings(): AutoModeSettings {
  return loadSettingsDetailed().settings;
}

function readFailureReason(err: unknown): string {
  const code = (err as { code?: string } | undefined)?.code;
  if (code === "ENOENT") return "not found";
  return err instanceof Error ? err.message : String(err);
}

function isPlainObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBoolean(value: unknown): boolean {
  return typeof value === "boolean";
}

function isFiniteNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value);
}

function isOneOf(value: unknown, allowed: readonly string[]): boolean {
  return typeof value === "string" && allowed.includes(value);
}

function isString(value: unknown): boolean {
  return typeof value === "string";
}

function checkEngineModel(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.kind === "preset") return isString(v.presetId);
  if (v.kind === "hf") return isString(v.repo) && isString(v.file);
  if (v.kind === "path") return isString(v.path);
  return false;
}

function describeValue(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

/**
 * Per-key type checks. Exhaustive over AutoModeSettings (Record<keyof ...>)
 * so a new settings key without a check is a compile error. Unknown keys in
 * the file are passed through untouched (forward compat, like decisions.ts).
 * One bad value degrades the WHOLE file to defaults — a half-loaded settings
 * object is harder to reason about than a clean fallback.
 */
const SETTINGS_CHECKS: Record<keyof AutoModeSettings, { expected: string; ok: (value: unknown) => boolean }> = {
  modelMode: { expected: '"inherit" | "explicit" | "builtin"', ok: (v) => isOneOf(v, ["inherit", "explicit", "builtin"]) },
  model: { expected: '{ id: string, providerID: string }', ok: (v) => isPlainObject(v) && isString((v as Record<string, unknown>).id) && isString((v as Record<string, unknown>).providerID) },
  useSecondSlotForReviewer: { expected: "boolean", ok: isBoolean },
  variantMode: { expected: '"inherit" | "low" | "off" | "custom"', ok: (v) => isOneOf(v, ["inherit", "low", "off", "custom"]) },
  variant: { expected: "string", ok: isString },
  reviewTimeoutMs: { expected: "number", ok: isFiniteNumber },
  maxReviewAttempts: { expected: "number", ok: isFiniteNumber },
  retryDelayMs: { expected: "number", ok: isFiniteNumber },
  contextTimeoutMs: { expected: "number", ok: isFiniteNumber },
  maxConsecutiveDenials: { expected: "number", ok: isFiniteNumber },
  maxTotalDenials: { expected: "number", ok: isFiniteNumber },
  reviewScope: { expected: '"all" | "prompts"', ok: (v) => isOneOf(v, ["all", "prompts"]) },
  allowInProjectEdits: { expected: "boolean", ok: isBoolean },
  trustOwnConfig: { expected: "boolean", ok: isBoolean },
  secretProtection: { expected: "boolean", ok: isBoolean },
  safetyLevel: { expected: '"standard" | "strict" | "paranoid"', ok: (v) => isOneOf(v, ["standard", "strict", "paranoid"]) },
  engineEnabled: { expected: "boolean", ok: isBoolean },
  engineThinking: { expected: "boolean", ok: isBoolean },
  engineReviewBudgetMs: { expected: "number", ok: isFiniteNumber },
  engineBackend: { expected: '"cpu" | "cuda" | "vulkan"', ok: (v) => isOneOf(v, ["cpu", "cuda", "vulkan"]) },
  engineBinaryDir: { expected: "string", ok: isString },
  engineModelsDir: { expected: "string", ok: isString },
  engineModel: { expected: "engine model choice (preset | hf | path)", ok: checkEngineModel },
  enginePort: { expected: "number", ok: isFiniteNumber },
  engineContextSize: { expected: "number", ok: isFiniteNumber },
};

function findInvalidSetting(parsed: Record<string, unknown>): string | undefined {
  for (const [key, check] of Object.entries(SETTINGS_CHECKS)) {
    const value = parsed[key];
    if (value === undefined) continue;
    if (!check.ok(value)) {
      return `"${key}": expected ${check.expected}, got ${describeValue(value)}`;
    }
  }
  return undefined;
}

export function saveSettings(settings: AutoModeSettings): boolean {
  try {
    fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2) + "\n");
    return true;
  } catch {
    // Not fatal — the next load falls back to DEFAULT_SETTINGS. Callers that
    // need to KNOW (the GUI's save toast, PR #10 review) get the false.
    return false;
  }
}

export function variantForMode(
  mode: VariantMode,
  custom: string | undefined,
  sessionVariant: string | undefined,
): string | undefined {
  switch (mode) {
    case "inherit":
      return sessionVariant;
    case "low":
      return "low";
    case "off":
      return "none";
    case "custom":
      return custom;
  }
}
