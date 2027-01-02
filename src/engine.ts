import * as fs from "node:fs";
import * as os from "node:os";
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
// Exported: the trusted-boundary rule (trustOwnConfig) makes this directory
// editable, and src/index.ts is where that option is wired.
export const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));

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
   * polling while something listens. The fast path for an ALREADY-LISTENING
   * server — llama-server binds only AFTER the model loads, so a refused
   * connect cannot see a sibling mid-start; the lock file does. */
  probe: (base: string) => Promise<boolean>;
  /** Resolve once llama-server answers /health within timeoutMs; reject when
   * it never does. */
  health: (base: string, timeoutMs: number) => Promise<void>;
  /** Cross-realm start lock (engine.lock): the realm starting the server
   * writes { pid, ts }; siblings consult it instead of spawning. The test
   * seam — pins run the lock in memory, not the real tmpdir file. */
  readLock: () => EngineLock | undefined;
  writeLock: (lock: EngineLock) => void;
  removeLock: () => void;
  /** Whether a pid is still alive (process.kill(pid, 0) semantics). */
  pidAlive: (pid: number) => boolean;
  log: (message: string) => void;
}

/** The cross-realm start lock's payload: who is starting, and when. */
export interface EngineLock {
  pid: number;
  ts: number;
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
 * Port probe, phase 2 — once something LISTENS (an earlier process's server,
 * or a sibling that finished loading), poll /health until healthy, bounded.
 */
const ENGINE_PROBE_HEALTH_TIMEOUT_MS = 15_000;
/** Pause between phase-2 polls. */
const ENGINE_PROBE_POLL_MS = 250;

/**
 * Cross-realm start lock — the same tmpdir convention as decisions.jsonl /
 * events.log. Holds { pid, ts } of the realm currently starting the server.
 * llama-server binds its port only AFTER the model loads, so a refused
 * connect cannot tell a cold start from a sibling mid-start; the lock file
 * (shared across realms, unlike the globalThis slot) can. Exported for tests.
 */
export const ENGINE_LOCK_FILE = path.join(os.tmpdir(), "opencode-auto-mode", "engine.lock");

/** A sibling's lock counts as live while its ts is younger than this. */
const ENGINE_LOCK_FRESH_MS = 90_000;
/** How long to wait for a sibling realm's server to become healthy before
 * taking over and spawning (the sibling's start may have died). */
const ENGINE_LOCK_WAIT_MS = 15_000;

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
  health: async (base, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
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
  readLock: () => {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(ENGINE_LOCK_FILE, "utf8"));
      if (
        typeof parsed === "object" && parsed !== null &&
        typeof (parsed as EngineLock).pid === "number" &&
        typeof (parsed as EngineLock).ts === "number"
      ) {
        return parsed as EngineLock;
      }
      return undefined;
    } catch {
      // Absent or malformed — treat as no lock.
      return undefined;
    }
  },
  writeLock: (lock) => {
    try {
      fs.mkdirSync(path.dirname(ENGINE_LOCK_FILE), { recursive: true });
      fs.writeFileSync(ENGINE_LOCK_FILE, JSON.stringify(lock));
    } catch {
      // Best effort — a lock we cannot write only costs dedupe.
    }
  },
  removeLock: () => {
    try {
      fs.rmSync(ENGINE_LOCK_FILE, { force: true });
    } catch {
      // Best effort.
    }
  },
  pidAlive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      // EPERM: alive but not ours (another user) — still alive.
      return (err as NodeJS.ErrnoException).code !== "ESRCH";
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
   * Kill the server this handle spawned AND remove the start lock. A handle
   * bound to a REUSED server (port probe or sibling-lock reuse in
   * startEngine) has no child of its own — stop() is a no-op there; the
   * instance that spawned the server owns the kill and the lock.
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
 * Bring the engine up: probe the port for an already-LISTENING healthy
 * llama-server (fast path); then consult the cross-realm start lock (a
 * sibling realm mid-start — the port cannot see it, llama-server binds only
 * after the model loads); otherwise take the lock and spawn. The returned
 * handle posts to /v1/chat/completions; stop() kills the server AND removes
 * the lock (a reused handle's stop() is a no-op — its siblings own those).
 */
export async function startEngine(
  settings: AutoModeSettings,
  log: (m: string) => void,
  deps: EngineDeps = realDeps,
): Promise<EngineHandle> {
  const base = `http://127.0.0.1:${settings.enginePort}`;

  // 1. Port probe — the fast path for an ALREADY-LISTENING server (an
  // earlier process's server, or a sibling that finished loading): refused
  // connect costs nothing, listening + healthy → reuse. Refused does NOT
  // mean "no sibling starting" — the bind comes after the model load, so
  // the lock below carries that case.
  if (await deps.probe(base)) {
    log(`engine: reusing healthy llama-server on port ${settings.enginePort}`);
    return { chat: chatOverHttp(base, settings), stop: () => {} };
  }

  // 2. Cross-realm start lock: reload bursts land in sibling JS realms where
  // neither the globalThis slot nor the port is shared during a load. A live
  // pid + fresh ts means a sibling is starting the server — wait for its
  // /health instead of spawning a second one. Stale lock / dead pid / a
  // sibling that never gets healthy → take over and spawn.
  const lock = deps.readLock();
  if (lock && deps.pidAlive(lock.pid) && Date.now() - lock.ts < ENGINE_LOCK_FRESH_MS) {
    log(`engine: sibling realm (pid ${lock.pid}) is starting the server — waiting for /health`);
    try {
      await deps.health(base, ENGINE_LOCK_WAIT_MS);
      log(`engine: reusing healthy llama-server (sibling realm pid ${lock.pid})`);
      return { chat: chatOverHttp(base, settings), stop: () => {} };
    } catch {
      log("engine: sibling server never became healthy — taking over");
    }
  }

  deps.writeLock({ pid: process.pid, ts: Date.now() });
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
    await deps.health(base, HEALTH_TIMEOUT_MS);
  } catch (err) {
    // Don't leave a server running that never became usable — and don't
    // leave the lock behind: a retry must be able to re-spawn.
    child.kill();
    deps.removeLock();
    throw err;
  }
  log("engine: llama-server healthy");
  return {
    chat: chatOverHttp(base, settings),
    stop(): void {
      child.kill();
      // Best-effort lock removal rides the kill: dispose (stopEngine →
      // handle.stop) frees the lock for a later start.
      deps.removeLock();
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
 * globalThis (battle-observed) — the filesystem start lock in startEngine is
 * the dedupe there (the port probe is the fast path for an already-listening
 * server), making this slot the in-realm dedupe + backstop, not the whole
 * story.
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
 * globalThis) falls through to the startEngine cross-realm start lock. A
 * failed start clears the slot so the next call retries.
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

// ---------------------------------------------------------------------------
// Review queue: observability + busy escalation (task #10)
// ---------------------------------------------------------------------------
// Field evidence (live windows): the engine is ONE llama-server slot. Under
// load reviews queue behind each other and a queued review could eat three
// 90 s timeouts before escalating — 270 s of the user waiting on a slot that
// was busy the whole time — while events.log recorded nothing about the
// queue, so "queued behind a busy engine" and "engine actually stuck" were
// indistinguishable. The pieces below report the queue per review and give
// the review a wall budget that routes it to the host reviewer instead of
// stacking timeouts on a contended slot.

/** Queue depth and slot occupancy at a moment in time. */
export interface EngineQueueState {
  /** Reviews waiting for the slot (the running one is not counted here). */
  queued: number;
  /** Reviews running right now — 1 means the single slot is occupied. */
  inFlight: number;
}

/** What the queue knew about a review: what it waited behind, and how long. */
export interface EngineQueueArrival {
  /** ms timestamp the review was enqueued — the wall budget starts here. */
  queuedAt: number;
  /** Reviews already queued when this one arrived: its wait comes from them. */
  ahead: number;
  /** Reviews still waiting behind it when it was admitted. */
  behind: number;
  /** Slot occupancy on arrival (1 = the engine was already serving). */
  inFlight: number;
  /** ms from enqueue to admission. */
  waitedMs: number;
}

export interface EngineQueueOptions {
  /** Serialize the reviews so the single slot is not saturated (default true). */
  serialize?: boolean;
  /** Fires when the review is admitted, with what the queue knew about it. */
  onAdmit?: (arrival: EngineQueueArrival) => void;
}

export interface EngineQueue {
  /** Run `fn` as the next review; `serialize: false` runs it immediately. */
  run<T>(fn: () => Promise<T>, opts?: EngineQueueOptions): Promise<T>;
  /** Current queue depth and slot occupancy — the busy check. */
  state(): EngineQueueState;
}

/**
 * The review queue the engine path serializes on. Same contract as the old
 * `serializeReview` (one review at a time, a failure never wedges the chain),
 * plus the two things the engine needs to be diagnosable: a live `state()`
 * and an admission report per review.
 */
export function createEngineQueue(): EngineQueue {
  /** Reviews waiting for the slot; the running one is counted in inFlight. */
  let queued = 0;
  /** Reviews running right now. */
  let inFlight = 0;
  /** Tail of the serialized chain — every run() links onto it. */
  let chain: Promise<unknown> = Promise.resolve();

  const run = <T>(fn: () => Promise<T>, opts: EngineQueueOptions = {}): Promise<T> => {
    const serialize = opts.serialize ?? true;
    const queuedAt = Date.now();
    const ahead = queued;
    const inFlightOnArrival = inFlight;
    queued++;
    const body = async (): Promise<T> => {
      queued--;
      inFlight++;
      opts.onAdmit?.({ queuedAt, ahead, behind: queued, inFlight: inFlightOnArrival, waitedMs: Date.now() - queuedAt });
      try {
        return await fn();
      } finally {
        inFlight--;
      }
    };
    const result = serialize ? chain.then(body, body) : body();
    // The chain survives a rejection: the next review still runs.
    if (serialize) chain = result.then(() => {}, () => {});
    return result;
  };

  return { run, state: () => ({ queued, inFlight }) };
}

/**
 * The wall budget for ONE review on the engine path: queue wait + every
 * attempt + the retry delays between them. `startedAt` is when the review was
 * ENQUEUED, so time spent waiting for the slot counts against the budget.
 */
export interface EngineReviewBudget {
  /** Total wall the review may spend, ms (settings.engineReviewBudgetMs). */
  totalMs: number;
  /** Per-attempt timeout, ms — the ceiling the budget clamps to. */
  attemptTimeoutMs: number;
  /** ms timestamp the review's clock started. */
  startedAt: number;
}

/** Where a review runs once the engine is up. */
export interface EngineRoute {
  /** "engine" = the local reviewer; "host" = the host reviewer path. */
  route: "engine" | "host";
  /** Why the host path took it. Absent when the route is "engine". */
  reason?: "busy" | "budget";
}

/**
 * Per-attempt timeout for the next engine attempt: the configured timeout
 * clamped to what is left of the wall budget. 0 means the budget is spent —
 * the caller stops retrying instead of stacking another full timeout.
 */
export function attemptTimeoutMs(budget: EngineReviewBudget, now: number = Date.now()): number {
  return Math.max(0, Math.min(budget.attemptTimeoutMs, budget.totalMs - (now - budget.startedAt)));
}

/**
 * Route a review that reached the engine path.
 *
 * "host" (the host reviewer, ctx.generate.text) on either trigger:
 *  - busy: the engine was not idle when the review arrived — reviews were
 *    already queued ahead of it, or a generation was in flight. Stacking
 *    three timeouts behind a contended slot buys nothing (field evidence: a
 *    queued review ate 90 s x 3 while the engine served someone else).
 *  - budget: the review's wall budget is spent.
 * Otherwise "engine", with the attempt timeout clamped to the budget left.
 */
export function routeEngineReview(
  arrival: EngineQueueArrival | undefined,
  budget: EngineReviewBudget,
  now: number = Date.now(),
): EngineRoute {
  if (attemptTimeoutMs(budget, now) <= 0) return { route: "host", reason: "budget" };
  if (arrival !== undefined && (arrival.ahead > 0 || arrival.inFlight > 0)) {
    return { route: "host", reason: "busy" };
  }
  return { route: "engine" };
}

/**
 * The observability record for one engine review — ONE events.log line per
 * review. `enableThinking` is the flag the engine ACTUALLY sent (the thinking
 * guard already ran at settings merge), so a live window can be attributed to
 * the thinking configuration directly instead of by inference; the queue
 * fields tell "queued behind a busy engine" (ahead > 0, waitedMs large) from
 * "engine actually stuck" (ahead 0, and the attempt timed out anyway).
 */
export interface EngineReviewRecord {
  enableThinking: boolean;
  route: "engine" | "host";
  reason?: "busy" | "budget";
  ahead: number;
  inFlight: number;
  waitedMs: number;
}

export function engineReviewRecord(
  settings: AutoModeSettings,
  arrival: EngineQueueArrival | undefined,
  route: EngineRoute,
): EngineReviewRecord {
  return {
    enableThinking: settings.engineThinking,
    route: route.route,
    ...(route.reason !== undefined ? { reason: route.reason } : {}),
    ahead: arrival?.ahead ?? 0,
    inFlight: arrival?.inFlight ?? 0,
    waitedMs: arrival?.waitedMs ?? 0,
  };
}
