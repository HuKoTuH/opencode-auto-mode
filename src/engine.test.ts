import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { binaryAssetName, resolveBinaryDir, resolveModelPath, parseChatResponse } from "./engine.js";
import { DEFAULT_SETTINGS, ENGINE_PRESETS, type AutoModeSettings } from "./settings.js";

describe("binaryAssetName", () => {
  it("maps win+cpu to the cpu zip", () => {
    assert.equal(binaryAssetName("cpu", "win32", "x64"), "llama-b13368-bin-win-cpu-x64.zip");
  });
  it("maps win+cuda to the cuda zip", () => {
    assert.equal(binaryAssetName("cuda", "win32", "x64"), "llama-b13368-bin-win-cuda-12.4-x64.zip");
  });
  it("maps linux+cpu to the ubuntu tar.gz", () => {
    assert.equal(binaryAssetName("cpu", "linux", "x64"), "llama-b13368-bin-ubuntu-x64.tar.gz");
  });
  it("maps macos arm64 to the macos tar.gz", () => {
    assert.equal(binaryAssetName("cpu", "darwin", "arm64"), "llama-b13368-bin-macos-arm64.tar.gz");
  });
  it("returns undefined for an unknown platform", () => {
    assert.equal(binaryAssetName("cpu", "freebsd", "x64"), undefined);
  });
});

describe("resolveModelPath", () => {
  it("resolves a preset to a path under the models dir", () => {
    const settings: AutoModeSettings = {
      ...DEFAULT_SETTINGS,
      engineModelsDir: "M:\\models",
      engineModel: { kind: "preset", presetId: ENGINE_PRESETS[0].id },
    };
    assert.equal(resolveModelPath(settings), "M:\\models\\" + ENGINE_PRESETS[0].file);
  });
  it("resolves an hf choice to a path under the models dir", () => {
    const settings: AutoModeSettings = {
      ...DEFAULT_SETTINGS,
      engineModelsDir: "M:\\models",
      engineModel: { kind: "hf", repo: "a/b", file: "c.gguf" },
    };
    assert.equal(resolveModelPath(settings), "M:\\models\\c.gguf");
  });
  it("passes a path choice through unchanged", () => {
    const settings: AutoModeSettings = {
      ...DEFAULT_SETTINGS,
      engineModel: { kind: "path", path: "X:\\d.gguf" },
    };
    assert.equal(resolveModelPath(settings), "X:\\d.gguf");
  });
  it("returns undefined for an unknown preset", () => {
    const settings: AutoModeSettings = {
      ...DEFAULT_SETTINGS,
      engineModel: { kind: "preset", presetId: "nope" },
    };
    assert.equal(resolveModelPath(settings), undefined);
  });
});

describe("parseChatResponse", () => {
  it("extracts the first choice content", () => {
    assert.equal(parseChatResponse({ choices: [{ message: { content: "ALLOW: x" } }] }), "ALLOW: x");
  });
  it("throws when there is no content", () => {
    assert.throws(() => parseChatResponse({ choices: [] }));
  });
});

import { ensureBinary, ensureModel, type EngineDeps } from "./engine.js";
import * as path from "node:path";

function fakeDeps(files: Record<string, string>, overrides: Partial<EngineDeps> = {}): EngineDeps {
  return {
    existsSync: (p: string) => files[p] !== undefined,
    mkdirSync: () => {},
    download: async (url: string, dest: string) => {
      files[dest] = url;
    },
    rename: (from: string, to: string) => {
      files[to] = files[from] ?? "";
      delete files[from];
    },
    extract: async (_archive: string, destDir: string) => {
      // Simulate a successful extraction producing the binary, so the
      // post-extract existence check in ensureBinary passes.
      files[path.join(destDir, "llama-server.exe")] = "";
    },
    log: () => {},
    spawn: () => ({ kill: () => {} }),
    // No server on the port by default: startEngine takes the spawn path.
    probe: async () => false,
    // In-memory lock: absent by default (pins override to drive it).
    readLock: () => undefined,
    writeLock: () => {},
    removeLock: () => {},
    pidAlive: () => true,
    health: async () => {},
    ...overrides,
  };
}

describe("ensureBinary", () => {
  it("downloads and extracts when the binary is missing", async () => {
    const settings: AutoModeSettings = { ...DEFAULT_SETTINGS, engineBinaryDir: "B" };
    const deps = fakeDeps({});
    const p = await ensureBinary(settings, deps.log, deps);
    assert.equal(p, "B\\llama-server.exe");
  });
  it("returns the existing path when present", async () => {
    const settings: AutoModeSettings = { ...DEFAULT_SETTINGS, engineBinaryDir: "B" };
    const deps = fakeDeps({ "B\\llama-server.exe": "" });
    const p = await ensureBinary(settings, deps.log, deps);
    assert.equal(p, "B\\llama-server.exe");
  });
});

describe("ensureModel", () => {
  it("downloads the preset GGUF when missing", async () => {
    const settings: AutoModeSettings = {
      ...DEFAULT_SETTINGS,
      engineModelsDir: "M",
      engineModel: { kind: "preset", presetId: ENGINE_PRESETS[0].id },
    };
    const deps = fakeDeps({});
    const p = await ensureModel(settings, deps.log, deps);
    assert.equal(p, "M\\" + ENGINE_PRESETS[0].file);
  });
  it("throws for an unknown preset", async () => {
    const settings: AutoModeSettings = {
      ...DEFAULT_SETTINGS,
      engineModel: { kind: "preset", presetId: "nope" },
    };
    const deps = fakeDeps({});
    await assert.rejects(() => ensureModel(settings, deps.log, deps));
  });
  it("downloads to <target>.part and promotes it via rename (a partial never sits at the final path)", async () => {
    const settings: AutoModeSettings = {
      ...DEFAULT_SETTINGS,
      engineModelsDir: "M",
      engineModel: { kind: "preset", presetId: ENGINE_PRESETS[0].id },
    };
    const files: Record<string, string> = {};
    const downloads: string[] = [];
    const deps = fakeDeps(files, {
      download: async (url: string, dest: string) => {
        downloads.push(dest);
        files[dest] = url;
      },
    });
    const target = "M\\" + ENGINE_PRESETS[0].file;
    const p = await ensureModel(settings, deps.log, deps);
    assert.equal(p, target);
    // The URL lands on the .part path; the rename promotes it to the target.
    assert.deepEqual(downloads, [`${target}.part`]);
    assert.ok(files[target]);
    assert.equal(files[`${target}.part`], undefined);
  });
});

import * as net from "node:net";
import * as http from "node:http";
import * as os from "node:os";
import { startEngine, getEngine, stopEngine, resetEngineSingleton, realDeps, ENGINE_LOCK_FILE, type EngineHandle, type EngineLock } from "./engine.js";

function engineSettings(overrides: Partial<AutoModeSettings> = {}): AutoModeSettings {
  return {
    ...DEFAULT_SETTINGS,
    engineBinaryDir: "B",
    enginePort: 9999,
    engineContextSize: 4096,
    engineModelsDir: "M",
    engineModel: { kind: "path", path: "M\\m.gguf" },
    ...overrides,
  };
}

/** Records what startEngine would spawn and how many times the handle was stopped. */
function recordingDeps(files: Record<string, string>) {
  const spawned: string[][] = [];
  let stops = 0;
  const deps = fakeDeps(files, {
    spawn: (exe, args) => {
      spawned.push([exe, ...args]);
      return { kill: () => { stops++; } };
    },
    health: async () => {},
  });
  return { deps, spawned, stops: () => stops };
}

describe("resolveBinaryDir", () => {
  it("defaults under the plugin root with a path node:fs can use", () => {
    const dir = resolveBinaryDir({ ...DEFAULT_SETTINGS });
    assert.equal(path.basename(dir), "bin");
    assert.ok(path.isAbsolute(dir), dir);
    // A leading separator means the URL pathname leaked into the path, which
    // Windows resolves against the current drive root instead of the plugin.
    if (process.platform === "win32") assert.ok(!dir.startsWith("\\"), dir);
  });
});

describe("startEngine", () => {
  it("spawns llama-server with the configured model, port, and context size", async () => {
    const { deps, spawned, stops } = recordingDeps({ "M\\m.gguf": "" });
    const handle = await startEngine(engineSettings(), () => {}, deps);
    assert.deepEqual(spawned, [
      [
        "B\\llama-server.exe",
        "-m", "M\\m.gguf",
        "--host", "127.0.0.1",
        "--port", "9999",
        "-c", "4096",
      ],
    ]);
    assert.equal(typeof handle.chat, "function");
    assert.equal(typeof handle.stop, "function");
    handle.stop();
    assert.equal(stops(), 1);
  });

  it("offloads every layer to the GPU on non-cpu backends", async () => {
    const { deps, spawned } = recordingDeps({ "M\\m.gguf": "" });
    const handle = await startEngine(engineSettings({ engineBackend: "cuda" }), () => {}, deps);
    assert.deepEqual(spawned[0].slice(-2), ["--n-gpu-layers", "99"]);
    handle.stop();
  });

  it("sends chat_template_kwargs.enable_thinking reflecting the setting", async () => {
    const chatBody = async (engineThinking: boolean): Promise<unknown> => {
      const { deps } = recordingDeps({ "M\\m.gguf": "" });
      const handle = await startEngine(engineSettings({ engineThinking }), () => {}, deps);
      const originalFetch = globalThis.fetch;
      let body: unknown;
      globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ choices: [{ message: { content: "ALLOW: x" } }] }));
      }) as typeof fetch;
      try {
        assert.equal(await handle.chat("BLOCK?"), "ALLOW: x");
      } finally {
        globalThis.fetch = originalFetch;
        handle.stop();
      }
      return body;
    };

    assert.deepEqual(await chatBody(false), {
      messages: [{ role: "user", content: "BLOCK?" }],
      temperature: 0,
      stream: false,
      chat_template_kwargs: { enable_thinking: false },
    });
    assert.deepEqual(await chatBody(true), {
      messages: [{ role: "user", content: "BLOCK?" }],
      temperature: 0,
      stream: false,
      chat_template_kwargs: { enable_thinking: true },
    });
  });

  it("sends a system turn when chat is given one (trained format)", async () => {
    const { deps } = recordingDeps({ "M\\m.gguf": "" });
    const handle = await startEngine(engineSettings(), () => {}, deps);
    const originalFetch = globalThis.fetch;
    let body: unknown;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: "DENY: direct push to main" } }] }));
    }) as typeof fetch;
    try {
      assert.equal(
        await handle.chat("The agent requested permission for:", "You are a security reviewer"),
        "DENY: direct push to main",
      );
    } finally {
      globalThis.fetch = originalFetch;
      handle.stop();
    }
    assert.deepEqual((body as { messages: unknown[] }).messages, [
      { role: "system", content: "You are a security reviewer" },
      { role: "user", content: "The agent requested permission for:" },
    ]);
  });

  it("passes the abort signal through to fetch", async () => {
    const { deps } = recordingDeps({ "M\\m.gguf": "" });
    const handle = await startEngine(engineSettings(), () => {}, deps);
    const originalFetch = globalThis.fetch;
    let seenSignal: AbortSignal | undefined;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      return new Response(JSON.stringify({ choices: [{ message: { content: "ALLOW: x" } }] }));
    }) as typeof fetch;
    try {
      const controller = new AbortController();
      assert.equal(await handle.chat("BLOCK?", undefined, controller.signal), "ALLOW: x");
      assert.equal(seenSignal, controller.signal);
    } finally {
      globalThis.fetch = originalFetch;
      handle.stop();
    }
  });
});

describe("startEngine port-probe reuse", () => {
  it("binds to a healthy server on the port instead of spawning — one server across warm-start bursts", async () => {
    const settings = engineSettings({ engineEnabled: true });
    let spawns = 0;
    let kills = 0;
    let probes = 0;
    const deps = fakeDeps({ "M\\m.gguf": "" }, {
      // First warm start: nothing on the port yet. Second: the first server
      // is up and healthy (a later instance of a reload burst).
      probe: async () => ++probes > 1,
      spawn: () => {
        spawns++;
        return { kill: () => { kills++; } };
      },
    });

    const first = await startEngine(settings, () => {}, deps);
    const second = await startEngine(settings, () => {}, deps);

    // ONE spawn total: the second warm start reused the first server.
    assert.equal(spawns, 1);
    assert.notEqual(first, second);

    // The reused handle posts to the SAME port...
    const originalFetch = globalThis.fetch;
    let url = "";
    globalThis.fetch = (async (u: string) => {
      url = u;
      return new Response(JSON.stringify({ choices: [{ message: { content: "ALLOW: x" } }] }));
    }) as typeof fetch;
    try {
      assert.equal(await second.chat("BLOCK?"), "ALLOW: x");
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.equal(url, "http://127.0.0.1:9999/v1/chat/completions");

    // ...and its stop() is a no-op: the spawner owns the kill.
    second.stop();
    assert.equal(kills, 0);
    first.stop();
    assert.equal(kills, 1);
  });

  it("collapses overlapping warm-starts onto one spawn", async () => {
    const settings = engineSettings({ engineEnabled: true });
    let spawns = 0;
    let probes = 0;
    const deps = fakeDeps({ "M\\m.gguf": "" }, {
      probe: async () => ++probes > 1,
      spawn: () => {
        spawns++;
        return { kill: () => {} };
      },
    });
    const [a, b] = await Promise.all([
      startEngine(settings, () => {}, deps),
      startEngine(settings, () => {}, deps),
    ]);
    // One handle spawned, the other bound to it — one server, not two.
    assert.equal(spawns, 1);
    assert.notEqual(a, b);
    a.stop();
    b.stop();
  });

  it("collapses a 4-load cross-realm burst onto ONE spawn — loads 2-4 reuse the listening sibling", async () => {
    const settings = engineSettings({ engineEnabled: true });
    let spawns = 0;
    let kills = 0;
    let probes = 0;
    const deps = fakeDeps({ "M\\m.gguf": "" }, {
      // Sibling realms: no shared slot, so EVERY load probes the port.
      // Load 1: nothing listening yet -> spawn. Loads 2-4: the first server
      // listens and its /health goes ok -> probe true -> reuse.
      probe: async () => ++probes > 1,
      spawn: () => {
        spawns++;
        return { kill: () => { kills++; } };
      },
    });
    const handles: EngineHandle[] = [];
    for (let load = 0; load < 4; load++) {
      handles.push(await startEngine(settings, () => {}, deps));
    }
    assert.equal(spawns, 1);
    // Loads 2-4 bound to the first server — their stops are no-ops...
    handles[1].stop();
    handles[2].stop();
    handles[3].stop();
    assert.equal(kills, 0);
    // ...the spawner owns the kill.
    handles[0].stop();
    assert.equal(kills, 1);
  });
});

/** An ephemeral port nothing listens on anymore (refused-connect pin). */
function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

/** An HTTP server answering `failures` 503s before 200 — a sibling
 * llama-server that listens but is not healthy yet. */
function loadingHttpServer(failures: number): Promise<{ port: number; server: http.Server }> {
  return new Promise((resolve) => {
    let served = 0;
    const server = http.createServer((_req, res) => {
      served++;
      if (served <= failures) {
        res.writeHead(503);
        res.end("loading");
      } else {
        res.writeHead(200);
        res.end("healthy");
      }
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      resolve({ port, server });
    });
  });
}

describe("realDeps.probe (TCP connect + health poll)", () => {
  it("cold start: nothing listening -> connect refused -> false fast (no window tax)", async () => {
    const port = await freePort();
    const t0 = Date.now();
    assert.equal(await realDeps.probe(`http://127.0.0.1:${port}`), false);
    // Refused must cost ~instantly — the old single-window poll burned the
    // full probe window on every cold start.
    assert.ok(Date.now() - t0 < 1_000, "connect-refused must not pay the poll window");
  });

  it("listening-but-not-healthy -> polls /health until healthy -> true", async () => {
    const { port, server } = await loadingHttpServer(2);
    try {
      assert.equal(await realDeps.probe(`http://127.0.0.1:${port}`), true);
    } finally {
      server.close();
    }
  });
});

/** In-memory engine lock for pins — the seam keeps them off the real tmpdir. */
function memoryLock(initial?: EngineLock): {
  read(): EngineLock | undefined;
  write(l: EngineLock): void;
  remove(): void;
} {
  let lock = initial;
  return {
    read: () => lock,
    write: (l: EngineLock) => { lock = l; },
    remove: () => { lock = undefined; },
  };
}

describe("startEngine cross-realm lock", () => {
  it("collapses a 4-load burst onto ONE spawn — loads 2-4 see the live lock and wait for health", async () => {
    const settings = engineSettings({ engineEnabled: true });
    let spawns = 0;
    let kills = 0;
    const lock = memoryLock();
    const deps = fakeDeps({ "M\\m.gguf": "" }, {
      // llama-server binds only AFTER the model loads: every realm sees a
      // refused connect during the burst — the lock is the signal.
      probe: async () => false,
      readLock: lock.read,
      writeLock: lock.write,
      removeLock: lock.remove,
      pidAlive: () => true, // the sibling realm is alive
      spawn: () => {
        spawns++;
        return { kill: () => { kills++; } };
      },
    });
    const handles: EngineHandle[] = [];
    for (let load = 0; load < 4; load++) {
      handles.push(await startEngine(settings, () => {}, deps));
    }
    assert.equal(spawns, 1);
    // Loads 2-4 waited on the sibling's health and reused — their stops are
    // no-ops; the spawner owns the kill (and the lock removal).
    handles[1].stop();
    handles[2].stop();
    handles[3].stop();
    assert.equal(kills, 0);
    handles[0].stop();
    assert.equal(kills, 1);
  });

  it("stale lock (dead pid or old ts) -> take over and spawn (no deadlock)", async () => {
    const settings = engineSettings({ engineEnabled: true });
    let spawns = 0;
    const countSpawn = () => { spawns++; return { kill: () => {} }; };

    // Dead pid: the lock is someone else's grave — take over.
    const deadDeps = fakeDeps({ "M\\m.gguf": "" }, {
      readLock: () => ({ pid: 424242, ts: Date.now() }),
      pidAlive: () => false,
      spawn: countSpawn,
    });
    await startEngine(settings, () => {}, deadDeps);
    assert.equal(spawns, 1);

    // Old ts (pid alive, lock stale): take over as well.
    spawns = 0;
    const staleDeps = fakeDeps({ "M\\m.gguf": "" }, {
      readLock: () => ({ pid: process.pid, ts: Date.now() - 120_000 }),
      pidAlive: () => true,
      spawn: countSpawn,
    });
    await startEngine(settings, () => {}, staleDeps);
    assert.equal(spawns, 1);
  });

  it("a failed start removes the lock — the retry re-spawns", async () => {
    const settings = engineSettings({ engineEnabled: true });
    let spawns = 0;
    let healthCalls = 0;
    const lock = memoryLock();
    const deps = fakeDeps({ "M\\m.gguf": "" }, {
      readLock: lock.read,
      writeLock: lock.write,
      removeLock: lock.remove,
      spawn: () => {
        spawns++;
        return { kill: () => {} };
      },
      health: async () => {
        healthCalls++;
        if (healthCalls === 1) throw new Error("never healthy");
      },
    });
    await assert.rejects(() => startEngine(settings, () => {}, deps));
    // The failed start removed the lock...
    assert.equal(lock.read(), undefined);
    // ...so a retry re-spawns (the second health call succeeds).
    const handle = await startEngine(settings, () => {}, deps);
    assert.ok(handle);
    assert.equal(spawns, 2);
    handle.stop();
  });
});

describe("engine lock file location", () => {
  it("lives under the OS temp dir, next to decisions.jsonl / events.log", () => {
    assert.equal(path.dirname(ENGINE_LOCK_FILE), path.join(os.tmpdir(), "opencode-auto-mode"));
    assert.equal(path.basename(ENGINE_LOCK_FILE), "engine.lock");
  });
});

describe("getEngine", () => {
  it("stays undefined while the engine is disabled", async () => {
    assert.equal(await getEngine({ ...DEFAULT_SETTINGS }, () => {}), undefined);
  });

  it("starts the server only once when two reviews race the first call", async () => {
    resetEngineSingleton(); // the start slot is process-global: start clean
    const settings = engineSettings({ engineEnabled: true });
    let spawns = 0;
    const deps = fakeDeps({ "M\\m.gguf": "" }, {
      spawn: () => {
        spawns++;
        return { kill: () => {} };
      },
    });
    const [a, b] = await Promise.all([
      getEngine(settings, () => {}, deps),
      getEngine(settings, () => {}, deps),
    ]);
    assert.equal(spawns, 1);
    assert.equal(a, b);
    await stopEngine();
  });

  it("returns the SAME handle on later calls — a running server survives reviews", async () => {
    const settings = engineSettings({ engineEnabled: true });
    const { deps, spawned, stops } = recordingDeps({ "M\\m.gguf": "" });
    const first = await getEngine(settings, () => {}, deps);
    // Later reviews: the same handle, no second spawn, nothing stopped — the
    // review path never stops the server.
    const second = await getEngine(settings, () => {}, deps);
    const third = await getEngine(settings, () => {}, deps);
    assert.equal(spawned.length, 1);
    assert.equal(first, second);
    assert.equal(second, third);
    assert.equal(stops(), 0);
    // The runtime stopper is dispose (stopEngine) only — after it, the next
    // getEngine starts a fresh server.
    await stopEngine();
    assert.equal(stops(), 1);
    const fresh = await getEngine(settings, () => {}, deps);
    assert.equal(spawned.length, 2);
    assert.notEqual(fresh, first);
    // Clean up through stopEngine (not fresh.stop()): the singleton cache is
    // module state that bun test shares across files — a leaked handle here
    // would be served to the next file's tests.
    await stopEngine();
  });

  it("retries the start after a failed one", async () => {
    // The failed start clears the process-global slot (getEngine's catch), so
    // the next call re-spawns — retry preserved across the slot.
    resetEngineSingleton();
    const settings = engineSettings({ engineEnabled: true });
    let healthCalls = 0;
    const deps = fakeDeps({ "M\\m.gguf": "" }, {
      health: async () => {
        healthCalls++;
        if (healthCalls === 1) throw new Error("never healthy");
      },
    });
    await assert.rejects(() => getEngine(settings, () => {}, deps));
    const handle = await getEngine(settings, () => {}, deps);
    assert.ok(handle);
    await stopEngine();
  });
});
