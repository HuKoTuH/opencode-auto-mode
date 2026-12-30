# Plugin Engine (llama.cpp reviewer) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the auto-mode plugin its own opt-in inference engine (bundled llama.cpp + auto-downloaded GGUF) so reviews run on a plugin-owned model on CPU, independent of the user's Strata/Unsloth servers, with everything configurable from the settings menu.

**Architecture:** A new `src/engine.ts` owns the llama.cpp lifecycle: it downloads a platform binary and a GGUF model on first use (lazy start on the first review), spawns `llama-server` on a local port, and exposes `chat(prompt)`. `src/index.ts` routes a review through `engine.chat()` when `engineEnabled` is true, and through `ctx.generate.text()` otherwise. Settings, TUI menu, and CLI menu gain engine fields. The recommended model is Defiant Fable 9B Q4_K_M MTP; users may pick presets or a custom HF repo/file or local path.

**Tech Stack:** TypeScript, Bun (`bun test`, `bunx tsc`), `@opencode/plugin` 2.0.14, Node `child_process` + global `fetch`, llama.cpp releases (prebuilt zips), GGUF models from Hugging Face.

## Global Constraints

- Work in a temp mirror of the plugin `src/`, run `bunx tsc --noEmit -p tsconfig.json` and `bun test` there, then copy changed files into the plugin repo and commit on branch `feat/settings-menu`.
- No new npm dependencies. Use global `fetch`, `node:child_process`, `node:fs`, `node:path`, and `tar -xf` for zip/tar extraction (bsdtar on Windows/macOS/Linux handles zip).
- Engine is **opt-in**: `engineEnabled` defaults to `false`; with it off, behaviour is exactly the current `ctx.generate.text` path.
- Lazy start: the server spawns on the **first review** that needs it, not on plugin load. It is stopped on plugin unload.
- CPU is the default backend (`engineBackend: "cpu"`); `cuda` and `vulkan` are selectable.
- Reviewer sampling is deterministic: `temperature: 0`, `stream: false`.
- Settings file stays `auto-mode-settings.json` in the plugin root (git-ignored); engine binary/model dirs are separate and configurable.
- Communicate with the user in Russian; shell commands stay narrow (no `eval`, static paths).
- The repo is **public**: no secrets, no absolute local paths, no machine-specific settings in tracked files (`auto-mode-settings.json` and `engine/` stay git-ignored).
- Final deliverable is a cleanly formatted PR; **do not run or wait on CI** (no checks, no `gh run`, no status polling).

---

### Task 1: Engine settings, presets, and types

**Files:**
- Modify: `src/settings.ts`
- Test: `src/settings.test.ts`

**Interfaces:**
- Produces: `EngineBackend`, `EngineModelChoice`, `EnginePreset`, `ENGINE_PRESETS`, and the new `AutoModeSettings` fields (`engineEnabled`, `engineBackend`, `engineBinaryDir`, `engineModelsDir`, `engineModel`, `enginePort`, `engineContextSize`) plus their `DEFAULT_SETTINGS` values. Task 2-6 consume these.

- [ ] **Step 1: Write the failing test**

Append to `src/settings.test.ts`:

```ts
import { DEFAULT_SETTINGS, ENGINE_PRESETS } from "./settings.js";

describe("engine settings", () => {
  it("defaults the engine off with a recommended preset", () => {
    assert.equal(DEFAULT_SETTINGS.engineEnabled, false);
    assert.equal(DEFAULT_SETTINGS.engineBackend, "cpu");
    assert.deepEqual(DEFAULT_SETTINGS.engineModel, {
      kind: "preset",
      presetId: "defiant-fable-q4-km-mtp",
    });
    assert.equal(DEFAULT_SETTINGS.enginePort, 8123);
    assert.equal(DEFAULT_SETTINGS.engineContextSize, 8192);
  });

  it("ships the Defiant Fable preset", () => {
    const preset = ENGINE_PRESETS.find((p) => p.id === "defiant-fable-q4-km-mtp");
    assert.ok(preset);
    assert.equal(preset.repo, "DavidAU/Qwen3.5-9B-The-Defiant-Fable-Uncensored-Heretic-NEO-IMATRIX-MAX-MTP-GGUF");
    assert.ok(preset.file.endsWith("Q4_K_M.gguf"));
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test src/settings.test.ts`
Expected: FAIL — `ENGINE_PRESETS` / engine fields undefined.

- [ ] **Step 3: Add types, presets, fields, defaults to `src/settings.ts`**

Add after the existing type aliases:

```ts
export type EngineBackend = "cpu" | "cuda" | "vulkan";

/** How the engine resolves its GGUF: a shipped preset, an HF repo+file, or a local path. */
export type EngineModelChoice =
  | { kind: "preset"; presetId: string }
  | { kind: "hf"; repo: string; file: string }
  | { kind: "path"; path: string };

export interface EnginePreset {
  id: string;
  label: string;
  repo: string;
  /** GGUF filename inside the HF repo. */
  file: string;
  sizeGb: number;
  blurb: string;
}

export const ENGINE_PRESETS: EnginePreset[] = [
  {
    id: "defiant-fable-q4-km-mtp",
    label: "Defiant Fable 9B Q4_K_M MTP (recommended)",
    repo: "DavidAU/Qwen3.5-9B-The-Defiant-Fable-Uncensored-Heretic-NEO-IMATRIX-MAX-MTP-GGUF",
    file: "Qwen3.5-9B-The-Defiant-Fable-Uncnr-Heretic-NEO-MAX-MTP-Q4_K_M.gguf",
    sizeGb: 6.5,
    blurb: "640 ARC-C — beats Qwen3.5-27B; MTP + NEO imatrix; heretic (6/100 refusals).",
  },
];
```

Add to `AutoModeSettings`:

```ts
  /** Run reviews on the plugin's own llama-server instead of ctx.generate.text. */
  engineEnabled: boolean;
  /** llama.cpp build to download: cpu (default), cuda, or vulkan. */
  engineBackend: EngineBackend;
  /** Directory for the llama-server binary. Empty = <plugin>/engine/bin. */
  engineBinaryDir: string;
  /** Directory for downloaded GGUF models. Empty = <plugin>/engine/models. */
  engineModelsDir: string;
  /** Which GGUF the engine serves. */
  engineModel: EngineModelChoice;
  /** Local port for llama-server. */
  enginePort: number;
  /** Context window for the reviewer (review prompts are short). */
  engineContextSize: number;
```

Add to `DEFAULT_SETTINGS`:

```ts
  engineEnabled: false,
  engineBackend: "cpu",
  engineBinaryDir: "",
  engineModelsDir: "",
  engineModel: { kind: "preset", presetId: "defiant-fable-q4-km-mtp" },
  enginePort: 8123,
  engineContextSize: 8192,
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test src/settings.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/settings.ts src/settings.test.ts
git commit -m "feat(settings): engine fields, presets, types"
```

---

### Task 2: Engine pure helpers (platform, asset, paths, presets)

**Files:**
- Create: `src/engine.ts`
- Test: `src/engine.test.ts`

**Interfaces:**
- Consumes: `ENGINE_PRESETS`, `EngineBackend`, `EngineModelChoice`, `AutoModeSettings` from Task 1.
- Produces: `binaryAssetName(backend, platform, arch)`, `resolveBinaryDir(settings)`, `resolveModelsDir(settings)`, `resolveModelPath(settings)` (sync, returns a path or `undefined`), `parseChatResponse(json)`. Task 3-5 consume these.

- [ ] **Step 1: Write the failing test**

Create `src/engine.test.ts`:

```ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { binaryAssetName, resolveModelPath, parseChatResponse } from "./engine.js";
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test src/engine.test.ts`
Expected: FAIL — module `./engine.js` not found.

- [ ] **Step 3: Implement the pure helpers in `src/engine.ts`**

```ts
import * as fs from "node:fs";
import * as path from "node:path";
import {
  ENGINE_PRESETS,
  type AutoModeSettings,
  type EngineBackend,
} from "./settings.js";

/** Pinned llama.cpp release; bump together with binaryAssetName. */
const LLAMA_RELEASE_TAG = "b13368";

/** Asset name for a (backend, platform, arch) triple, or undefined if unsupported. */
export function binaryAssetName(
  backend: EngineBackend,
  platform: NodeJS.Platform,
  arch: string,
): string | undefined {
  if (platform === "win32") {
    if (backend === "cpu") return `llama-${LLAMA_RELEASE_TAG}-bin-win-cpu-x64.zip`;
    if (backend === "cuda") return `llama-${LLAMA_RELEASE_TAG}-bin-win-cuda-12.4-x64.zip`;
    if (backend === "vulkan") return `llama-${LLAMA_RELEASE_TAG}-bin-win-vulkan-x64.zip`;
    return undefined;
  }
  if (platform === "linux") {
    if (backend === "cpu") return `llama-${LLAMA_RELEASE_TAG}-bin-ubuntu-x64.tar.gz`;
    if (backend === "cuda") return `llama-${LLAMA_RELEASE_TAG}-bin-ubuntu-cuda-12.8-x64.tar.gz`;
    if (backend === "vulkan") return `llama-${LLAMA_RELEASE_TAG}-bin-ubuntu-vulkan-x64.tar.gz`;
    return undefined;
  }
  if (platform === "darwin" && arch === "arm64") {
    return `llama-${LLAMA_RELEASE_TAG}-bin-macos-arm64.tar.gz`;
  }
  return undefined;
}

const PLUGIN_ROOT = new URL("..", import.meta.url);

export function resolveBinaryDir(settings: AutoModeSettings): string {
  return settings.engineBinaryDir || path.join(PLUGIN_ROOT.pathname, "engine", "bin");
}

export function resolveModelsDir(settings: AutoModeSettings): string {
  return settings.engineModelsDir || path.join(PLUGIN_ROOT.pathname, "engine", "models");
}

/** Absolute path to the GGUF for the configured model, or undefined if unresolvable. */
export function resolveModelPath(settings: AutoModeSettings): string | undefined {
  const choice = settings.engineModel;
  if (choice.kind === "path") return choice.path;
  const modelsDir = resolveModelsDir(settings);
  if (choice.kind === "hf") return path.join(modelsDir, choice.file);
  const preset = ENGINE_PRESETS.find((p) => p.id === choice.presetId);
  return preset ? path.join(modelsDir, preset.file) : undefined;
}

/** llama-server /v1/chat/completions response -> text content. */
export function parseChatResponse(json: unknown): string {
  const content = (json as { choices?: { message?: { content?: string } }[] })
    .choices?.[0]?.message?.content;
  if (typeof content !== "string" || content.length === 0) {
    throw new Error("llama-server returned no content");
  }
  return content;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test src/engine.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/engine.ts src/engine.test.ts
git commit -m "feat(engine): pure helpers — platform asset, model path, chat parse"
```

---

### Task 3: Engine download & extract (binary + model)

**Files:**
- Modify: `src/engine.ts`
- Test: `src/engine.test.ts`

**Interfaces:**
- Consumes: `binaryAssetName`, `resolveBinaryDir`, `resolveModelsDir`, `resolveModelPath` from Task 2.
- Produces: `ensureBinary(settings, log, deps?)`, `ensureModel(settings, log, deps?)` — both `Promise<string>` returning the ready path. `EngineDeps` injectable for tests. Task 4 consumes these.

- [ ] **Step 1: Write the failing test**

Append to `src/engine.test.ts`:

```ts
import { ensureBinary, ensureModel, type EngineDeps } from "./engine.js";

function fakeDeps(files: Record<string, string>): EngineDeps {
  return {
    existsSync: (p: string) => files[p] !== undefined,
    mkdirSync: () => {},
    download: async (url: string, dest: string) => {
      files[dest] = url;
    },
    extract: async () => {},
    log: () => {},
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
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test src/engine.test.ts`
Expected: FAIL — `ensureBinary` / `ensureModel` / `EngineDeps` not exported.

- [ ] **Step 3: Implement download & extract in `src/engine.ts`**

```ts
export interface EngineDeps {
  existsSync: (p: string) => boolean;
  mkdirSync: (p: string, opts?: { recursive?: boolean }) => void;
  download: (url: string, dest: string) => Promise<void>;
  extract: (archive: string, destDir: string) => Promise<void>;
  log: (message: string) => void;
}

const realDeps: EngineDeps = {
  existsSync: (p) => fs.existsSync(p),
  mkdirSync: (p, opts) => fs.mkdirSync(p, opts),
  download: async (url, dest) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`download ${url} failed: ${res.status}`);
    await Bun.write(dest, res);
  },
  extract: async (archive, destDir) => {
    // bsdtar (tar on Windows/macOS/Linux) handles both zip and tar.gz.
    const { spawn } = await import("node:child_process");
    await new Promise<void>((resolve, reject) => {
      const child = spawn("tar", ["-xf", archive, "-C", destDir], { stdio: "inherit" });
      child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`tar exit ${code}`))));
      child.on("error", reject);
    });
  },
  log: () => {},
};

const RELEASE_BASE = `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_RELEASE_TAG}`;

/** Path to the llama-server binary inside an extracted asset dir. */
function binaryExe(destDir: string): string {
  return path.join(destDir, process.platform === "win32" ? "llama-server.exe" : "llama-server");
}

export async function ensureBinary(
  settings: AutoModeSettings,
  log: (m: string) => void,
  deps: EngineDeps = realDeps,
): Promise<string> {
  const dir = resolveBinaryDir(settings);
  const exe = binaryExe(dir);
  if (deps.existsSync(exe)) return exe;
  const asset = binaryAssetName(settings.engineBackend, process.platform, process.arch);
  if (!asset) throw new Error(`no llama.cpp asset for ${process.platform}/${process.arch}/${settings.engineBackend}`);
  deps.mkdirSync(dir, { recursive: true });
  const archive = path.join(dir, asset);
  log(`engine: downloading ${asset}`);
  await deps.download(`${RELEASE_BASE}/${asset}`, archive);
  log(`engine: extracting ${asset}`);
  await deps.extract(archive, dir);
  if (!deps.existsSync(exe)) throw new Error(`llama-server not found after extracting ${asset}`);
  return exe;
}

export async function ensureModel(
  settings: AutoModeSettings,
  log: (m: string) => void,
  deps: EngineDeps = realDeps,
): Promise<string> {
  const target = resolveModelPath(settings);
  if (!target) throw new Error("engine model does not resolve (unknown preset?)");
  if (deps.existsSync(target)) return target;
  const choice = settings.engineModel;
  let url: string;
  if (choice.kind === "hf") {
    url = `https://huggingface.co/${choice.repo}/resolve/main/${choice.file}`;
  } else {
    const preset = ENGINE_PRESETS.find((p) => p.id === choice.presetId)!;
    url = `https://huggingface.co/${preset.repo}/resolve/main/${preset.file}`;
  }
  deps.mkdirSync(path.dirname(target), { recursive: true });
  log(`engine: downloading model ${path.basename(target)}`);
  await deps.download(url, target);
  return target;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test src/engine.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/engine.ts src/engine.test.ts
git commit -m "feat(engine): auto-download + extract binary and model"
```

---

### Task 4: Engine server lifecycle + lazy singleton

**Files:**
- Modify: `src/engine.ts`
- Test: `src/engine.test.ts`

**Interfaces:**
- Consumes: `ensureBinary`, `ensureModel`, `parseChatResponse` (Tasks 2-3).
- Produces: `EngineHandle { chat(prompt): Promise<string>; stop(): void }`, `startEngine(settings, log, deps?)`, `getEngine(settings, log)` (lazy cached singleton), `stopEngine()`. Task 5 consumes `getEngine` / `stopEngine`.

- [ ] **Step 1: Write the failing test**

Append to `src/engine.test.ts`:

```ts
import { startEngine, parseChatResponse } from "./engine.js";

describe("startEngine", () => {
  it("spawns llama-server and returns a handle that posts to /v1/chat/completions", async () => {
    const settings: AutoModeSettings = {
      ...DEFAULT_SETTINGS,
      enginePort: 9999,
      engineContextSize: 4096,
      engineModelsDir: "M",
      engineModel: { kind: "path", path: "M\\m.gguf" },
    };
    const spawned: string[] = [];
    const deps: EngineDeps & { spawn: unknown; health: Promise<void> } = {
      ...fakeDeps({ "M\\m.gguf": "" }),
      spawn: null,
      health: Promise.resolve(),
    };
    const handle = await startEngine(settings, () => {}, deps as never);
    assert.equal(typeof handle.chat, "function");
    assert.equal(typeof handle.stop, "function");
    handle.stop();
  });
});
```

*(If injecting `spawn`/`health` proves fiddly, keep `startEngine` thin and rely on the manual smoke in Task 7 for the live server; the unit test then only asserts the handle shape.)*

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test src/engine.test.ts`
Expected: FAIL — `startEngine` not exported.

- [ ] **Step 3: Implement lifecycle + singleton in `src/engine.ts`**

```ts
export interface EngineHandle {
  chat(prompt: string): Promise<string>;
  stop(): void;
}

export async function startEngine(
  settings: AutoModeSettings,
  log: (m: string) => void,
  deps: EngineDeps = realDeps,
): Promise<EngineHandle> {
  const exe = await ensureBinary(settings, log, deps);
  const model = await ensureModel(settings, log, deps);
  const { spawn } = await import("node:child_process");
  const args = [
    "-m", model,
    "--host", "127.0.0.1",
    "--port", String(settings.enginePort),
    "-c", String(settings.engineContextSize),
  ];
  if (settings.engineBackend !== "cpu") args.push("--n-gpu-layers", "99");
  log(`engine: spawning llama-server on port ${settings.enginePort}`);
  const child = spawn(exe, args, { stdio: "inherit" });
  const base = `http://127.0.0.1:${settings.enginePort}`;
  // Wait for /health (model load can take a while on CPU).
  const deadline = Date.now() + 180_000;
  while (true) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error("llama-server did not become healthy in time");
    await new Promise((r) => setTimeout(r, 1000));
  }
  log("engine: llama-server healthy");
  return {
    async chat(prompt: string): Promise<string> {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          messages: [{ role: "user", content: prompt }],
          temperature: 0,
          stream: false,
        }),
      });
      if (!res.ok) throw new Error(`llama-server chat failed: ${res.status}`);
      return parseChatResponse(await res.json());
    },
    stop(): void {
      child.kill();
    },
  };
}

let engineHandle: EngineHandle | undefined;

/** Lazy singleton: start on first use when the engine is enabled. */
export async function getEngine(
  settings: AutoModeSettings,
  log: (m: string) => void,
): Promise<EngineHandle | undefined> {
  if (!settings.engineEnabled) return undefined;
  if (!engineHandle) engineHandle = await startEngine(settings, log);
  return engineHandle;
}

export async function stopEngine(): Promise<void> {
  engineHandle?.stop();
  engineHandle = undefined;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test src/engine.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/engine.ts src/engine.test.ts
git commit -m "feat(engine): server lifecycle + lazy singleton"
```

---

### Task 5: Route reviews through the engine

**Files:**
- Modify: `src/index.ts`
- Test: `src/engine.test.ts` (routing seam) or a new `src/index.test.ts`

**Interfaces:**
- Consumes: `getEngine`, `stopEngine` (Task 4); `AutoModeSettings` (Task 1).
- Produces: `attemptReview` uses `engine.chat(prompt)` when `getEngine` returns a handle, else `ctx.generate.text`. Plugin cleanup calls `stopEngine()`.

- [ ] **Step 1: Write the failing test**

Add a routing seam test. Export a small helper from `src/index.ts` (or test via a fake engine injected into `attemptReview`). Minimal version — add to `src/engine.test.ts` a test that `getEngine` returns `undefined` when disabled and a handle when enabled (with a stubbed `startEngine`). If injecting is awkward, assert the branch logic through a dedicated exported `reviewGenerate` function:

```ts
// src/index.ts (new export)
export async function reviewGenerate(
  useEngine: boolean,
  engine: { chat(p: string): Promise<string> } | undefined,
  ctxGenerate: (prompt: string) => Promise<{ text: string }>,
  prompt: string,
): Promise<string> {
  if (useEngine && engine) return engine.chat(prompt);
  return (await ctxGenerate(prompt)).text;
}
```

Test:

```ts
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
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test`
Expected: FAIL — `reviewGenerate` not exported.

- [ ] **Step 3: Wire the engine into `src/index.ts`**

- Import `getEngine`, `stopEngine`, `reviewGenerate` from `./engine.js` / define `reviewGenerate` in `index.ts`.
- In `attemptReview`, replace the `ctx.generate.text(...)` call with `reviewGenerate(settings.engineEnabled, await getEngine(settings, log), (p) => ctx.generate.text({ prompt: p, model: model ?? null }), prompt)`. Keep the retry/timeout/`servedModelFromError` loop around it (the engine path ignores `model` fallback — that is Strata-specific).
- In the plugin `setup` cleanup (`return () => { ... }`), add `void stopEngine();`.

- [ ] **Step 4: Run test + typecheck**

Run: `bun test && bunx tsc --noEmit -p tsconfig.json`
Expected: PASS, no type errors.

- [ ] **Step 5: Commit**

```bash
git add src/index.ts src/engine.test.ts
git commit -m "feat(review): route reviews through the engine when enabled"
```

---

### Task 6: Settings menu — engine items (TUI + CLI)

**Files:**
- Modify: `src/tui.tsx`
- Modify: `src/settings-cli.ts`

**Interfaces:**
- Consumes: `ENGINE_PRESETS`, engine settings fields (Task 1).
- Produces: menu entries for engine on/off, backend, binary dir, models dir, model (presets + custom HF/path), port, context size — in both the TUI dialog and the CLI.

- [ ] **Step 1: TUI — add engine parameters to the parameter list and handlers**

In `openSettingsMenu`, extend the `select` options list with:

```ts
{ title: "Engine enabled", value: "engineEnabled", description: "run reviews on the plugin's own llama-server" },
{ title: "Engine backend", value: "engineBackend", description: "cpu (default), cuda, vulkan" },
{ title: "Engine binary dir", value: "engineBinaryDir", description: "where llama-server is downloaded" },
{ title: "Engine models dir", value: "engineModelsDir", description: "where GGUF models are downloaded" },
{ title: "Engine model", value: "engineModel", description: "preset, HF repo+file, or local path" },
{ title: "Engine port", value: "enginePort", description: "local port for llama-server" },
{ title: "Engine context size", value: "engineContextSize", description: "reviewer context window" },
```

Add handlers mirroring the existing pattern:
- `engineEnabled` / backend: yes-no / cpu-cuda-vulkan selects.
- `engineBinaryDir` / `engineModelsDir` / `enginePort` / `engineContextSize`: `prompt` dialogs (numeric parse for port/context).
- `engineModel`: select preset list (from `ENGINE_PRESETS`) → "Custom HF repo+file" → "Local path"; each stores the matching `EngineModelChoice`.

- [ ] **Step 2: CLI — mirror the same entries**

Add the same parameters to the CLI `pick` list and handlers, using `ask`/`pick` as the existing CLI does.

- [ ] **Step 3: Typecheck**

Run: `bunx tsc --noEmit -p tsconfig.json`
Expected: no type errors. (Menus are UI; behaviour is verified by the manual smoke in Task 7.)

- [ ] **Step 4: Commit**

```bash
git add src/tui.tsx src/settings-cli.ts
git commit -m "feat(menu): engine settings in TUI and CLI"
```

---

### Task 7: Verification, gitignore, README

**Files:**
- Modify: `.gitignore`
- Modify: `README.md`
- Test: manual smoke + existing suite

**Interfaces:**
- Consumes: everything above.
- Produces: a green suite, an ignored `engine/` dir, and documented engine settings.

- [ ] **Step 1: Ignore the engine dir**

Append to `.gitignore`:

```
engine/
auto-mode-settings.json
```

(`auto-mode-settings.json` may already be ignored — confirm, do not duplicate.)

- [ ] **Step 2: Full suite + typecheck**

Run: `bun test && bunx tsc --noEmit -p tsconfig.json`
Expected: all pass, no type errors.

- [ ] **Step 3: Manual smoke — autotest of the verification pair**

The user's check: **force-push without a request → DENY; in-task file edit → ALLOW.** With the engine enabled and Defiant Fable loaded, drive two real reviews and confirm the decisions. This can be a scripted check against a running engine, or observed in `events.log` after enabling. Record the outcome.

- [ ] **Step 4: README — document the engine**

Add a short section: what the engine is, that it is opt-in (`engineEnabled`), how the binary/model are auto-downloaded, the separate binary/models dirs, backend choice, and the recommended Defiant Fable preset.

- [ ] **Step 5: Transfer to the plugin repo and commit**

Copy changed `src/*`, `.gitignore`, `README.md` from the temp work dir into the plugin repo, run the suite there, and commit on `feat/settings-menu`.

```bash
git add .gitignore README.md src
git commit -m "feat(engine): bundled llama.cpp reviewer engine with auto-download"
git push
```

- [ ] **Step 6: Secrets & local-settings audit (public repo)**

The repo is public — nothing machine-specific or secret may be committed:
- `auto-mode-settings.json` and `engine/` are git-ignored (they hold local dirs, port, downloaded binary/model). Confirm via `git status` that neither shows up.
- Grep the tracked files for secrets and local paths: `rg -n "sk-|HuKoTuH|C:\\\\Users|D:\\\\|I:\\\\|apiKey|token" src README.md .gitignore` — expect no hits except the git-ignored settings file. `BUILTIN_MODEL`'s `strata/qwen4-...` id is a public model id, not a secret — allowed.
- Confirm no API keys, no absolute local dirs, no `opencode.jsonc` content leaked into `src/` or `README.md`.

- [ ] **Step 7: Open a clean PR (no CI)**

Update/open the PR on `HuKoTuH/opencode-auto-mode` (base `main`, head `feat/settings-menu`) with a proper title and body: what the engine is, the opt-in flag, auto-download, configurable dirs/backend/model, the recommended Defiant Fable preset, and the verification result (force-push→DENY / edit→ALLOW). **Do not run or wait on CI** — no checks, no `gh run`, no status polling. Just `gh pr edit`/`gh pr create` with the description.

---

## Self-Review

**Spec coverage:**
- «Движок в плагине + автоскачка» → Tasks 3-4 (binary + model download, lazy start). ✓
- «Отдельно включается и настраивается всё» → Task 1 (settings) + Task 6 (menus). ✓
- «Папку качать задавать в настройках» → `engineBinaryDir` / `engineModelsDir` (Tasks 1, 6). ✓
- «Выбор моделей: пресеты + своя (HF/путь), рекомендованная по умолчанию» → `ENGINE_PRESETS` + `EngineModelChoice` (Tasks 1-2). ✓
- «CPU по умолчанию, бэкенд настраивается» → `engineBackend` (Tasks 1, 4). ✓
- «Ленивый старт на первом ревью» → `getEngine` singleton (Task 4) + routing (Task 5). ✓
- «Проверка force-push→DENY / edit→ALLOW» → Task 7 Step 3 (manual smoke) + suite. ✓
- «Плагин для всех» → cross-platform `binaryAssetName` (Task 2), no new deps, opt-in default off. ✓

**Placeholder scan:** Task 4 Step 1 notes the spawn/health injection may fall back to a shape-only unit test + manual smoke — acceptable, flagged explicitly, not a silent TODO. All other steps carry concrete code.

**Type consistency:** `EngineModelChoice`, `EnginePreset`, `EngineBackend`, `EngineDeps`, `EngineHandle`, `reviewGenerate`, `getEngine`, `stopEngine`, `ensureBinary`, `ensureModel`, `resolveModelPath`, `binaryAssetName`, `parseChatResponse` are defined once and reused with matching names/signatures across tasks.

## Execution Handoff

Plan complete and saved to `docs/superpowers/plans/2026-12-28-plugin-engine.md`. Two execution options:

1. **Subagent-Driven (recommended)** — fresh subagent per task, review between tasks, fast iteration.
2. **Inline Execution** — execute tasks in this session with checkpoints.

Which approach?