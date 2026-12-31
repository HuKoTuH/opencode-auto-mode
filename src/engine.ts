import * as fs from "node:fs";
import * as path from "node:path";
import * as net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ENGINE_PRESETS,
  type AutoModeSettings,
  type EngineBackend,
} from "./settings.js";

/** Minimal Bun global declaration — tsconfig uses types:["node"], no bun-types here. */
declare const Bun: {
  write(path: string | URL, data: Response | string): Promise<number>;
};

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

// Plugin root (the directory holding src/). fileURLToPath, not URL.pathname:
// on Windows pathname keeps a leading "/" that node:fs then cannot stat.
const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));

export function resolveBinaryDir(settings: AutoModeSettings): string {
  return settings.engineBinaryDir || path.join(PLUGIN_ROOT, "engine", "bin");
}

export function resolveModelsDir(settings: AutoModeSettings): string {
  return settings.engineModelsDir || path.join(PLUGIN_ROOT, "engine", "models");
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

export interface EngineDeps {
  existsSync: (p: string) => boolean;
  mkdirSync: (p: string, opts?: { recursive?: boolean }) => void;
  download: (url: string, dest: string) => Promise<void>;
  /** Promote a finished download to its final path (rename-over-existing handled per platform). */
  rename: (from: string, to: string) => void;
  extract: (archive: string, destDir: string) => Promise<void>;
  /** Start llama-server; the handle only needs kill(). */
  spawn: (exe: string, args: string[]) => { kill(): void };
  /** True when the engine port already serves a healthy llama-server: a TCP
   * connect first (refused = nothing listening = false fast), then /health
   * polling while something listens (a sibling server mid-load). The
   * cross-realm dedupe — the globalThis start slot is not shared across
   * sibling plugin realms. */
  probe: (base: string) => Promise<boolean>;
  /** Resolve once llama-server answers /health; reject when it never does. */
  health: (base: string) => Promise<void>;
  log: (message: string) => void;
}

/** How long the health poll waits for the model to load (CPU can be slow). */
const HEALTH_TIMEOUT_MS = 180_000;

/**
 * Port probe, phase 1 — plain TCP connect to the engine port. Refused /
 * error / timeout = nothing listening, so startEngine spawns immediately
 * and a cold start pays NO poll window. The bound only catches a half-open
 * zombie socket; a localhost connect is instant either way.
 */
const ENGINE_PROBE_CONNECT_TIMEOUT_MS = 500;
/**
 * Port probe, phase 2 — once something LISTENS (a sibling llama-server still
 * loading the model), poll /health until healthy, bounded. This is the
 * cross-realm dedupe: reload bursts can land in sibling JS realms where the
 * process-global start slot (getEngine) is not shared, and the port is the
 * one resource all realms see.
 */
const ENGINE_PROBE_HEALTH_TIMEOUT_MS = 15_000;
/** Pause between phase-2 polls. */
const ENGINE_PROBE_POLL_MS = 250;

/**
 * Phase 1 of the port probe: a plain TCP connect — true when something
 * listens on the URL's host:port (a sibling llama-server mid-load, or an
 * earlier process's server). Refused / timeout / error = false.
 */
function tcpListening(url: URL): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: url.hostname, port: Number(url.port) });
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(ENGINE_PROBE_CONNECT_TIMEOUT_MS, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/**
 * Spawn options for every child the engine starts (tar extract + llama-server):
 * stdio passthrough, and `windowsHide` so Windows does not pop a console window
 * for the exe (it flickered on every (re)start otherwise). Exported for tests.
 */
export const CHILD_SPAWN_OPTIONS = { stdio: "inherit", windowsHide: true } as const;

export const realDeps: EngineDeps = {
  existsSync: (p) => fs.existsSync(p),
  mkdirSync: (p, opts) => fs.mkdirSync(p, opts),
  download: async (url, dest) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`download ${url} failed: ${res.status}`);
    await Bun.write(dest, res);
  },
  rename: (from, to) => {
    try {
      fs.renameSync(from, to);
    } catch {
      // Windows: MoveFileExW(MOVEFILE_REPLACE_EXISTING) overwrites an unlocked
      // dest on the first try — this retry covers a transient lock (AV/indexer
      // still holding the file) that fails the rename; drop the dest and retry
      // once. NOT the stale-partial case: a file already at the final path
      // never reaches rename (existsSync short-circuits before the download).
      fs.rmSync(to, { force: true });
      fs.renameSync(from, to);
    }
  },
  extract: async (archive, destDir) => {
    // bsdtar (tar on Windows/macOS/Linux) handles both zip and tar.gz.
    await new Promise<void>((resolve, reject) => {
      const child = spawn("tar", ["-xf", archive, "-C", destDir], CHILD_SPAWN_OPTIONS);
      child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`tar exit ${code}`))));
      child.on("error", reject);
    });
  },
  spawn: (exe, args) => spawn(exe, args, CHILD_SPAWN_OPTIONS),
  probe: async (base) => {
    // Phase 1 — TCP connect: refused/fails fast = nothing listening = the
    // caller spawns now (cold start pays nothing).
    const listening = await tcpListening(new URL(base));
    if (!listening) return false;
    // Phase 2 — something listens (a sibling server still loading the model):
    // poll /health until healthy, bounded.
    const deadline = Date.now() + ENGINE_PROBE_HEALTH_TIMEOUT_MS;
    while (true) {
      try {
        const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(ENGINE_PROBE_POLL_MS) });
        if (res.ok) return true;
      } catch {
        /* loading — keep polling within the bound */
      }
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, ENGINE_PROBE_POLL_MS));
    }
  },
  health: async (base) => {
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    while (true) {
      try {
        const res = await fetch(`${base}/health`);
        if (res.ok) return;
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error("llama-server did not become healthy in time");
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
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
  // An existing file wins, .part or not: a truncated GGUF predating the .part
  // convention stays broken (llama-server fails to load it, every retry pays
  // the full health poll) — delete the model file once to heal; .part only
  // guards new downloads.
  if (deps.existsSync(target)) return target;
  const choice = settings.engineModel;
  let url: string;
  if (choice.kind === "hf") {
    url = `https://huggingface.co/${choice.repo}/resolve/main/${choice.file}`;
  } else if (choice.kind === "path") {
    // Local path: the file is expected to already exist on disk.
    throw new Error(`engine model file not found: ${target}`);
  } else {
    const preset = ENGINE_PRESETS.find((p) => p.id === choice.presetId)!;
    url = `https://huggingface.co/${preset.repo}/resolve/main/${preset.file}`;
  }
  deps.mkdirSync(path.dirname(target), { recursive: true });
  log(`engine: downloading model ${path.basename(target)}`);
  // Download to <target>.part, then promote with a rename: an interrupted
  // download leaves the .part file behind, so a truncated GGUF never sits at
  // the final path where existsSync would accept it forever (llama-server
  // fails to load it, and every retry pays the full health poll first).
  const part = `${target}.part`;
  await deps.download(url, part);
  deps.rename(part, target);
  return target;
}

export interface EngineHandle {
  /**
   * One chat call. `system` is the trained-format system prompt
   * (src/reviewPrompt.ts): the engine review path sends system + user turns
   * in a single call; without it the prompt is user-only (smoke scripts and
   * the two-stage fallback, which predates the trained format).
   * `signal` aborts the request — llama-server stops the generation when the
   * client disconnects, so a timed-out review frees the server's single slot
   * instead of leaving a zombie generation running behind it. Upstream basis:
   * non-streamed requests cancel on client disconnect, and the conn_alive
   * check preempts the slot mid-decode; the pinned build postdates both.
   * Tests fake fetch, so nothing verifies this here — re-check /slots by hand
   * after bumping LLAMA_RELEASE_TAG.
   */
  chat(prompt: string, system?: string, signal?: AbortSignal): Promise<string>;
  /**
   * Kill the server this handle spawned. A handle bound to a REUSED server
   * (port-probe reuse in startEngine) has no child of its own — stop() is a
   * no-op there; the instance that spawned the server owns the kill.
   */
  stop(): void;
}

/**
 * The chat half of an EngineHandle: one POST to /v1/chat/completions on
 * `base`. Shared by a spawned handle and a handle bound to a REUSED server —
 * both post to the same port, so the request shape is identical.
 */
function chatOverHttp(base: string, settings: AutoModeSettings): EngineHandle["chat"] {
  return async (prompt: string, system?: string, signal?: AbortSignal): Promise<string> => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal,
      body: JSON.stringify({
        // Trained single-verdict format: system + user turns
        // (src/reviewPrompt.ts). User-only prompts stay valid for the
        // smoke scripts and the two-stage fallback.
        messages: [
          ...(system ? [{ role: "system", content: system }] : []),
          { role: "user", content: prompt },
        ],
        temperature: 0,
        stream: false,
        // llama-server ignores unknown kwargs, so this is harmless for
        // non-thinking templates; thinking templates honour enable_thinking.
        chat_template_kwargs: { enable_thinking: settings.engineThinking },
      }),
    });
    if (!res.ok) throw new Error(`llama-server chat failed: ${res.status}`);
    return parseChatResponse(await res.json());
  };
}

/**
 * Bring the engine up: probe the port for an existing healthy llama-server
 * FIRST (port-probe reuse — a reload burst's warm-starts collapse onto the
 * one server instead of each spawning their own); otherwise make sure the
 * binary and GGUF exist, spawn llama-server, and wait until it answers
 * /health. The returned handle posts to /v1/chat/completions; stop() kills
 * the server (a no-op for a handle bound to a reused server).
 */
export async function startEngine(
  settings: AutoModeSettings,
  log: (m: string) => void,
  deps: EngineDeps = realDeps,
): Promise<EngineHandle> {
  const base = `http://127.0.0.1:${settings.enginePort}`;

  // Port probe — the dedupe that works across realms: reload bursts can land
  // in sibling JS realms where the globalThis start slot (getEngine) is not
  // shared (battle: 4 sibling llama-server.exe processes, same parent, after
  // a restart). Connect refused = nothing listening = spawn now (cold start
  // pays nothing); connect succeeds = a sibling server is mid-load (or an
  // earlier process left one behind) — poll /health until healthy and bind a
  // handle to it instead of spawning a second one on the same port. The
  // reused handle has no child reference, so its stop() is a no-op — the
  // instance that spawned the server owns the kill (dispose-only stop).
  if (await deps.probe(base)) {
    log(`engine: reusing healthy llama-server on port ${settings.enginePort}`);
    return { chat: chatOverHttp(base, settings), stop: () => {} };
  }

  const exe = await ensureBinary(settings, log, deps);
  const model = await ensureModel(settings, log, deps);
  const args = [
    "-m", model,
    "--host", "127.0.0.1",
    "--port", String(settings.enginePort),
    "-c", String(settings.engineContextSize),
  ];
  if (settings.engineBackend !== "cpu") args.push("--n-gpu-layers", "99");
  log(`engine: spawning llama-server on port ${settings.enginePort}`);
  const child = deps.spawn(exe, args);
  try {
    await deps.health(base);
  } catch (err) {
    // Don't leave a server running that never became usable.
    child.kill();
    throw err;
  }
  log("engine: llama-server healthy");
  return {
    chat: chatOverHttp(base, settings),
    stop(): void {
      child.kill();
    },
  };
}

/**
 * Symbol key for the process-global engine slot — see EngineGlobalScope.
 */
const ENGINE_SLOT = Symbol("opencode-auto-mode.engine");

/**
 * globalThis shape carrying the engine start slot. A plugin reload creates a
 * NEW module instance with an empty cache, but llama-server is a
 * PROCESS-level resource: the in-flight/started start promise lives here, so
 * concurrent AND sequential warm-starts WITHIN one realm join the SAME
 * promise (one spawn). Reloads can land in sibling realms that do NOT share
 * globalThis (battle-observed) — the startEngine TCP-connect probe is the
 * dedupe there, making this slot the in-realm dedupe + backstop, not the
 * whole story.
 */
type EngineGlobalScope = typeof globalThis & {
  [ENGINE_SLOT]?: Promise<EngineHandle>;
};

function engineScope(): EngineGlobalScope {
  return globalThis as EngineGlobalScope;
}

/**
 * Process-global lazy singleton: start on first use when the engine is
 * enabled. The start *promise* (not the handle) lives on globalThis — two
 * concurrent first reviews must share one llama-server instead of each
 * spawning one on the same port. A plugin reload in the SAME realm joins the
 * same promise; a reload in a sibling realm (empty cache, separate
 * globalThis) falls through to the startEngine port probe. A failed start
 * clears the slot so the next call retries.
 */
export async function getEngine(
  settings: AutoModeSettings,
  log: (m: string) => void,
  deps: EngineDeps = realDeps,
): Promise<EngineHandle | undefined> {
  if (!settings.engineEnabled) return undefined;
  const scope = engineScope();
  let started = scope[ENGINE_SLOT];
  if (!started) {
    started = startEngine(settings, log, deps);
    scope[ENGINE_SLOT] = started;
    // A failed start clears the slot so the next call retries — but only
    // while it is still the cached promise (stopEngine may have swapped in a
    // newer start meanwhile).
    started.catch(() => {
      if (scope[ENGINE_SLOT] === started) scope[ENGINE_SLOT] = undefined;
    });
  }
  return started;
}

export async function stopEngine(): Promise<void> {
  const scope = engineScope();
  const promise = scope[ENGINE_SLOT];
  scope[ENGINE_SLOT] = undefined;
  // If the start is still pending, stop the handle once it is up rather than
  // blocking unload on a server that may never become healthy.
  const handle = await promise?.catch(() => undefined);
  handle?.stop();
}

/**
 * Test seam: clear the process-global start slot WITHOUT stopping the handle
 * (its owner stops it via stopEngine). Pins call it first so a start leaked
 * from an earlier case cannot be served here.
 */
export function resetEngineSingleton(): void {
  engineScope()[ENGINE_SLOT] = undefined;
}
