import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

// ---------------------------------------------------------------------------
// The GUI half of opencode-auto-mode for OpenCode Desktop (Rune).
//
// Two contributions, both bridged to the server part over the RPC contract
// in src/rpc.ts (capability `server-rpc`, contract 1.15):
//
//   - Settings page (Settings › Auto-mode) + the "Auto-mode settings"
//     palette/slash command: all 21 settings, grouped into cards. The server
//     reads auto-mode-settings.json once on load, so every save toasts
//     "applies on restart" — same wording as the TUI menu's alert.
//   - Composer mode pill: a momentary toggle above the session's composer.
//     Click → RPC setSessionMode → server-side per-session override; the
//     capsule flips instantly (optimistic cache), no message submit needed.
//
// The settings shape below MIRRORS src/settings.ts (AutoModeSettings + the
// ENGINE_PRESETS ids/labels/blurbs) on purpose: the desktop runtime may lack
// node:fs/node:url, and importing ../src/settings.ts would drag the GUI part
// out of self-containment. Keep the mirror in sync when a setting is added.
// KNOWN OMISSION: `trustOwnConfig` (added to settings.ts after this file —
// PR #12, the local-only trust-boundary toggle) has no row here; save()
// spreads the fetched settings, so the key still round-trips untouched.
// ---------------------------------------------------------------------------

type ModelMode = "inherit" | "explicit" | "builtin";
type VariantMode = "inherit" | "low" | "off" | "custom";
type ReviewScope = "all" | "prompts";
type EngineBackend = "cpu" | "cuda" | "vulkan";
type SafetyLevel = "standard" | "strict" | "paranoid";
type SessionMode = "auto" | "read-only" | "all-edits" | "full-access";

type EngineModelChoice =
  | { kind: "preset"; presetId: string }
  | { kind: "hf"; repo: string; file: string }
  | { kind: "path"; path: string };

interface AutoModeSettings {
  modelMode: ModelMode;
  model?: { id: string; providerID: string };
  useSecondSlotForReviewer: boolean;
  variantMode: VariantMode;
  variant?: string;
  reviewTimeoutMs: number;
  maxReviewAttempts: number;
  retryDelayMs: number;
  contextTimeoutMs: number;
  maxConsecutiveDenials: number;
  maxTotalDenials: number;
  reviewScope: ReviewScope;
  allowInProjectEdits: boolean;
  secretProtection: boolean;
  safetyLevel: SafetyLevel;
  engineEnabled: boolean;
  engineThinking: boolean;
  engineBackend: EngineBackend;
  engineBinaryDir: string;
  engineModelsDir: string;
  engineModel: EngineModelChoice;
  enginePort: number;
  engineContextSize: number;
}

/** Mirror of ENGINE_PRESETS in src/settings.ts — id/label/blurb plus the
 * GUI-only `fineTuned` flag. The dropdown offers the fine-tuned presets only
 * (owner, task #13: «не обученные не предлагаем пока»), by their FULL names;
 * the untrained ones stay in this list — a choice made in settings.json or the
 * TUI must still describe itself in the row — but stay off the menu. A future
 * fine-tuned preset (Gemma E2B, Granite H-Tiny) joins the menu by flipping this
 * flag on its entry; no UI code changes. */
const ENGINE_PRESETS = [
  {
    id: "auto-mode-reviewer-0.6b",
    fineTuned: true,
    label: "ревьюер auto-mode 0.6B (дообученный)",
    blurb: "Дообучен под строгое ревью разрешений; проходит гейт 6/6+2/2; ~36× быстрее 4B.",
  },
  {
    id: "defiant-fable-q4-km-mtp",
    fineTuned: false,
    label: "Defiant Fable 9B Q4_K_M MTP (сильнейшая универсальная)",
    blurb: "640 ARC-C — обходит Qwen3.5-27B; MTP + NEO imatrix; heretic (6/100 отказов).",
  },
  {
    id: "defiant-fable-4b-q4-km",
    fineTuned: false,
    label: "Qwen3.5-4B Claude-OS Heretic Q4_K_M (быстрая)",
    blurb: "DavidAU Claude-4.6-OS heretic thinking на 4B; середина скорость/качество на CPU.",
  },
  {
    id: "defiant-fable-2b-q4-km",
    fineTuned: false,
    label: "Qwen3.5-2B Claude-OS Heretic Q4_K_M (самая быстрая)",
    blurb: "Та же семья Claude-OS heretic на 2B; самый лёгкий полноценный вариант для медленных CPU.",
  },
  {
    id: "zero-coder-0-8b-q4-km",
    fineTuned: false,
    label: "Qwen3-Zero-Coder-Reasoning 0.8B Q4_K_M imat (крошечная)",
    blurb: "DavidAU Qwen3-Zero-Coder reasoning 0.8B, NEO imatrix Q4_K_M; 528 МБ, самая быстрая из всех.",
  },
] as const;

const SEG_MODEL_MODE = [
  { id: "inherit", label: "Наследовать" },
  { id: "explicit", label: "Явная" },
  { id: "builtin", label: "Встроенная" },
];
const SEG_VARIANT_MODE = [
  { id: "inherit", label: "Наследовать" },
  { id: "low", label: "Низкий" },
  { id: "off", label: "Выкл" },
  { id: "custom", label: "Свой" },
];
const SEG_REVIEW_SCOPE = [
  { id: "all", label: "Все разрешения" },
  { id: "prompts", label: "Только 'ask'" },
];
const SEG_SAFETY_LEVEL = [
  { id: "standard", label: "Стандартный" },
  { id: "strict", label: "Строгий" },
  { id: "paranoid", label: "Параноидальный" },
];
const SEG_ENGINE_BACKEND = [
  { id: "cpu", label: "cpu" },
  { id: "cuda", label: "cuda" },
  { id: "vulkan", label: "vulkan" },
];
/** The engine-model dropdown's options: the FINE-TUNED presets under their
 * FULL names, then the custom kinds. Built from ENGINE_PRESETS.fineTuned, so a
 * new fine-tuned model (Gemma E2B, Granite H-Tiny) joins the menu as one more
 * list entry — no UI code. The untrained presets stay in ENGINE_PRESETS (their
 * label still describes a saved choice) but are not offered here; they remain
 * reachable by typing their HF repo+file into the custom inputs. */
const ENGINE_MODEL_OPTIONS: { value: string; label: string }[] = [
  ...ENGINE_PRESETS.filter((p) => p.fineTuned).map((p) => ({ value: p.id, label: p.label })),
  { value: "custom-hf", label: "Своя модель… (HF-репозиторий + файл)" },
  { value: "local-path", label: "Своя модель… (локальный путь)" },
];

/** The value the dropdown shows for the current choice. An untrained preset
 * (or an unknown id) matches no option, so the host falls back to `placeholder`
 * — the row's description still carries that preset's full label + blurb. */
function engineModelValue(s: AutoModeSettings): string {
  const m = s.engineModel;
  if (m.kind === "hf") return "custom-hf";
  if (m.kind === "path") return "local-path";
  return m.presetId;
}

/** What the closed dropdown reads when the stored choice is not on the menu:
 * the saved preset's own full name, else a plain prompt. */
function engineModelPlaceholder(s: AutoModeSettings): string {
  const m = s.engineModel;
  if (m.kind !== "preset") return "Выберите модель";
  const p = ENGINE_PRESETS.find((x) => x.id === m.presetId);
  return p ? p.label : "Выберите модель";
}

/** The engine-model row's description: the FULL label (+ blurb) of whatever
 * the dropdown selects — the menu carries the full names, the description adds
 * what each model is for. */
function engineModelDescription(s: AutoModeSettings): string {
  const m = s.engineModel;
  if (m.kind === "preset") {
    const p = ENGINE_PRESETS.find((x) => x.id === m.presetId);
    return p ? `${p.label} — ${p.blurb}` : m.presetId;
  }
  if (m.kind === "hf") {
    return m.repo || m.file ? `HF: ${m.repo} / ${m.file}` : "HF-репозиторий+файл";
  }
  return m.path ? `локальный путь: ${m.path}` : "локальный путь";
}

/** Settings search entries — one per settingsRow id, mirroring the TUI menu. */
const SEARCH_ENTRIES = [
  { id: "model", title: "Модель", description: "наследовать модель сессии или задать явную", keywords: "reviewer providerID" },
  { id: "variant", title: "Вариант рассуждения", description: "inherit, low, off (none) или свой id", keywords: "reasoning effort" },
  { id: "reviewTimeoutMs", title: "Таймаут ревью", description: "сколько ждёт одна попытка ревью (ms)" },
  { id: "maxReviewAttempts", title: "Максимум попыток ревью", description: "попыток на стадию ревью перед эскалацией" },
  { id: "retryDelayMs", title: "Задержка повтора", description: "пауза между попытками ревью (ms)" },
  { id: "contextTimeoutMs", title: "Таймаут контекста", description: "ожидание поиска сессии / транскрипта (ms)" },
  { id: "maxConsecutiveDenials", title: "Максимум отказов подряд", description: "подстраховка перед вопросом к пользователю" },
  { id: "maxTotalDenials", title: "Максимум отказов всего", description: "подстраховка перед вопросом к пользователю" },
  { id: "reviewScope", title: "Область ревью", description: "ревьюить каждое разрешение или только 'ask'" },
  { id: "allowInProjectEdits", title: "Разрешить правки внутри проекта", description: "авто-разрешение edit/write внутри проекта" },
  { id: "secretProtection", title: "Защита секретов", description: "жёсткий блок на чтение/запись .env, ключей, credentials" },
  { id: "safetyLevel", title: "Уровень безопасности", description: "standard (ASK разрешён), strict (fail-closed), paranoid (максимальный консервативизм)" },
  { id: "useSecondSlotForReviewer", title: "Второй слот для ревьюера", description: "Strata parallel=2 держит кэш чата в слоте 0" },
  { id: "engineEnabled", title: "Движок включён", description: "ревью на собственном llama-server плагина", keywords: "llama" },
  { id: "engineThinking", title: "Размышления движка", description: "выводить рассуждение через chat_template_kwargs.enable_thinking", keywords: "llama" },
  { id: "engineBackend", title: "Бэкенд движка", description: "cpu (по умолчанию), cuda, vulkan", keywords: "llama gpu" },
  { id: "engineBinaryDir", title: "Каталог бинарников движка", description: "куда скачивается llama-server", keywords: "llama" },
  { id: "engineModelsDir", title: "Каталог моделей движка", description: "куда скачиваются GGUF-модели", keywords: "llama gguf" },
  { id: "engineModel", title: "Модель движка", description: "пресет, HF-репозиторий+файл или локальный путь", keywords: "llama gguf hf" },
  { id: "enginePort", title: "Порт движка", description: "локальный порт llama-server", keywords: "llama" },
  { id: "engineContextSize", title: "Размер контекста движка", description: "окно контекста ревьюера", keywords: "llama" },
];

/** Refetch a session's mode at most this often from the pill's show(). */
const MODE_REFRESH_MS = 15_000;

/** Russian display label for a session mode value (the RPC SessionMode). */
function modeLabel(mode: SessionMode): string {
  switch (mode) {
    case "read-only":
      return "только чтение";
    case "all-edits":
      return "все правки";
    case "full-access":
      return "полный доступ";
    default:
      return "авто";
  }
}

/** A mode's icon plus how it is colored: a `Tone` status color, or an explicit
 * `Color` token when no tone fits. The host's Tone union has exactly four
 * members ("success" | "warning" | "danger" | "accent") and NO neutral one, so
 * the calmest mode (read-only) is drawn with `icon-weak` instead — the closest
 * thing to "no color" the palette offers. */
interface ModeIcon {
  name: IconName;
  tone?: Tone;
  color?: Color;
}

/** Per-mode capsule icon/tone + the row explanation (the TUI mirrors these
 * in MODE_DESCRIPTIONS; the window half stays self-contained, like the
 * settings mirror). The row `detail` carries the explanation — always
 * visible, no hover needed.
 *
 * The colors read as a permission heat scale, coolest to hottest:
 * read-only grey → auto accent → all-edits success → full-access danger. */
const MODE_META: Record<SessionMode, { label: string; icon: ModeIcon; detail: string }> = {
  "read-only": {
    label: "Только чтение",
    icon: { name: "eye", color: "icon-weak" },
    detail: "запись закрыта — правки отклоняются",
  },
  auto: {
    label: "Авто",
    icon: { name: "circle-check", tone: "accent" },
    detail: "ревьюер 0.6B решает каждый запрос",
  },
  "all-edits": {
    label: "Все правки",
    icon: { name: "edit", tone: "success" },
    detail: "правки разрешены везде; остальное решает ревьюер",
  },
  "full-access": {
    label: "Полный доступ",
    icon: { name: "globe", tone: "danger" },
    detail: "гейт выключен — всё проходит без ревьюера",
  },
};

/** The four modes in menu order (detection only produces the first two). */
const MODE_ORDER: SessionMode[] = ["read-only", "auto", "all-edits", "full-access"];

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Layout = ctx.GetService("Layout");
  const Toast = ctx.GetService("Toast");
  const Composer = ctx.GetService("Composer");

  // --- settings state (server bridge) --------------------------------------
  const settingsChanged = ctx.CreateSignal();
  type SettingsState =
    | { tag: "loading" }
    | { tag: "offline"; error: string }
    | { tag: "ready"; settings: AutoModeSettings };
  let settingsState: SettingsState = { tag: "loading" };
  let settingsAttempt = 0;

  /**
   * The workspace directory the last pill render reported (show() props),
   * used as the RPC's location scope (ServerRequestOptions.directory, since
   * 1.15). The server rpc route resolves the plugin instance PER LOCATION;
   * the SDK client always sends it, and without it the route answered
   * 200-but-unreadable — the "HTTP 200" offline bug. The settings pane
   * shares the session window, so the pill's render feeds this.
   */
  let lastKnownDirectory: string | undefined;
  function rpcScope(): { directory: string } | undefined {
    return lastKnownDirectory ? { directory: lastKnownDirectory } : undefined;
  }

  // One editor per text/number field (host-owned; the n-th editor a setup
  // creates is the same field after a hot reload). Filled from the loaded
  // settings by syncEditors; submits read the editors, not the event text.
  const ed = {
    providerID: ctx.CreateEditor(),
    modelID: ctx.CreateEditor(),
    variant: ctx.CreateEditor(),
    reviewTimeoutMs: ctx.CreateEditor(),
    maxReviewAttempts: ctx.CreateEditor(),
    retryDelayMs: ctx.CreateEditor(),
    contextTimeoutMs: ctx.CreateEditor(),
    maxConsecutiveDenials: ctx.CreateEditor(),
    maxTotalDenials: ctx.CreateEditor(),
    engineBinaryDir: ctx.CreateEditor(),
    engineModelsDir: ctx.CreateEditor(),
    hfRepo: ctx.CreateEditor(),
    hfFile: ctx.CreateEditor(),
    localPath: ctx.CreateEditor(),
    enginePort: ctx.CreateEditor(),
    engineContextSize: ctx.CreateEditor(),
  };

  function syncEditors(s: AutoModeSettings): void {
    ed.providerID.SetText(s.model?.providerID ?? "");
    ed.modelID.SetText(s.model?.id ?? "");
    ed.variant.SetText(s.variant ?? "");
    ed.reviewTimeoutMs.SetText(String(s.reviewTimeoutMs));
    ed.maxReviewAttempts.SetText(String(s.maxReviewAttempts));
    ed.retryDelayMs.SetText(String(s.retryDelayMs));
    ed.contextTimeoutMs.SetText(String(s.contextTimeoutMs));
    ed.maxConsecutiveDenials.SetText(String(s.maxConsecutiveDenials));
    ed.maxTotalDenials.SetText(String(s.maxTotalDenials));
    ed.engineBinaryDir.SetText(s.engineBinaryDir);
    ed.engineModelsDir.SetText(s.engineModelsDir);
    ed.hfRepo.SetText(s.engineModel.kind === "hf" ? s.engineModel.repo : "");
    ed.hfFile.SetText(s.engineModel.kind === "hf" ? s.engineModel.file : "");
    ed.localPath.SetText(s.engineModel.kind === "path" ? s.engineModel.path : "");
    ed.enginePort.SetText(String(s.enginePort));
    ed.engineContextSize.SetText(String(s.engineContextSize));
  }

  /**
   * Load the settings through the RPC bridge. The old code gated on
   * Server.IsLive() and gave up on the first failure — a window whose Server
   * service had not connected yet (or one failed RPC) stayed "offline"
   * forever. Now every attempt goes to the RPC regardless of IsLive(), with
   * a short backoff, and the final offline state carries the last error so
   * the page explains itself. Server.Connected still re-fetches when the
   * connection comes up.
   */
  function fetchSettings(): void {
    const attempt = ++settingsAttempt;
    settingsState = { tag: "loading" };
    settingsChanged.Fire();
    task.spawn(async () => {
      let lastError = "no answer from the server";
      for (let i = 0; i < 6; i++) {
        if (settingsAttempt !== attempt) return; // a newer load won
        try {
          const res = await Server.RpcAsync("opencode-auto-mode", "getSettings", {}, rpcScope());
          if (settingsAttempt !== attempt) return;
          const payload = res.json as
            | { settings?: AutoModeSettings; result?: { settings?: AutoModeSettings }; output?: { settings?: AutoModeSettings } }
            | undefined;
          const settings = payload?.settings ?? payload?.result?.settings ?? payload?.output?.settings;
          if (res.ok && settings) {
            settingsState = { tag: "ready", settings };
            syncEditors(settings);
            settingsChanged.Fire();
            return;
          }
          lastError = res.error
            ?? `HTTP ${res.status}${res.text ? `: ${res.text.slice(0, 140)}` : " (empty body)"}`;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }
        await task.wait(i === 0 ? 0.5 : 1.5 * i); // back off: 0.5s, 1.5s, 3s, 4.5s, 6s
      }
      if (settingsAttempt !== attempt) return;
      settingsState = { tag: "offline", error: lastError };
      settingsChanged.Fire();
    });
  }

  /**
   * Merge a patch into the cached settings (optimistically — the page flips
   * instantly), persist through the RPC, and toast. The server writes the
   * settings file; its own behavior still changes on the next restart, which
   * is exactly what the toast says.
   */
  function save(patch: Partial<AutoModeSettings>): void {
    if (settingsState.tag !== "ready") return;
    const next: AutoModeSettings = { ...settingsState.settings, ...patch };
    settingsState = { tag: "ready", settings: next };
    settingsChanged.Fire();
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync("opencode-auto-mode", "saveSettings", { settings: next });
        if (res.ok) {
          Toast.Success("Авто-режим", "Сохранено — применится после перезапуска");
        } else {
          Toast.Error("Авто-режим", `Не удалось сохранить: ${res.error ?? "запрос не удался"}`);
          fetchSettings(); // resync: the optimistic value never landed
        }
      } catch (err) {
        Toast.Error("Авто-режим", `Не удалось сохранить: ${err instanceof Error ? err.message : String(err)}`);
        fetchSettings();
      }
    });
  }

  // --- session mode state (composer pill bridge) ---------------------------
  const modesChanged = ctx.CreateSignal();
  const modeCache = new Map<string, SessionMode>();
  const modeInFlight = new Set<string>();
  /** Bumped on every set/fetch start: an in-flight fetch whose token went
   * stale was overtaken by a newer toggle and must not clobber it. */
  const modeTokens = new Map<string, number>();
  const modeFetchedAt = new Map<string, number>();
  /** Per-session chain of in-flight setSessionMode RPCs (PR #10 residual):
   * rapid clicks land at the server IN ORDER, so the server's last arrival
   * equals the last click and the cache cannot diverge from it. The token
   * guard in setMode still owns the response handling. */
  const modeSets = new Map<string, Promise<void>>();

  function fetchMode(sessionId: string, force = false): void {
    if (modeInFlight.has(sessionId)) return;
    const fetchedAt = modeFetchedAt.get(sessionId);
    if (!force && modeCache.has(sessionId) && fetchedAt !== undefined && Date.now() - fetchedAt < MODE_REFRESH_MS) {
      return;
    }
    modeInFlight.add(sessionId);
    const token = (modeTokens.get(sessionId) ?? 0) + 1;
    modeTokens.set(sessionId, token);
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync("opencode-auto-mode", "getSessionMode", { sessionId }, rpcScope());
        modeFetchedAt.set(sessionId, Date.now());
        if ((modeTokens.get(sessionId) ?? 0) !== token) return; // a newer toggle won
        if (!res.ok) return;
        const payload = res.json as { mode?: SessionMode; result?: { mode?: SessionMode } } | undefined;
        const raw = payload?.mode ?? payload?.result?.mode;
        const mode: SessionMode = (["auto", "read-only", "all-edits", "full-access"] as string[]).includes(raw ?? "")
          ? (raw as SessionMode)
          : "auto";
        if (modeCache.get(sessionId) !== mode) {
          modeCache.set(sessionId, mode);
          modesChanged.Fire();
        }
      } finally {
        modeInFlight.delete(sessionId);
      }
    });
  }

  /** Resync after a failed set: clear fetchMode's throttle + in-flight guards
   * first — a stale in-flight fetch would otherwise early-return and swallow
   * the resync (its own result is token-guarded either way). */
  function resyncMode(sessionId: string): void {
    modeInFlight.delete(sessionId);
    modeFetchedAt.delete(sessionId);
    fetchMode(sessionId, true);
  }

  /** The momentary toggle: flip the cache + signal first (instant capsule),
   * then land the override on the server — SERIALIZED per session (each set
   * waits for the previous one, so rapid clicks land at the server in order
   * and the server's last arrival equals the last click). The set-response
   * is TOKEN-GUARDED: a newer click moved on, and its own response resyncs
   * if it fails. */
  function setMode(sessionId: string, mode: SessionMode): void {
    const token = (modeTokens.get(sessionId) ?? 0) + 1;
    modeTokens.set(sessionId, token);
    modeCache.set(sessionId, mode);
    modeFetchedAt.set(sessionId, Date.now());
    modesChanged.Fire();
    // Swallow a stored rejection: if a previous run's own catch threw (a host
    // Toast/resync failure), a rejected promise here would make every later
    // .then() skip its callback and kill the chain for this session for good.
    const prev = (modeSets.get(sessionId) ?? Promise.resolve()).catch(() => {});
    const run: Promise<void> = prev.then(async () => {
      try {
        const res = await Server.RpcAsync("opencode-auto-mode", "setSessionMode", { sessionId, mode }, rpcScope());
        if ((modeTokens.get(sessionId) ?? 0) !== token) return; // a newer click won
        if (!res.ok) {
          Toast.Error("Авто-режим", `Не удалось сменить режим: ${res.error ?? "запрос не удался"}`);
          resyncMode(sessionId);
        }
      } catch (err) {
        if ((modeTokens.get(sessionId) ?? 0) !== token) return;
        Toast.Error("Авто-режим", `Не удалось сменить режим: ${err instanceof Error ? err.message : String(err)}`);
        resyncMode(sessionId);
      }
    });
    modeSets.set(sessionId, run);
    task.spawn(async () => {
      await run;
    });
  }

  // Detection-driven changes (the user declares "read only" in a message)
  // happen server-side; refetch when a prompt is submitted. Composer.Submitted
  // is a 1.22 member — guarded so the contract-1.15 claim degrades gracefully
  // on older hosts (the pill still refreshes on show + its own toggles).
  const composerSubmitted = (Composer as {
    Submitted?: { Connect(cb: (ev: { sessionId?: string }) => void): unknown };
  }).Submitted;
  composerSubmitted?.Connect((ev) => {
    if (ev?.sessionId) fetchMode(ev.sessionId, true);
  });

  // When the server connection comes back up, reload the settings file.
  Server.Connected.Connect((live: boolean) => {
    if (live) fetchSettings();
  });

  // --- contributions --------------------------------------------------------
  ctx.AddCommand({
    id: "settings",
    title: "Настройки авто-режима",
    description: "Модель ревьюера, уровень безопасности, движок, защитные слои",
    keywords: "reviewer engine safety settings auto-mode",
    group: "Авто-режим",
    slash: { name: "auto-mode-settings" },
    run: () => Layout.OpenSettings("auto-mode"),
  });

  ctx.AddComposerPill({
    id: "mode",
    order: 0,
    show: (props: { sessionId: string; directory: string }) => {
      // show must be synchronous: render the cached mode ("auto" until the
      // first fetch lands) and kick the fetch from here. The throttled refetch
      // also picks up mode flips made in the TUI within MODE_REFRESH_MS.
      // The session's directory doubles as the RPC location scope below.
      lastKnownDirectory = props.directory;
      fetchMode(props.sessionId);
      const mode = modeCache.get(props.sessionId) ?? "auto";
      const meta = MODE_META[mode];
      return {
        label: modeLabel(mode),
        icon: meta.icon.name,
        tone: meta.icon.tone,
        title: `Авто-режим: ${modeLabel(mode)}`,
      };
    },
    // The popover is ours (the host owns the capsule and the frame): option
    // rows with onPress, a `selected` mark on the current mode, and the FULL
    // explanation as a hover tooltip (`help`) — the host-rendered `rows`
    // truncated it to an ellipsis, which read as "hints are invisible".
    //
    // Each row is a padded, rounded, hoverable tile: owner's complaint was a
    // flat sheet of same-size same-color lines. Colour comes from the mode's
    // icon (a permission heat scale, see MODE_META), size and weight from the
    // label, and the explanation from `text-weak` at a smaller size —
    // hierarchy instead of one uniform block.
    //
    // EVERY label shares one typography (14 / medium / text-base). The
    // selection is not a wording or weight difference — it is the tile fill
    // plus a check mark, so the four items read as four peers and only one of
    // them is marked.
    renderMenu: (view: View, props: { sessionId: string; directory: string }) => {
      const mode = modeCache.get(props.sessionId) ?? "auto";
      return ui.col(
        { gap: 4 },
        MODE_ORDER.map((m) => {
          const meta = MODE_META[m];
          const current = m === mode;
          return ui.option(
            {
              key: m,
              // The current mode says so here too: the row itself dropped the
              // «· текущий» words, the tooltip keeps the fact.
              help: current ? `${meta.detail} · текущий режим` : meta.detail,
              helpSide: "right",
              // Accessibility only. The contract's ui.option `selected` is
              // `aria-selected` and paints NOTHING — unlike a box's `selected`
              // ("draws the surface-selected fill"). Hence the explicit cues.
              selected: current,
              cursor: "pointer",
              // The tile shape: breathing room, rounded corners, a fill under
              // the pointer. The selected tile gets `accent-subtle` — a tint
              // that reads on any surface, where `surface-selected` dissolved
              // into the popover's own raised background.
              pad: 10,
              radius: 8,
              hover: "surface-hover",
              press: "surface-press",
              fill: current ? "accent-subtle" : undefined,
              onPress: view.Handler(() => setMode(props.sessionId, m)),
            },
            [
              // The option's children stack vertically by default — the icon
              // and the text column sit in a row so they stay aligned, and the
              // text column stacks the label over the explanation.
              ui.row({ gap: 10, align: "start" }, [
                ui.icon(meta.icon.name, { size: 18, tone: meta.icon.tone, color: meta.icon.color }),
                ui.col(
                  { gap: 2, grow: 1 },
                  [
                    ui.row({ gap: 6, align: "center", justify: "between" }, [
                      ui.text(meta.label, { size: 14, weight: "medium", color: "text-base" }),
                      // The cue that paints whatever the option-level fill
                      // does in the host: a real node, in the accent, at the
                      // label line's end (the column grows, so it lands on the
                      // tile's right edge).
                      current ? ui.icon("check", { size: 16, tone: "accent" }) : null,
                    ]),
                    ui.text(meta.detail, { size: 12, color: "text-weak" }),
                  ],
                ),
              ]),
            ],
          );
        }),
      );
    },
  });

  ctx.AddSettingsPage({
    id: "auto-mode",
    title: "Авто-режим",
    description: "Настройки ревьюера разрешений для opencode-auto-mode",
    entries: SEARCH_ENTRIES,
    // The contract's ambient View (generated host types): Memo rebuilds the
    // subtree only when the version changes; Handler wraps a callback for an
    // on* property. The desktop host injects these at runtime.
    render: (view: View) =>
      // The memo version carries the settings-signal version + the load state:
      // every transition (load, save, offline) rebuilds the page; untouched
      // frames cost no script call.
      view.Memo("auto-mode-settings", `${settingsChanged.Version()}:${settingsState.tag}`, () => {
        if (settingsState.tag === "loading") {
          return ui.text("Загрузка настроек…", { color: "text-weak" });
        }
        if (settingsState.tag === "offline") {
          return ui.text(
            `Сервер не в сети: ${settingsState.error}. Настройки загрузятся, когда сервер заработает.`,
            { color: "text-weak" },
          );
        }
        const s = settingsState.settings;

        const numberField = (editor: Editor, placeholder: string, apply: (value: number) => void) =>
          ui.field({
            editor,
            placeholder,
            onSubmit: view.Handler((ev) => {
              const value = Number((ev.text ?? "").trim());
              if (!Number.isFinite(value) || value <= 0) {
                Toast.Error("Авто-режим", "Введите положительное число");
                return;
              }
              apply(value);
            }),
          });

        const submitModel = () => {
          const providerID = ed.providerID.Text().trim();
          const id = ed.modelID.Text().trim();
          if (!providerID || !id) {
            Toast.Error("Авто-режим", "Нужно указать и Provider ID, и Model ID");
            return;
          }
          save({ modelMode: "explicit", model: { providerID, id } });
        };

        const submitHf = () => {
          const repo = ed.hfRepo.Text().trim();
          const file = ed.hfFile.Text().trim();
          if (!repo || !file) {
            Toast.Error("Авто-режим", "Нужно указать и HF-репозиторий, и GGUF-файл");
            return;
          }
          save({ engineModel: { kind: "hf", repo, file } });
        };

        return ui.col({ gap: 12 }, [
          ui.text("Изменения применятся после перезапуска OpenCode.", { size: 12, color: "text-weak" }),

          ui.settingsList({ title: "Ревьюер" }, [
            ui.settingsRow(
              { id: "model", title: "Модель", description: "наследовать модель сессии или задать явную" },
              // settingsRow takes ONE control: multi-control rows stack a col.
              ui.col({ gap: 8 }, [
                ui.segmented({
                  items: SEG_MODEL_MODE,
                  value: s.modelMode,
                  onChange: view.Handler((ev) => save({ modelMode: (ev.value ?? s.modelMode) as ModelMode })),
                }),
                ...(s.modelMode === "explicit"
                  ? [
                      ui.field({ editor: ed.providerID, placeholder: "strata", onSubmit: view.Handler(submitModel) }),
                      ui.field({ editor: ed.modelID, placeholder: "glimmer-gsq-rco-iq3_xxs", onSubmit: view.Handler(submitModel) }),
                    ]
                  : []),
              ]),
            ),
            ui.settingsRow(
              { id: "variant", title: "Вариант рассуждения", description: "inherit, low, off (none) или свой id" },
              ui.col({ gap: 8 }, [
                ui.segmented({
                  items: SEG_VARIANT_MODE,
                  value: s.variantMode,
                  onChange: view.Handler((ev) => save({ variantMode: (ev.value ?? s.variantMode) as VariantMode })),
                }),
                ...(s.variantMode === "custom"
                  ? [
                      ui.field({
                        editor: ed.variant,
                        placeholder: "low",
                        onSubmit: view.Handler(() => {
                          const variant = ed.variant.Text().trim();
                          if (!variant) {
                            Toast.Error("Авто-режим", "Нужно указать Variant ID");
                            return;
                          }
                          save({ variant });
                        }),
                      }),
                    ]
                  : []),
              ]),
            ),
            ui.settingsRow(
              { id: "reviewTimeoutMs", title: "Таймаут ревью", description: "сколько ждёт одна попытка ревью (ms)" },
              numberField(ed.reviewTimeoutMs, "90000", (value) => save({ reviewTimeoutMs: value })),
            ),
            ui.settingsRow(
              { id: "maxReviewAttempts", title: "Максимум попыток ревью", description: "попыток на стадию ревью перед эскалацией" },
              numberField(ed.maxReviewAttempts, "3", (value) => save({ maxReviewAttempts: value })),
            ),
            ui.settingsRow(
              { id: "retryDelayMs", title: "Задержка повтора", description: "пауза между попытками ревью (ms)" },
              numberField(ed.retryDelayMs, "1000", (value) => save({ retryDelayMs: value })),
            ),
            ui.settingsRow(
              { id: "contextTimeoutMs", title: "Таймаут контекста", description: "ожидание поиска сессии / транскрипта (ms)" },
              numberField(ed.contextTimeoutMs, "3000", (value) => save({ contextTimeoutMs: value })),
            ),
            ui.settingsRow(
              { id: "maxConsecutiveDenials", title: "Максимум отказов подряд", description: "подстраховка перед вопросом к пользователю" },
              numberField(ed.maxConsecutiveDenials, "3", (value) => save({ maxConsecutiveDenials: value })),
            ),
            ui.settingsRow(
              { id: "maxTotalDenials", title: "Максимум отказов всего", description: "подстраховка перед вопросом к пользователю" },
              numberField(ed.maxTotalDenials, "20", (value) => save({ maxTotalDenials: value })),
            ),
            ui.settingsRow(
              { id: "reviewScope", title: "Область ревью", description: "ревьюить каждое разрешение или только 'ask'" },
              ui.segmented({
                items: SEG_REVIEW_SCOPE,
                value: s.reviewScope,
                onChange: view.Handler((ev) => save({ reviewScope: (ev.value ?? s.reviewScope) as ReviewScope })),
              }),
            ),
            ui.settingsRow(
              { id: "allowInProjectEdits", title: "Разрешить правки внутри проекта", description: "авто-разрешение edit/write внутри проекта" },
              ui.switch({ checked: s.allowInProjectEdits, onChange: view.Handler((ev) => save({ allowInProjectEdits: ev.checked ?? s.allowInProjectEdits })) }),
            ),
            ui.settingsRow(
              { id: "secretProtection", title: "Защита секретов", description: "жёсткий блок на чтение/запись .env, ключей, credentials" },
              ui.switch({ checked: s.secretProtection, onChange: view.Handler((ev) => save({ secretProtection: ev.checked ?? s.secretProtection })) }),
            ),
            ui.settingsRow(
              { id: "safetyLevel", title: "Уровень безопасности", description: "standard (ASK разрешён), strict (fail-closed), paranoid (максимальный консервативизм)" },
              ui.segmented({
                items: SEG_SAFETY_LEVEL,
                value: s.safetyLevel,
                onChange: view.Handler((ev) => save({ safetyLevel: (ev.value ?? s.safetyLevel) as SafetyLevel })),
              }),
            ),
            ui.settingsRow(
              { id: "useSecondSlotForReviewer", title: "Второй слот для ревьюера", description: "Strata parallel=2 держит кэш чата в слоте 0" },
              ui.switch({
                checked: s.useSecondSlotForReviewer,
                onChange: view.Handler((ev) => save({ useSecondSlotForReviewer: ev.checked ?? s.useSecondSlotForReviewer })),
              }),
            ),
          ]),

          ui.settingsList({ title: "Движок" }, [
            ui.settingsRow(
              { id: "engineEnabled", title: "Движок включён", description: "ревью на собственном llama-server плагина" },
              ui.switch({ checked: s.engineEnabled, onChange: view.Handler((ev) => save({ engineEnabled: ev.checked ?? s.engineEnabled })) }),
            ),
            ui.settingsRow(
              { id: "engineThinking", title: "Размышления движка", description: "выводить рассуждение через chat_template_kwargs.enable_thinking" },
              ui.switch({ checked: s.engineThinking, onChange: view.Handler((ev) => save({ engineThinking: ev.checked ?? s.engineThinking })) }),
            ),
            ui.settingsRow(
              { id: "engineBackend", title: "Бэкенд движка", description: "cpu (по умолчанию), cuda, vulkan" },
              ui.segmented({
                items: SEG_ENGINE_BACKEND,
                value: s.engineBackend,
                onChange: view.Handler((ev) => save({ engineBackend: (ev.value ?? s.engineBackend) as EngineBackend })),
              }),
            ),
            ui.settingsRow(
              { id: "engineBinaryDir", title: "Каталог бинарников движка", description: "куда скачивается llama-server (пусто = по умолчанию)" },
              ui.field({
                editor: ed.engineBinaryDir,
                placeholder: "<plugin>/engine/bin",
                onSubmit: view.Handler(() => save({ engineBinaryDir: ed.engineBinaryDir.Text().trim() })),
              }),
            ),
            ui.settingsRow(
              { id: "engineModelsDir", title: "Каталог моделей движка", description: "куда скачиваются GGUF-модели (пусто = по умолчанию)" },
              ui.field({
                editor: ed.engineModelsDir,
                placeholder: "<plugin>/engine/models",
                onSubmit: view.Handler(() => save({ engineModelsDir: ed.engineModelsDir.Text().trim() })),
              }),
            ),
            ui.settingsRow(
              { id: "engineModel", title: "Модель движка", description: engineModelDescription(s) },
              ui.col({ gap: 8 }, [
                // A dropdown, not a segment bar: the row carried SEVEN presets
                // whose short names (0.6B, Fable 9B, 4B…) squeezed the title
                // column, and the owner asked for «выпадающее меню с полными
                // названиями моделей». `ui.select` is the contract's dropdown
                // (Desktop's Select, select-v2): the host draws the closed
                // control, the option list and the selected mark, so the
                // mode-list fill/typography cues have nothing to attach to
                // here — the menu's own selection state carries it. Only the
                // fine-tuned presets are offered; the custom kinds stay, as
                // today, and open their inputs below.
                ui.select({
                  options: ENGINE_MODEL_OPTIONS,
                  value: engineModelValue(s),
                  placeholder: engineModelPlaceholder(s),
                  onChange: view.Handler((ev) => {
                    const v = ev.value;
                    if (!v) return;
                    const cur = s.engineModel;
                    if (v === "custom-hf") {
                      save({ engineModel: { kind: "hf", repo: cur.kind === "hf" ? cur.repo : "", file: cur.kind === "hf" ? cur.file : "" } });
                    } else if (v === "local-path") {
                      save({ engineModel: { kind: "path", path: cur.kind === "path" ? cur.path : "" } });
                    } else {
                      save({ engineModel: { kind: "preset", presetId: v } });
                    }
                  }),
                }),
                ...(s.engineModel.kind === "hf"
                  ? [
                      ui.field({ editor: ed.hfRepo, placeholder: "owner/model", onSubmit: view.Handler(submitHf) }),
                      ui.field({ editor: ed.hfFile, placeholder: "model.gguf", onSubmit: view.Handler(submitHf) }),
                    ]
                  : []),
                ...(s.engineModel.kind === "path"
                  ? [
                      ui.field({
                        editor: ed.localPath,
                        placeholder: "reviewer.gguf",
                        onSubmit: view.Handler(() => {
                          const pathValue = ed.localPath.Text().trim();
                          if (!pathValue) {
                            Toast.Error("Авто-режим", "Нужно указать путь к локальному GGUF");
                            return;
                          }
                          save({ engineModel: { kind: "path", path: pathValue } });
                        }),
                      }),
                    ]
                  : []),
              ]),
            ),
            ui.settingsRow(
              { id: "enginePort", title: "Порт движка", description: "локальный порт llama-server" },
              numberField(ed.enginePort, "8123", (value) => save({ enginePort: value })),
            ),
            ui.settingsRow(
              { id: "engineContextSize", title: "Размер контекста движка", description: "окно контекста ревьюера" },
              numberField(ed.engineContextSize, "8192", (value) => save({ engineContextSize: value })),
            ),
          ]),
        ]);
      }),
  });

  fetchSettings();
});