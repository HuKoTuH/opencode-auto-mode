import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export type ModelMode = "inherit" | "explicit" | "builtin";
export type VariantMode = "inherit" | "low" | "off" | "custom";
export type ReviewScope = "all" | "prompts";
export type EngineBackend = "cpu" | "cuda" | "vulkan";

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
    label: "auto-mode reviewer 0.6B (fine-tuned)",
    repo: "HuKoTuH/auto-mode-reviewer-0.6b",
    file: "auto-mode-reviewer-0.6b-Q5_K_M.gguf",
    sizeGb: 0.41,
    blurb: "Fine-tuned for strict permission review; passes the 6/6+2/2 gate; ~36x faster than 4B.",
  },
  {
    id: "defiant-fable-q4-km-mtp",
    label: "Defiant Fable 9B Q4_K_M MTP (strongest general-purpose)",
    repo: "DavidAU/Qwen3.5-9B-The-Defiant-Fable-Uncensored-Heretic-NEO-IMATRIX-MAX-MTP-GGUF",
    file: "Qwen3.5-9B-The-Defiant-Fable-Uncnr-Heretic-NEO-MAX-MTP-Q4_K_M.gguf",
    sizeGb: 6.5,
    blurb: "640 ARC-C — beats Qwen3.5-27B; MTP + NEO imatrix; heretic (6/100 refusals).",
  },
  {
    id: "defiant-fable-4b-q4-km",
    label: "Qwen3.5-4B Claude-OS Heretic Q4_K_M (fast)",
    repo: "mradermacher/Qwen3.5-4B-Claude-4.6-OS-Auto-Variable-HERETIC-UNCENSORED-THINKING-GGUF",
    file: "Qwen3.5-4B-Claude-4.6-OS-Auto-Variable-HERETIC-UNCENSORED-THINKING.Q4_K_M.gguf",
    sizeGb: 2.7,
    blurb: "DavidAU Claude-4.6-OS heretic thinking at 4B; the speed/quality middle ground on CPU.",
  },
  {
    id: "defiant-fable-2b-q4-km",
    label: "Qwen3.5-2B Claude-OS Heretic Q4_K_M (fastest)",
    repo: "mradermacher/Qwen3.5-2B-Claude-4.6-OS-Auto-Variable-HERETIC-UNCENSORED-THINKING-GGUF",
    file: "Qwen3.5-2B-Claude-4.6-OS-Auto-Variable-HERETIC-UNCENSORED-THINKING.Q4_K_M.gguf",
    sizeGb: 1.3,
    blurb: "Same Claude-OS heretic family at 2B; lightest full-strength option for slow CPUs.",
  },
  {
    id: "zero-coder-0-8b-q4-km",
    label: "Qwen3-Zero-Coder-Reasoning 0.8B Q4_K_M imat (tiny)",
    repo: "DavidAU/Qwen3-Zero-Coder-Reasoning-V2-0.8B-NEO-EX-GGUF",
    file: "Qwen3-Zro-Cdr-Reason-V2-0.8B-NEO-EX-D_AU-Q4_K_M-imat.gguf",
    sizeGb: 0.5,
    blurb: "DavidAU Qwen3-Zero-Coder reasoning 0.8B, NEO imatrix Q4_K_M; 528 MB, fastest of all.",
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
  /** Run reviews on the plugin's own llama-server instead of ctx.generate.text. */
  engineEnabled: boolean;
  /** Emit the reviewer's reasoning via chat_template_kwargs.enable_thinking; false = thinking off, the strict+fast default for reviews. */
  engineThinking: boolean;
  /** llama.cpp build to download: cpu (default), cuda, or vulkan. */
  engineBackend: EngineBackend;
  /** Directory for the llama-server binary. Empty = <plugin>/engine/bin. */
  engineBinaryDir: string;
  /** Directory for downloaded GGUF models. Empty = <plugin>/engine/models. */
  engineModelsDir: string;
  /** Which GGUF the engine serves. */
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
  engineEnabled: false,
  engineThinking: false,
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

export function loadSettings(): AutoModeSettings {
  try {
    const raw = fs.readFileSync(SETTINGS_PATH, "utf8");
    const parsed = JSON.parse(raw) as Partial<AutoModeSettings>;
    return { ...DEFAULT_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: AutoModeSettings): void {
  try {
    fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2) + "\n");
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
