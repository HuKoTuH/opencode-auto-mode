/**
 * src/engine-spawn.test.ts — pins the child-process options the engine's REAL
 * deps pass to node:child_process: stdio passthrough + `windowsHide`, so
 * Windows pops no console window for llama-server.exe / tar (it flickered on
 * every (re)start otherwise).
 *
 * Own file on purpose: the child_process mock must be installed BEFORE
 * engine.js evaluates (its top-level `import { spawn }` captures the binding),
 * so engine.js is loaded here via dynamic import only — a static import would
 * freeze the real spawn into the module cache before the mock exists.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
// Ambient bun:test declaration: src/bun-test.d.ts (no bun-types in tsconfig).
import { mock } from "bun:test";

describe("realDeps spawn options", () => {
  it("passes stdio inherit + windowsHide to the llama-server and tar spawns", async () => {
    const calls: Array<{ exe: string; args: string[]; opts: unknown }> = [];
    mock.module("node:child_process", () => ({
      spawn: (exe: string, args: string[], opts: unknown) => {
        calls.push({ exe, args, opts });
        return { on: () => {}, kill: () => {} };
      },
    }));
    try {
      const { realDeps } = await import("./engine.js");

      realDeps.spawn("llama-server.exe", ["-m", "m.gguf"]);
      // extract spawns tar and never settles here (the fake child fires no
      // events) — void it; the spawn call itself is what gets pinned.
      void realDeps.extract("archive.zip", "dest");

      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0].opts, { stdio: "inherit", windowsHide: true });
      assert.deepEqual(calls[1].opts, { stdio: "inherit", windowsHide: true });
      assert.equal(calls[0].exe, "llama-server.exe");
      assert.equal(calls[1].exe, "tar");
    } finally {
      mock.restore();
    }
  });
});
