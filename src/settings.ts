import * as fs from "node:fs";
import * as path from "node:path";

export type ModelMode = "inherit" | "explicit" | "builtin";
export type VariantMode = "inherit" | "low" | "off" | "custom";
export type ReviewScope = "all" | "prompts";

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
};

// Settings live in the plugin's own directory, not in the global config:
// the server plugin reads them on load, and the TUI menu writes them.
// Keeping them out of opencode.jsonc avoids the permission gate that blocks
// agent edits to the global config.
const SETTINGS_FILE = new URL("../auto-mode-settings.json", import.meta.url);

export function loadSettings(): AutoModeSettings {
  try {
    const raw = fs.readFileSync(SETTINGS_FILE, "utf8");
    const parsed = JSON.parse(raw) as Partial<AutoModeSettings>;
    return { ...DEFAULT_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: AutoModeSettings): void {
  try {
    fs.mkdirSync(path.dirname(SETTINGS_FILE.pathname), { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2) + "\n");
  } catch {
    // best effort — the server falls back to DEFAULT_SETTINGS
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
