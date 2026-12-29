import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { reviewGenerate } from "./index.js";

describe("reviewGenerate", () => {
  it("uses the engine when enabled and available", async () => {
    const out = await reviewGenerate(true, { chat: async () => "ALLOW: e" }, async () => ({ text: "c" }), "p");
    assert.equal(out, "ALLOW: e");
  });
  it("falls back to ctx.generate.text when the engine is off", async () => {
    const out = await reviewGenerate(false, undefined, async () => ({ text: "c" }), "p");
    assert.equal(out, "c");
  });
  it("falls back to ctx.generate.text when the engine handle is missing", async () => {
    const out = await reviewGenerate(true, undefined, async () => ({ text: "c" }), "p");
    assert.equal(out, "c");
  });
});
