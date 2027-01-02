import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  allowAlwaysFingerprint,
  createAllowAlwaysMemory,
  foldPermissionEvent,
  loadAllowAlways,
  loadSessionModes,
  saveSessionModes,
  writeJsonAtomic,
  type PendingAsk,
  type PermissionEvent,
} from "./sessionState.js";
import { SESSION_MODES, type SessionMode } from "./rpc.js";

/** A temp file + its cleanup, the same shape the other test files use. */
function tmpFile(prefix: string): [string, () => void] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return [path.join(dir, "state.json"), () => fs.rmSync(dir, { recursive: true, force: true })];
}

const asked = (id: string, sessionID: string, action: string, resources: string[]): PermissionEvent => ({
  type: "permission.asked",
  data: { id, sessionID, action, resources },
});

const replied = (requestID: string, reply: "once" | "always" | "reject"): PermissionEvent => ({
  type: "permission.replied",
  data: { sessionID: "s-1", requestID, reply },
});

describe("allowAlwaysFingerprint (#5)", () => {
  it("is stable for the same action + resources", () => {
    assert.equal(
      allowAlwaysFingerprint("shell", ["git status"]),
      allowAlwaysFingerprint("shell", ["git status"]),
    );
  });

  it("separates a different command, a different action, and extra resources", () => {
    const base = allowAlwaysFingerprint("shell", ["git status"]);
    assert.notEqual(base, allowAlwaysFingerprint("shell", ["git status --short"]));
    assert.notEqual(base, allowAlwaysFingerprint("edit", ["git status"]));
    assert.notEqual(base, allowAlwaysFingerprint("shell", ["git status", "extra"]));
  });

  it("cannot be confused by a separator inside a resource (JSON-encoded)", () => {
    // A naive "action + resource" join would collide on these two.
    assert.notEqual(
      allowAlwaysFingerprint("shell", ['a","b']),
      allowAlwaysFingerprint("shell", ["a", '","b']),
    );
  });
});

describe("foldPermissionEvent (#5) — the host's choice into the memory", () => {
  it("records the lift when the owner answers «always»", () => {
    const [file, cleanup] = tmpFile("auto-mode-ss-always-");
    try {
      const memory = createAllowAlwaysMemory({ file });
      const pending = new Map<string, PendingAsk>();
      assert.equal(foldPermissionEvent(pending, memory, asked("r-1", "s-1", "shell", ["make deploy"])), false);
      assert.equal(foldPermissionEvent(pending, memory, replied("r-1", "always")), true);
      assert.equal(memory.has("s-1", "shell", ["make deploy"]), true);
      assert.equal(pending.size, 0);
    } finally {
      cleanup();
    }
  });

  it("records nothing for «once» or «reject», and drops the cached ask", () => {
    const [file, cleanup] = tmpFile("auto-mode-ss-once-");
    try {
      const memory = createAllowAlwaysMemory({ file });
      const pending = new Map<string, PendingAsk>();
      foldPermissionEvent(pending, memory, asked("r-1", "s-1", "shell", ["make deploy"]));
      assert.equal(foldPermissionEvent(pending, memory, replied("r-1", "once")), false);
      assert.equal(memory.has("s-1", "shell", ["make deploy"]), false);
      foldPermissionEvent(pending, memory, asked("r-2", "s-1", "shell", ["make deploy"]));
      assert.equal(foldPermissionEvent(pending, memory, replied("r-2", "reject")), false);
      assert.equal(memory.has("s-1", "shell", ["make deploy"]), false);
      assert.equal(pending.size, 0);
    } finally {
      cleanup();
    }
  });

  it("ignores a reply whose ask was never seen (a reload lost the cache)", () => {
    const [file, cleanup] = tmpFile("auto-mode-ss-orphan-");
    try {
      const memory = createAllowAlwaysMemory({ file });
      const pending = new Map<string, PendingAsk>();
      assert.equal(foldPermissionEvent(pending, memory, replied("r-ghost", "always")), false);
      assert.equal(memory.size(), 0);
    } finally {
      cleanup();
    }
  });

  it("scopes the lift to the session that answered it", () => {
    const [file, cleanup] = tmpFile("auto-mode-ss-scope-");
    try {
      const memory = createAllowAlwaysMemory({ file });
      const pending = new Map<string, PendingAsk>();
      foldPermissionEvent(pending, memory, asked("r-1", "s-1", "shell", ["make deploy"]));
      foldPermissionEvent(pending, memory, replied("r-1", "always"));
      assert.equal(memory.has("s-1", "shell", ["make deploy"]), true);
      assert.equal(memory.has("s-2", "shell", ["make deploy"]), false);
    } finally {
      cleanup();
    }
  });

  it("bounds the pending-ask cache — a reply that never lands cannot grow it forever", () => {
    const [file, cleanup] = tmpFile("auto-mode-ss-bound-");
    try {
      const memory = createAllowAlwaysMemory({ file });
      const pending = new Map<string, PendingAsk>();
      for (let i = 0; i < 150; i++) {
        foldPermissionEvent(pending, memory, asked(`r-${i}`, "s-1", "shell", [`cmd-${i}`]));
      }
      assert.ok(pending.size <= 100, `pending cache grew to ${pending.size}`);
      // The oldest ask was evicted; the newest is still foldable.
      assert.equal(foldPermissionEvent(pending, memory, replied("r-0", "always")), false);
      assert.equal(foldPermissionEvent(pending, memory, replied("r-149", "always")), true);
    } finally {
      cleanup();
    }
  });
});

describe("allow-always persistence (#5)", () => {
  it("writes the lift to the state file and reads it back", () => {
    const [file, cleanup] = tmpFile("auto-mode-ss-persist-");
    try {
      createAllowAlwaysMemory({ file }).remember("s-1", "shell", ["make deploy"]);
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string[]>;
      assert.deepEqual(Object.keys(raw), ["s-1"]);
      assert.equal(raw["s-1"].length, 1);
      // A fresh memory (the next plugin load) sees the lift.
      assert.equal(loadAllowAlways(file).memory.has("s-1", "shell", ["make deploy"]), true);
    } finally {
      cleanup();
    }
  });

  it("missing file → empty memory, problem reported", () => {
    const [file, cleanup] = tmpFile("auto-mode-ss-missing-");
    try {
      const load = loadAllowAlways(file);
      assert.equal(load.memory.size(), 0);
      assert.equal(load.problem, "missing");
    } finally {
      cleanup();
    }
  });

  it("corrupt file → empty memory, problem reported", () => {
    const [file, cleanup] = tmpFile("auto-mode-ss-corrupt-");
    try {
      fs.writeFileSync(file, "{ not json");
      const load = loadAllowAlways(file);
      assert.equal(load.memory.size(), 0);
      assert.equal(load.problem, "malformed");
    } finally {
      cleanup();
    }
  });

  it("a malformed entry is skipped without losing the good ones", () => {
    const [file, cleanup] = tmpFile("auto-mode-ss-partial-");
    try {
      fs.writeFileSync(
        file,
        JSON.stringify({ "s-1": [allowAlwaysFingerprint("shell", ["make deploy"]), 42], "s-2": "nope" }),
      );
      const load = loadAllowAlways(file);
      assert.equal(load.problem, undefined);
      assert.equal(load.memory.has("s-1", "shell", ["make deploy"]), true);
      assert.equal(load.memory.size(), 1);
    } finally {
      cleanup();
    }
  });
});

describe("session mode persistence (#11)", () => {
  it("saves the override map and loads it back into a fresh map", () => {
    const [file, cleanup] = tmpFile("auto-mode-ss-modes-");
    try {
      const modes = new Map<string, SessionMode>();
      modes.set("s-1", "full-access");
      modes.set("s-2", "read-only");
      assert.equal(saveSessionModes(modes, file), true);
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { "s-1": "full-access", "s-2": "read-only" });
      const loaded = loadSessionModes(file);
      assert.equal(loaded.problem, undefined);
      assert.equal(loaded.modes.get("s-1"), "full-access");
      assert.equal(loaded.modes.get("s-2"), "read-only");
      assert.equal(loaded.modes.size, 2);
    } finally {
      cleanup();
    }
  });

  it("missing file → empty map, problem reported", () => {
    const [file, cleanup] = tmpFile("auto-mode-ss-modes-missing-");
    try {
      const loaded = loadSessionModes(file);
      assert.equal(loaded.modes.size, 0);
      assert.equal(loaded.problem, "missing");
    } finally {
      cleanup();
    }
  });

  it("corrupt file → empty map, problem reported", () => {
    const [file, cleanup] = tmpFile("auto-mode-ss-modes-corrupt-");
    try {
      fs.writeFileSync(file, "not json at all");
      const loaded = loadSessionModes(file);
      assert.equal(loaded.modes.size, 0);
      assert.equal(loaded.problem, "malformed");
    } finally {
      cleanup();
    }
  });

  it("drops a stale mode this build no longer knows, keeps the rest", () => {
    const [file, cleanup] = tmpFile("auto-mode-ss-modes-stale-");
    try {
      fs.writeFileSync(file, JSON.stringify({ "s-1": "yolo", "s-2": SESSION_MODES[0] }));
      const loaded = loadSessionModes(file);
      assert.equal(loaded.problem, undefined);
      assert.equal(loaded.modes.get("s-1"), undefined);
      assert.equal(loaded.modes.size, 1);
    } finally {
      cleanup();
    }
  });

  it("every mode the pill offers round-trips", () => {
    const [file, cleanup] = tmpFile("auto-mode-ss-modes-all-");
    try {
      const modes = new Map<string, SessionMode>();
      SESSION_MODES.forEach((mode, i) => modes.set(`s-${i}`, mode));
      saveSessionModes(modes, file);
      const loaded = loadSessionModes(file);
      assert.equal(loaded.modes.size, SESSION_MODES.length);
      for (const [id, mode] of modes) assert.equal(loaded.modes.get(id), mode);
    } finally {
      cleanup();
    }
  });
});

describe("writeJsonAtomic", () => {
  it("leaves no .part behind and overwrites the target", () => {
    const [file, cleanup] = tmpFile("auto-mode-ss-atomic-");
    try {
      assert.equal(writeJsonAtomic(file, { a: 1 }), true);
      assert.equal(writeJsonAtomic(file, { a: 2 }), true);
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { a: 2 });
      assert.equal(fs.existsSync(`${file}.part`), false);
    } finally {
      cleanup();
    }
  });

  it("an unwritable target reports false instead of throwing", () => {
    // A directory where the file should be: the rename has nothing to land on.
    const [file, cleanup] = tmpFile("auto-mode-ss-atomic-bad-");
    try {
      fs.mkdirSync(file);
      assert.equal(writeJsonAtomic(file, { a: 1 }), false);
    } finally {
      cleanup();
    }
  });
});