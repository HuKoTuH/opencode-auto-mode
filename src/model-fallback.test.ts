import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { servedModelFromError } from "./index.js";

describe("servedModelFromError", () => {
  it("extracts the served model from the not-loaded error", () => {
    assert.equal(
      servedModelFromError('The model "qwen4-35b-a3b-gsq-rco-q4_k_s-abliterated" is not loaded; currently serving "glimmer-gsq-rco-iq3_xxs". Load "qwen4-35b-a3b-gsq-rco-q4_k_s-abliterated" in Strata, or send one of the loaded names as "model".'),
      "glimmer-gsq-rco-iq3_xxs",
    );
  });

  it("returns undefined for unrelated errors", () => {
    assert.equal(servedModelFromError("timed out after 30000ms"), undefined);
    assert.equal(servedModelFromError(""), undefined);
  });
});
