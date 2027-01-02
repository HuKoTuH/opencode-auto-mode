import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_SETTINGS,
  ENGINE_PRESETS,
  ONE_LINE_VERDICT_PRESET_ID,
  applyThinkingGuard,
  loadSettings,
  loadSettingsDetailed,
  saveSettings,
  variantForMode,
  type AutoModeSettings,
  type SettingsLoadResult,
} from "./settings.js";

describe("variantForMode", () => {
  it("inherits the session variant", () => {
    assert.equal(variantForMode("inherit", undefined, "xhigh"), "xhigh");
  });

  it("forces low", () => {
    assert.equal(variantForMode("low", undefined, "xhigh"), "low");
  });

  it("disables reasoning with 'none'", () => {
    assert.equal(variantForMode("off", undefined, "xhigh"), "none");
  });

  it("uses the custom variant", () => {
    assert.equal(variantForMode("custom", "medium", "xhigh"), "medium");
    assert.equal(variantForMode("custom", undefined, "xhigh"), undefined);
  });
});

describe("loadSettings", () => {
  it("returns a complete settings object even without a settings file", () => {
    // The settings file is git-ignored, so a fresh clone has none.
    const loaded = loadSettings();
    assert.equal(typeof loaded.reviewTimeoutMs, "number");
    assert.equal(typeof loaded.maxReviewAttempts, "number");
    assert.ok(loaded.variantMode === "inherit" || loaded.variantMode === "low" || loaded.variantMode === "off" || loaded.variantMode === "custom");
  });
});

describe("loadSettings degraded state (hybrid plan Step 1)", () => {
  function tempFile(content: string | null): { file: string; dir: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-settings-"));
    const file = path.join(dir, "auto-mode-settings.json");
    if (content !== null) fs.writeFileSync(file, content);
    return { file, dir };
  }

  function load(file: string): { result: SettingsLoadResult; warnings: string[] } {
    const warnings: string[] = [];
    const result = loadSettingsDetailed({ file, warn: (message) => warnings.push(message) });
    return { result, warnings };
  }

  it("a leading UTF-8 BOM does not degrade the file (Windows editors add it)", () => {
    const { file, dir } = tempFile("\uFEFF" + JSON.stringify({ reviewTimeoutMs: 60_000 }));
    const { result, warnings } = load(file);
    assert.equal(result.posture, "ready");
    assert.equal(result.settings.reviewTimeoutMs, 60_000);
    assert.deepEqual(warnings, []);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("missing file -> DEFAULT_SETTINGS, one warning naming the file, never throws", () => {
    const { file, dir } = tempFile(null);
    try {
      const { result, warnings } = load(file);
      assert.equal(result.posture, "degraded");
      assert.deepEqual(result.settings, DEFAULT_SETTINGS);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /not found/);
      assert.ok(warnings[0].includes(path.basename(file)), "warning must name the file");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("malformed JSON -> DEFAULT_SETTINGS + one warning, never throws", () => {
    const { file, dir } = tempFile("{not json at all");
    try {
      const { result, warnings } = load(file);
      assert.equal(result.posture, "degraded");
      assert.deepEqual(result.settings, DEFAULT_SETTINGS);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /malformed JSON/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wrong-typed values -> DEFAULT_SETTINGS + warning naming the key", () => {
    const { file, dir } = tempFile(JSON.stringify({ reviewTimeoutMs: "fast", allowInProjectEdits: "yes" }));
    try {
      const { result, warnings } = load(file);
      assert.equal(result.posture, "degraded");
      assert.deepEqual(result.settings, DEFAULT_SETTINGS);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /reviewTimeoutMs/);
      assert.match(warnings[0], /expected number/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("non-object top level -> degraded", () => {
    for (const content of ['"just a string"', "[1, 2]", "42"]) {
      const { file, dir } = tempFile(content);
      try {
        const { result } = load(file);
        assert.equal(result.posture, "degraded", content);
        assert.deepEqual(result.settings, DEFAULT_SETTINGS, content);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("bad enum and bad nested engineModel -> degraded", () => {
    for (const content of [
      JSON.stringify({ modelMode: "sometimes" }),
      JSON.stringify({ engineModel: { kind: "magic" } }),
      JSON.stringify({ engineModel: { kind: "hf", repo: "x/y" } }),
    ]) {
      const { file, dir } = tempFile(content);
      try {
        const { result } = load(file);
        assert.equal(result.posture, "degraded", content);
        assert.deepEqual(result.settings, DEFAULT_SETTINGS, content);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("valid partial file -> ready, merged over defaults, no warning", () => {
    const { file, dir } = tempFile(JSON.stringify({ reviewTimeoutMs: 4321, engineEnabled: true }));
    try {
      const { result, warnings } = load(file);
      assert.equal(result.posture, "ready");
      assert.equal(result.settings.reviewTimeoutMs, 4321);
      assert.equal(result.settings.engineEnabled, true);
      assert.equal(result.settings.maxReviewAttempts, DEFAULT_SETTINGS.maxReviewAttempts);
      assert.equal(warnings.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("degraded posture does not weaken the defaults (ordinary work still runs)", () => {
    const { file, dir } = tempFile("{broken");
    try {
      const { result } = load(file);
      assert.equal(result.posture, "degraded");
      // The safe fallbacks: engine off, denials bounded, in-project edits allowed.
      assert.equal(result.settings.engineEnabled, false);
      assert.equal(result.settings.maxConsecutiveDenials, DEFAULT_SETTINGS.maxConsecutiveDenials);
      assert.equal(result.settings.allowInProjectEdits, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("secret guard + safety levels (hybrid plan Step 2)", () => {
  function tempFile(content: string | null): { file: string; dir: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-settings-"));
    const file = path.join(dir, "auto-mode-settings.json");
    if (content !== null) fs.writeFileSync(file, content);
    return { file, dir };
  }

  it("defaults: secret protection on, standard safety level", () => {
    assert.equal(DEFAULT_SETTINGS.secretProtection, true);
    assert.equal(DEFAULT_SETTINGS.safetyLevel, "standard");
  });

  it("wrong-typed secretProtection/safetyLevel degrade the file, naming the key", () => {
    for (const [content, key] of [
      [JSON.stringify({ secretProtection: "yes" }), "secretProtection"],
      [JSON.stringify({ safetyLevel: "lax" }), "safetyLevel"],
    ] as const) {
      const { file, dir } = tempFile(content);
      try {
        const result = loadSettingsDetailed({ file, warn: () => {} });
        assert.equal(result.posture, "degraded", content);
        assert.match(result.reason ?? "", new RegExp(key));
        assert.deepEqual(result.settings, DEFAULT_SETTINGS, content);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("the toggle + level load from a valid partial file over the defaults", () => {
    const { file, dir } = tempFile(JSON.stringify({ secretProtection: false, safetyLevel: "paranoid" }));
    try {
      const result = loadSettingsDetailed({ file, warn: () => {} });
      assert.equal(result.posture, "ready");
      assert.equal(result.settings.secretProtection, false);
      assert.equal(result.settings.safetyLevel, "paranoid");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("saveSettings persistence", () => {
  it("round-trips through auto-mode-settings.json and cleans up", () => {
    // The settings file lives at the plugin root (parent of src/), git-ignored.
    // Regression: on Windows URL.pathname keeps a leading "/", so the old
    // mkdirSync/write path failed and settings were never persisted.
    const file = fileURLToPath(new URL("../auto-mode-settings.json", import.meta.url));
    const previous = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    try {
      assert.equal(saveSettings({ ...DEFAULT_SETTINGS, reviewTimeoutMs: 12345 }), true);
      assert.ok(fs.existsSync(file), "settings file was not written");
      assert.equal(loadSettings().reviewTimeoutMs, 12345);
    } finally {
      if (previous === null) fs.rmSync(file, { force: true });
      else fs.writeFileSync(file, previous);
    }
  });
});

describe("engine settings", () => {
  it("defaults the engine off with the fine-tuned reviewer preset", () => {
    // The engine default is OUR fine-tuned 0.6B reviewer, and thinking ships
    // off: the A/B (training/eval.ts --thinking, 2027-01-01) has ON at
    // 220/256 held-out vs 244/256 off, nuanced 38 vs 51, 12.7x completion
    // tokens, 3.6x the wall clock.
    assert.equal(DEFAULT_SETTINGS.engineEnabled, false);
    assert.equal(DEFAULT_SETTINGS.engineThinking, false);
    assert.equal(DEFAULT_SETTINGS.engineBackend, "cpu");
    assert.deepEqual(DEFAULT_SETTINGS.engineModel, {
      kind: "preset",
      presetId: "auto-mode-reviewer-0.6b",
    });
    assert.equal(DEFAULT_SETTINGS.enginePort, 8123);
    assert.equal(DEFAULT_SETTINGS.engineContextSize, 8192);
    // Task #10: the review's wall budget. 120 s is ~10x the observed median
    // review (6-12 s in hot windows) and well under the old worst case
    // (3 x 90 s per-attempt timeouts + delays), so a healthy engine is never
    // cut short while a backed-up one cannot stack three full timeouts.
    assert.equal(DEFAULT_SETTINGS.engineReviewBudgetMs, 120_000);
    assert.ok(DEFAULT_SETTINGS.engineReviewBudgetMs > DEFAULT_SETTINGS.reviewTimeoutMs);
  });

  it("ships the fine-tuned auto-mode reviewer preset (the default)", () => {
    const preset = ENGINE_PRESETS.find((p) => p.id === "auto-mode-reviewer-0.6b");
    assert.ok(preset);
    assert.equal(preset.repo, "HuKoTuH/auto-mode-reviewer-0.6b");
    assert.equal(preset.file, "auto-mode-reviewer-0.6b-Q5_K_M.gguf");
    assert.ok(preset.sizeGb < 0.5, "the fine-tuned reviewer must stay the lightest option");
    assert.deepEqual(DEFAULT_SETTINGS.engineModel, { kind: "preset", presetId: preset.id });
  });

  it("ships the Defiant Fable preset", () => {
    const preset = ENGINE_PRESETS.find((p) => p.id === "defiant-fable-q4-km-mtp");
    assert.ok(preset);
    assert.equal(
      preset.repo,
      "DavidAU/Qwen3.5-9B-The-Defiant-Fable-Uncensored-Heretic-NEO-IMATRIX-MAX-MTP-GGUF",
    );
    assert.ok(preset.file.endsWith("Q4_K_M.gguf"));
  });

  it("ships the smaller CPU presets (4B, 2B, 0.8B)", () => {
    const fourB = ENGINE_PRESETS.find((p) => p.id === "defiant-fable-4b-q4-km");
    assert.ok(fourB);
    assert.ok(fourB.repo.endsWith("THINKING-GGUF"));
    assert.ok(fourB.file.endsWith("Q4_K_M.gguf"));

    const twoB = ENGINE_PRESETS.find((p) => p.id === "defiant-fable-2b-q4-km");
    assert.ok(twoB);
    assert.ok(twoB.repo.endsWith("THINKING-GGUF"));
    assert.ok(twoB.file.endsWith("Q4_K_M.gguf"));

    const tiny = ENGINE_PRESETS.find((p) => p.id === "zero-coder-0-8b-q4-km");
    assert.ok(tiny);
    assert.equal(tiny.repo, "DavidAU/Qwen3-Zero-Coder-Reasoning-V2-0.8B-NEO-EX-GGUF");
    assert.ok(tiny.file.endsWith("Q4_K_M-imat.gguf"));
  });
});

describe("thinking guard (0.6B one-line preset, task #10)", () => {
  // The GGUF is trained on the one-line ALLOW/DENY/ASK format; thinking
  // breaks the contract (A/B: -9.4 pp held-out, 3.6x wall). The guard forces
  // it off at settings merge and REPORTS the override, because the machine
  // once carried engineThinking=true against a shipped default of false.
  function tempFile(content: string): { file: string; dir: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-settings-guard-"));
    const file = path.join(dir, "auto-mode-settings.json");
    fs.writeFileSync(file, content);
    return { dir, file };
  }

  it("forces engineThinking off for the fine-tuned preset and logs the override", () => {
    const guarded = applyThinkingGuard({
      ...DEFAULT_SETTINGS,
      engineThinking: true,
      engineModel: { kind: "preset", presetId: ONE_LINE_VERDICT_PRESET_ID },
    });
    assert.equal(guarded.settings.engineThinking, false);
    assert.equal(guarded.overrides.length, 1);
    assert.match(guarded.overrides[0], /thinking forced off for the auto-mode-reviewer-0\.6b preset/);
    assert.match(guarded.overrides[0], /trained on one-line verdicts/);
    // The input object is not mutated — the guard returns a new settings.
    const pinned: AutoModeSettings = {
      ...DEFAULT_SETTINGS,
      engineThinking: true,
      engineModel: { kind: "preset", presetId: ONE_LINE_VERDICT_PRESET_ID },
    };
    applyThinkingGuard(pinned);
    assert.equal(pinned.engineThinking, true, "the caller's object is untouched");
  });

  it("leaves other presets and an already-off flag alone", () => {
    for (const engineThinking of [true, false]) {
      const guarded = applyThinkingGuard({
        ...DEFAULT_SETTINGS,
        engineThinking,
        engineModel: { kind: "hf", repo: "a/b", file: "c.gguf" },
      });
      assert.equal(guarded.settings.engineThinking, engineThinking);
      assert.deepEqual(guarded.overrides, []);
    }
    const alreadyOff = applyThinkingGuard({
      ...DEFAULT_SETTINGS,
      engineThinking: false,
      engineModel: { kind: "preset", presetId: ONE_LINE_VERDICT_PRESET_ID },
    });
    assert.deepEqual(alreadyOff.overrides, []);
  });

  it("the merge applies the guard to a file that pinned thinking on", () => {
    const { dir, file } = tempFile(
      JSON.stringify({
        engineEnabled: true,
        engineThinking: true,
        engineModel: { kind: "preset", presetId: ONE_LINE_VERDICT_PRESET_ID },
      }),
    );
    try {
      const result = loadSettingsDetailed({ file, warn: () => {} });
      assert.equal(result.posture, "ready");
      assert.equal(result.settings.engineThinking, false);
      assert.equal(result.overrides.length, 1);
      assert.match(result.overrides[0], /thinking forced off/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a general model keeps its thinking setting — no override", () => {
    const { dir, file } = tempFile(
      JSON.stringify({
        engineEnabled: true,
        engineThinking: true,
        engineModel: { kind: "preset", presetId: "defiant-fable-4b-q4-km" },
      }),
    );
    try {
      const result = loadSettingsDetailed({ file, warn: () => {} });
      assert.equal(result.settings.engineThinking, true);
      assert.deepEqual(result.overrides, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a wrong-typed review budget degrades the file", () => {
    const { dir, file } = tempFile(JSON.stringify({ engineReviewBudgetMs: "fast" }));
    try {
      const result = loadSettingsDetailed({ file, warn: () => {} });
      assert.equal(result.posture, "degraded");
      assert.match(result.reason ?? "", /engineReviewBudgetMs/);
      assert.equal(result.settings.engineReviewBudgetMs, DEFAULT_SETTINGS.engineReviewBudgetMs);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("trustOwnConfig (local-only trusted boundary)", () => {
  it("defaults to false — the git version of the repo does not enable it", () => {
    assert.equal(DEFAULT_SETTINGS.trustOwnConfig, false);
  });

  it("loads from a valid partial file over the defaults", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-settings-"));
    try {
      const file = path.join(dir, "auto-mode-settings.json");
      fs.writeFileSync(file, JSON.stringify({ trustOwnConfig: true }));
      const result = loadSettingsDetailed({ file, warn: () => {} });
      assert.equal(result.posture, "ready");
      assert.equal(result.settings.trustOwnConfig, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a wrong-typed value degrades the file, naming the key", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-mode-settings-"));
    try {
      const file = path.join(dir, "auto-mode-settings.json");
      fs.writeFileSync(file, JSON.stringify({ trustOwnConfig: "yes" }));
      const result = loadSettingsDetailed({ file, warn: () => {} });
      assert.equal(result.posture, "degraded");
      assert.match(result.reason ?? "", /trustOwnConfig/);
      assert.deepEqual(result.settings, DEFAULT_SETTINGS);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
