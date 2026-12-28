import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadSettings, variantForMode } from "./settings.js";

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
