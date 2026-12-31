import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defaultPolicy } from "./policy.js";

describe("defaultPolicy", () => {
  it("ships conservative defaults", () => {
    const policy = defaultPolicy();
    assert.ok(policy.trusted.length > 0);
    assert.ok(policy.blocks.length > 0);
    assert.ok(policy.exceptions.length > 0);
    assert.match(policy.blocks.join("\n"), /exfiltrat/i);
  });

  it("prefers caller overrides", () => {
    const policy = defaultPolicy({
      trusted: ["my org"],
      blocks: ["no deploys on fridays"],
      exceptions: [],
    });
    assert.deepEqual(policy.trusted, ["my org"]);
    assert.deepEqual(policy.blocks, ["no deploys on fridays"]);
    assert.ok(policy.exceptions.length > 0);
  });

  it("trustOwnConfig widens the trusted boundary and carves out the plugin's own config", () => {
    const narrow = defaultPolicy();
    const own = defaultPolicy({ trustOwnConfig: true });
    assert.equal(own.trusted.length, narrow.trusted.length + 1);
    assert.match(own.trusted[own.trusted.length - 1], /plugin's own directory/);
    assert.equal(own.exceptions.length, narrow.exceptions.length + 1);
    assert.match(own.exceptions[own.exceptions.length - 1], /trustOwnConfig/);
    // Blocks are untouched — the exception is what lifts the own-config block.
    assert.deepEqual(own.blocks, narrow.blocks);
  });

  it("an explicit trusted/exceptions list still wins over the own-config widening", () => {
    const policy = defaultPolicy({ trusted: ["my org"], exceptions: ["mine"], trustOwnConfig: true });
    assert.deepEqual(policy.trusted, ["my org"]);
    assert.deepEqual(policy.exceptions, ["mine"]);
  });
});
