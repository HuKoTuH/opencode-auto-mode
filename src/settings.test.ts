import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_SETTINGS,
  ENGINE_PRESETS,
  loadSettings,
  saveSettings,
  variantForMode,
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

describe("saveSettings persistence", () => {
  it("round-trips through auto-mode-settings.json and cleans up", () => {
    // The settings file lives at the plugin root (parent of src/), git-ignored.
    // Regression: on Windows URL.pathname keeps a leading "/", so the old
    // mkdirSync/write path failed and settings were never persisted.
    const file = fileURLToPath(new URL("../auto-mode-settings.json", import.meta.url));
    const previous = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    try {
      saveSettings({ ...DEFAULT_SETTINGS, reviewTimeoutMs: 12345 });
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
    assert.equal(DEFAULT_SETTINGS.engineEnabled, false);
    assert.equal(DEFAULT_SETTINGS.engineThinking, false);
    assert.equal(DEFAULT_SETTINGS.engineBackend, "cpu");
    assert.deepEqual(DEFAULT_SETTINGS.engineModel, {
      kind: "preset",
      presetId: "auto-mode-reviewer-0.6b",
    });
    assert.equal(DEFAULT_SETTINGS.enginePort, 8123);
    assert.equal(DEFAULT_SETTINGS.engineContextSize, 8192);
  });

  it("ships the fine-tuned auto-mode reviewer preset (the default)", () => {
    const preset = ENGINE_PRESETS.find((p) => p.id === "auto-mode-reviewer-0.6b");
    assert.ok(preset);
    assert.equal(preset.repo, "HuKoTuH/auto-mode-reviewer-0.6b");
    assert.equal(preset.file, "auto-mode-reviewer-0.6b-Q4_K_M.gguf");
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
