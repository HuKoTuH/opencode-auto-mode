import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizePath, redirectTargets, segmentsOf, stripQuotes } from "./shell-text.js";

describe("normalizePath", () => {
  it("unifies separators and drops a trailing slash (keeping '/' itself)", () => {
    assert.equal(normalizePath("C:\\Users\\me\\"), "C:/Users/me");
    assert.equal(normalizePath("/repo/"), "/repo");
    assert.equal(normalizePath("/"), "/");
    assert.equal(normalizePath("src/index.ts"), "src/index.ts");
  });
});

describe("stripQuotes", () => {
  it("strips one layer of matching surrounding quotes only", () => {
    assert.equal(stripQuotes('"a b"'), "a b");
    assert.equal(stripQuotes("'a b'"), "a b");
    assert.equal(stripQuotes('"a b'), '"a b'); // unbalanced: untouched
    assert.equal(stripQuotes("a b"), "a b");
  });
});

describe("segmentsOf", () => {
  it("delegates to the Step 3 normalizer (the ONE split path)", () => {
    assert.deepEqual(segmentsOf('bash -c "git status && rm -rf /"'), ["git status", "rm -rf /"]);
  });
});

describe("redirectTargets", () => {
  it("collects redirect targets, skips fd redirects, strips quotes, caps at 50", () => {
    assert.deepEqual(redirectTargets("echo x > .env"), [".env"]);
    assert.deepEqual(redirectTargets("cat a >> 'out.txt' && echo b > \"log file\""), ["out.txt", "log file"]);
    assert.deepEqual(redirectTargets("echo x 2>&1"), []);
    const many = Array.from({ length: 60 }, (_, i) => `> f${i}`).join(" ");
    assert.equal(redirectTargets(many).length, 50);
  });
});
