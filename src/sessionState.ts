/**
 * src/sessionState.ts — the per-session state that must survive a plugin reload.
 *
 * Two facts used to live only in memory (src/index.ts setup()): the composer
 * pill's mode override (`sessionModes`, owner task #11) and nothing else. Both
 * died on every reload — the config watcher reloads the plugin on writes inside
 * the watched dirs, and a reload is a fresh setup() — which is what made the
 * owner's mode revert mid-battle. Task #5 adds the second fact: the host's
 * «Разрешить всегда» answer, which the plugin never recorded, so the same
 * command asked again in the same session.
 *
 * HOST CONTRACT (what #5 is built on). The `permission.evaluate` hook event
 * (`PermissionEvaluation`: sessionID, agent, action, resources, metadata,
 * source, effect, message) does NOT carry the user's choice — it is the
 * plugin's one-way verdict channel. The choice lives on the host's EVENT bus:
 *   - `permission.asked`  → data { id, sessionID, action, resources, save?, … }
 *   - `permission.replied`→ data { sessionID, requestID, reply: "once" |
 *   "always" | "reject" }
 * `permission.replied` carries only the request id, so the asked event is
 * cached and folded when the reply lands (foldPermissionEvent). The host also
 * persists its own saved rules (`permission.saved`: action + resource per
 * project), but those are project-scoped and never reach the evaluate hook —
 * the plugin's memory is what stops the re-ask.
 *
 * Storage convention matches logger.ts / decisions.ts / state.ts / engine.ts:
 * under the OS temp dir, OUTSIDE the project (a write inside a watched dir
 * reloads the plugin, which stops llama-server). Each file keeps its own
 * TRIVIAL shape:
 *
 *   session-modes.json  { "<sessionId>": "<mode>" }
 *   allow-always.json   { "<sessionId>": ["<fingerprint>", …] }
 *
 * Writes are ATOMIC like the engine's model download (engine.ts
 * realDeps.download/rename): serialize to `<file>.part`, then rename over the
 * target, with the same Windows retry (a transient AV/indexer lock on the
 * destination fails the first rename). A crash mid-write leaves the `.part`
 * behind and never a truncated file at the final path.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SESSION_MODES, type SessionMode } from "./rpc.js";

/** The tmpdir state dir every runtime file of this plugin shares. */
export const STATE_DIR = path.join(os.tmpdir(), "opencode-auto-mode");
/** The pill's per-session mode overrides: { sessionId: mode }. */
export const SESSION_MODES_FILE = path.join(STATE_DIR, "session-modes.json");
/** The owner's «Разрешить всегда» lifts: { sessionId: fingerprints }. */
export const ALLOW_ALWAYS_FILE = path.join(STATE_DIR, "allow-always.json");

/** Pending asks kept while their reply is in flight (bounded — see below). */
const MAX_PENDING_ASKS = 100;

// ---------------------------------------------------------------------------
// Atomic write
// ---------------------------------------------------------------------------

/**
 * Write JSON atomically: `.part` then rename (the engine's download
 * convention). Returns false on failure — a state write must never crash the
 * caller, it only costs persistence.
 */
export function writeJsonAtomic(file: string, value: unknown): boolean {
  const part = `${file}.part`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(part, JSON.stringify(value, null, 2) + "\n");
    try {
      fs.renameSync(part, file);
    } catch {
      // Windows: MoveFileExW(MOVEFILE_REPLACE_EXISTING) overwrites an unlocked
      // dest on the first try — this retry covers a transient lock (AV/indexer
      // still holding the file); drop the dest and rename once more. Same
      // recovery as engine.ts realDeps.rename.
      fs.rmSync(file, { force: true });
      fs.renameSync(part, file);
    }
    return true;
  } catch {
    try {
      fs.rmSync(part, { force: true });
    } catch {
      // best effort — a stray .part costs nothing
    }
    return false;
  }
}

/** Read + parse a state file. "missing" and "malformed" are distinct because
 * the caller logs which one happened (a missing file on first run is normal,
 * a malformed one is a bug worth seeing). */
function readStateJson(file: string): { ok: true; value: unknown } | { ok: false; problem: "missing" | "malformed" } {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return { ok: false, problem: "missing" };
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, problem: "malformed" };
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// #11 — the session mode override
// ---------------------------------------------------------------------------

export interface SessionModesLoad {
  modes: Map<string, SessionMode>;
  /** Why the file was not usable; absent on a good load (even an empty one). */
  problem?: "missing" | "malformed";
}

/**
 * Load the mode overrides. A missing or malformed file yields an EMPTY map —
 * the pill falls back to transcript detection, exactly as before the file
 * existed — and entries naming a mode this build no longer knows (a stale
 * file from an older plugin) are dropped one by one, not wholesale.
 */
export function loadSessionModes(file: string = SESSION_MODES_FILE): SessionModesLoad {
  const modes = new Map<string, SessionMode>();
  const read = readStateJson(file);
  if (!read.ok) return { modes, problem: read.problem };
  if (!isPlainRecord(read.value)) return { modes, problem: "malformed" };
  for (const [sessionId, mode] of Object.entries(read.value)) {
    if (typeof mode === "string" && (SESSION_MODES as readonly string[]).includes(mode)) {
      modes.set(sessionId, mode as SessionMode);
    }
  }
  return { modes };
}

/** Persist the whole override map (atomic). False on a failed write. */
export function saveSessionModes(modes: Map<string, SessionMode>, file: string = SESSION_MODES_FILE): boolean {
  const value: Record<string, SessionMode> = {};
  for (const [sessionId, mode] of modes) value[sessionId] = mode;
  return writeJsonAtomic(file, value);
}

// ---------------------------------------------------------------------------
// #5 — «Разрешить всегда»
// ---------------------------------------------------------------------------

/**
 * The fingerprint of one evaluation: the action plus its resources. Exact on
 * purpose — the owner lifted THAT command, not its family, so `git status`
 * and `git status --short` are different rules. JSON-encoded so the state
 * file stays readable and the key is unambiguous (no separator collisions).
 */
export function allowAlwaysFingerprint(action: string, resources: readonly string[]): string {
  return JSON.stringify([action, [...resources]]);
}

export interface AllowAlwaysMemory {
  /** True when this session already lifted this exact evaluation. */
  has(sessionID: string, action: string, resources: readonly string[]): boolean;
  /** Record the owner's lift. Writes through to the state file. */
  remember(sessionID: string, action: string, resources: readonly string[]): void;
  /** How many fingerprints are recorded across all sessions. */
  size(): number;
}

export interface AllowAlwaysLoad {
  memory: AllowAlwaysMemory;
  /** Why the file was not usable; absent on a good load (even an empty one). */
  problem?: "missing" | "malformed";
}

/**
 * The lift memory: { sessionId → fingerprints }, seeded from `rules` (a load)
 * and written through on every `remember`. Unbounded by design — the set only
 * grows with the commands the owner actually lifted in a session.
 */
export function createAllowAlwaysMemory(opts: { file?: string; rules?: Map<string, Set<string>> } = {}): AllowAlwaysMemory {
  const file = opts.file ?? ALLOW_ALWAYS_FILE;
  const rules = opts.rules ?? new Map<string, Set<string>>();
  const snapshot = (): Record<string, string[]> => {
    const out: Record<string, string[]> = {};
    for (const [sessionID, fingerprints] of rules) out[sessionID] = [...fingerprints];
    return out;
  };
  return {
    has(sessionID, action, resources) {
      return rules.get(sessionID)?.has(allowAlwaysFingerprint(action, resources)) === true;
    },
    remember(sessionID, action, resources) {
      let fingerprints = rules.get(sessionID);
      if (!fingerprints) {
        fingerprints = new Set();
        rules.set(sessionID, fingerprints);
      }
      fingerprints.add(allowAlwaysFingerprint(action, resources));
      writeJsonAtomic(file, snapshot());
    },
    size() {
      let total = 0;
      for (const fingerprints of rules.values()) total += fingerprints.size;
      return total;
    },
  };
}

/** Load the lifts. Missing/malformed → an empty memory (the problem is
 * reported so setup can log it); per-session arrays that are not arrays of
 * strings are skipped entry by entry. */
export function loadAllowAlways(file: string = ALLOW_ALWAYS_FILE): AllowAlwaysLoad {
  const rules = new Map<string, Set<string>>();
  const read = readStateJson(file);
  if (read.ok && isPlainRecord(read.value)) {
    for (const [sessionID, fingerprints] of Object.entries(read.value)) {
      if (!Array.isArray(fingerprints)) continue;
      const set = new Set<string>();
      for (const fingerprint of fingerprints) {
        if (typeof fingerprint === "string") set.add(fingerprint);
      }
      if (set.size > 0) rules.set(sessionID, set);
    }
  }
  return {
    memory: createAllowAlwaysMemory({ file, rules }),
    ...(read.ok ? {} : { problem: read.problem }),
  };
}

// ---------------------------------------------------------------------------
// Folding the host's permission events into the memory
// ---------------------------------------------------------------------------

/** A request the host asked about, cached until its reply lands. */
export interface PendingAsk {
  sessionID: string;
  action: string;
  resources: string[];
}

/** The structural subset of the host's permission events this module reads. */
export type PermissionEvent =
  | {
      readonly type: "permission.asked";
      readonly data: {
        readonly id: string;
        readonly sessionID: string;
        readonly action: string;
        readonly resources: readonly string[];
      };
    }
  | {
      readonly type: "permission.replied";
      readonly data: {
        readonly sessionID: string;
        readonly requestID: string;
        readonly reply: "once" | "always" | "reject";
      };
    };

/**
 * Fold one host permission event into the memory. `permission.asked` caches
 * the request under its id — `permission.replied` carries ONLY the id, so the
 * action/resources have to come from the ask — and a reply of "always" records
 * the fingerprint for that session. "once" and "reject" drop the cached ask
 * without recording anything.
 *
 * Returns true when a rule was recorded (the caller logs it). Pure over its
 * arguments: the map and the memory are injected, so tests drive it with
 * synthetic events and no host.
 */
export function foldPermissionEvent(
  pendingAsks: Map<string, PendingAsk>,
  memory: AllowAlwaysMemory,
  event: PermissionEvent,
): boolean {
  if (event.type === "permission.asked") {
    pendingAsks.set(event.data.id, {
      sessionID: event.data.sessionID,
      action: event.data.action,
      resources: [...event.data.resources],
    });
    // Bound the cache: a reply that never lands (an interrupted session) must
    // not grow it forever. Maps keep insertion order, so the oldest goes.
    while (pendingAsks.size > MAX_PENDING_ASKS) {
      const oldest = pendingAsks.keys().next();
      if (oldest.done) break;
      pendingAsks.delete(oldest.value);
    }
    return false;
  }
  const ask = pendingAsks.get(event.data.requestID);
  pendingAsks.delete(event.data.requestID);
  if (!ask || event.data.reply !== "always") return false;
  memory.remember(ask.sessionID, ask.action, ask.resources);
  return true;
}