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
type SessionMode = "auto" | "read-only";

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

/** Mirror of ENGINE_PRESETS in src/settings.ts — id/label/blurb only. */
const ENGINE_PRESETS = [
  {
    id: "auto-mode-reviewer-0.6b",
    label: "auto-mode reviewer 0.6B (fine-tuned)",
    blurb: "Fine-tuned for strict permission review; passes the 6/6+2/2 gate; ~36x faster than 4B.",
  },
  {
    id: "defiant-fable-q4-km-mtp",
    label: "Defiant Fable 9B Q4_K_M MTP (strongest general-purpose)",
    blurb: "640 ARC-C — beats Qwen3.5-27B; MTP + NEO imatrix; heretic (6/100 refusals).",
  },
  {
    id: "defiant-fable-4b-q4-km",
    label: "Qwen3.5-4B Claude-OS Heretic Q4_K_M (fast)",
    blurb: "DavidAU Claude-4.6-OS heretic thinking at 4B; the speed/quality middle ground on CPU.",
  },
  {
    id: "defiant-fable-2b-q4-km",
    label: "Qwen3.5-2B Claude-OS Heretic Q4_K_M (fastest)",
    blurb: "Same Claude-OS heretic family at 2B; lightest full-strength option for slow CPUs.",
  },
  {
    id: "zero-coder-0-8b-q4-km",
    label: "Qwen3-Zero-Coder-Reasoning 0.8B Q4_K_M imat (tiny)",
    blurb: "DavidAU Qwen3-Zero-Coder reasoning 0.8B, NEO imatrix Q4_K_M; 528 MB, fastest of all.",
  },
] as const;

const SEG_MODEL_MODE = [
  { id: "inherit", label: "Inherit" },
  { id: "explicit", label: "Explicit" },
  { id: "builtin", label: "Built-in" },
];
const SEG_VARIANT_MODE = [
  { id: "inherit", label: "Inherit" },
  { id: "low", label: "Low" },
  { id: "off", label: "Off" },
  { id: "custom", label: "Custom" },
];
const SEG_REVIEW_SCOPE = [
  { id: "all", label: "All permissions" },
  { id: "prompts", label: "Only 'ask'" },
];
const SEG_SAFETY_LEVEL = [
  { id: "standard", label: "Standard" },
  { id: "strict", label: "Strict" },
  { id: "paranoid", label: "Paranoid" },
];
const SEG_ENGINE_BACKEND = [
  { id: "cpu", label: "cpu" },
  { id: "cuda", label: "cuda" },
  { id: "vulkan", label: "vulkan" },
];
const SEG_ENGINE_MODEL = [
  ...ENGINE_PRESETS.map((p) => ({ id: p.id as string, label: p.label })),
  { id: "custom-hf", label: "Custom HF" },
  { id: "local-path", label: "Local path" },
];

/** Settings search entries — one per settingsRow id, mirroring the TUI menu. */
const SEARCH_ENTRIES = [
  { id: "model", title: "Model", description: "inherit the session model, or set an explicit one", keywords: "reviewer providerID" },
  { id: "variant", title: "Reasoning variant", description: "inherit, low, off (none), or a custom id", keywords: "reasoning effort" },
  { id: "reviewTimeoutMs", title: "Review timeout", description: "how long one review attempt waits (ms)" },
  { id: "maxReviewAttempts", title: "Max review attempts", description: "attempts per review stage before escalating" },
  { id: "retryDelayMs", title: "Retry delay", description: "pause between review attempts (ms)" },
  { id: "contextTimeoutMs", title: "Context timeout", description: "session / transcript lookup wait (ms)" },
  { id: "maxConsecutiveDenials", title: "Max consecutive denials", description: "backstop before asking the user" },
  { id: "maxTotalDenials", title: "Max total denials", description: "backstop before asking the user" },
  { id: "reviewScope", title: "Review scope", description: "review every permission, or only 'ask' ones" },
  { id: "allowInProjectEdits", title: "Allow in-project edits", description: "auto-allow edit/write inside the project" },
  { id: "secretProtection", title: "Secret protection", description: "hard block on reading/writing .env, keys, credentials" },
  { id: "safetyLevel", title: "Safety level", description: "standard (ASK allowed), strict (fail-closed), paranoid (maximal conservatism)" },
  { id: "useSecondSlotForReviewer", title: "Use second slot for reviewer", description: "Strata parallel=2 keeps chat cache in slot 0" },
  { id: "engineEnabled", title: "Engine enabled", description: "run reviews on the plugin's own llama-server", keywords: "llama" },
  { id: "engineThinking", title: "Engine thinking", description: "emit reasoning via chat_template_kwargs.enable_thinking", keywords: "llama" },
  { id: "engineBackend", title: "Engine backend", description: "cpu (default), cuda, vulkan", keywords: "llama gpu" },
  { id: "engineBinaryDir", title: "Engine binary dir", description: "where llama-server is downloaded", keywords: "llama" },
  { id: "engineModelsDir", title: "Engine models dir", description: "where GGUF models are downloaded", keywords: "llama gguf" },
  { id: "engineModel", title: "Engine model", description: "preset, HF repo+file, or local path", keywords: "llama gguf hf" },
  { id: "enginePort", title: "Engine port", description: "local port for llama-server", keywords: "llama" },
  { id: "engineContextSize", title: "Engine context size", description: "reviewer context window", keywords: "llama" },
];

/** Refetch a session's mode at most this often from the pill's show(). */
const MODE_REFRESH_MS = 15_000;

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Layout = ctx.GetService("Layout");
  const Toast = ctx.GetService("Toast");
  const Composer = ctx.GetService("Composer");

  // --- settings state (server bridge) --------------------------------------
  const settingsChanged = ctx.CreateSignal();
  type SettingsState =
    | { tag: "loading" }
    | { tag: "offline" }
    | { tag: "ready"; settings: AutoModeSettings };
  let settingsState: SettingsState = { tag: "loading" };
  let settingsAttempt = 0;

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

  function fetchSettings(): void {
    const attempt = ++settingsAttempt;
    if (!Server.IsLive()) {
      settingsState = { tag: "offline" };
      settingsChanged.Fire();
      return;
    }
    settingsState = { tag: "loading" };
    settingsChanged.Fire();
    task.spawn(async () => {
      const res = await Server.RpcAsync("opencode-auto-mode", "getSettings", {});
      if (settingsAttempt !== attempt) return; // a newer load won
      if (res.ok && res.json?.settings) {
        const settings = res.json.settings as AutoModeSettings;
        settingsState = { tag: "ready", settings };
        syncEditors(settings);
        settingsChanged.Fire();
      } else {
        settingsState = { tag: "offline" };
        settingsChanged.Fire();
      }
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
          Toast.Success("Auto-mode", "Saved — applies on restart");
        } else {
          Toast.Error("Auto-mode", `Save failed: ${res.error ?? "request failed"}`);
          fetchSettings(); // resync: the optimistic value never landed
        }
      } catch (err) {
        Toast.Error("Auto-mode", `Save failed: ${err instanceof Error ? err.message : String(err)}`);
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
        const res = await Server.RpcAsync("opencode-auto-mode", "getSessionMode", { sessionId });
        modeFetchedAt.set(sessionId, Date.now());
        if ((modeTokens.get(sessionId) ?? 0) !== token) return; // a newer toggle won
        if (!res.ok) return;
        const mode: SessionMode = res.json?.mode === "read-only" ? "read-only" : "auto";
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
        const res = await Server.RpcAsync("opencode-auto-mode", "setSessionMode", { sessionId, mode });
        if ((modeTokens.get(sessionId) ?? 0) !== token) return; // a newer click won
        if (!res.ok) {
          Toast.Error("Auto-mode", `Mode change failed: ${res.error ?? "request failed"}`);
          resyncMode(sessionId);
        }
      } catch (err) {
        if ((modeTokens.get(sessionId) ?? 0) !== token) return;
        Toast.Error("Auto-mode", `Mode change failed: ${err instanceof Error ? err.message : String(err)}`);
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
    title: "Auto-mode settings",
    description: "Reviewer model, safety level, engine, guards",
    keywords: "reviewer engine safety settings auto-mode",
    group: "Auto-mode",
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
      fetchMode(props.sessionId);
      const mode = modeCache.get(props.sessionId) ?? "auto";
      const readOnly = mode === "read-only";
      return {
        label: mode,
        icon: readOnly ? "eye-off" : "circle-check",
        tone: readOnly ? "warning" : "success",
        title: `Auto-mode: ${mode}`,
        rows: [
          {
            id: "read-only",
            label: "Read-only",
            icon: "eye-off",
            tone: "warning",
            detail: readOnly ? "current" : undefined,
            run: () => setMode(props.sessionId, "read-only"),
          },
          {
            id: "auto",
            label: "Auto",
            icon: "circle-check",
            tone: "success",
            detail: readOnly ? undefined : "current",
            run: () => setMode(props.sessionId, "auto"),
          },
        ],
      };
    },
  });

  ctx.AddSettingsPage({
    id: "auto-mode",
    title: "Auto-mode",
    description: "Permission reviewer settings for opencode-auto-mode",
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
          return ui.text("Loading settings…", { color: "text-weak" });
        }
        if (settingsState.tag === "offline") {
          return ui.text("Server offline — the settings load when the server is live.", { color: "text-weak" });
        }
        const s = settingsState.settings;

        const numberField = (editor: Editor, placeholder: string, apply: (value: number) => void) =>
          ui.field({
            editor,
            placeholder,
            onSubmit: view.Handler((ev) => {
              const value = Number((ev.text ?? "").trim());
              if (!Number.isFinite(value) || value <= 0) {
                Toast.Error("Auto-mode", "Enter a positive number");
                return;
              }
              apply(value);
            }),
          });

        const submitModel = () => {
          const providerID = ed.providerID.Text().trim();
          const id = ed.modelID.Text().trim();
          if (!providerID || !id) {
            Toast.Error("Auto-mode", "Provider ID and Model ID are both required");
            return;
          }
          save({ modelMode: "explicit", model: { providerID, id } });
        };

        const submitHf = () => {
          const repo = ed.hfRepo.Text().trim();
          const file = ed.hfFile.Text().trim();
          if (!repo || !file) {
            Toast.Error("Auto-mode", "HF repo and GGUF file are both required");
            return;
          }
          save({ engineModel: { kind: "hf", repo, file } });
        };

        return ui.col({ gap: 12 }, [
          ui.text("Changes apply after restarting OpenCode.", { size: 12, color: "text-weak" }),

          ui.settingsList({ title: "Reviewer" }, [
            ui.settingsRow(
              { id: "model", title: "Model", description: "inherit the session model, or set an explicit one" },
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
              { id: "variant", title: "Reasoning variant", description: "inherit, low, off (none), or a custom id" },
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
                            Toast.Error("Auto-mode", "Variant ID is required");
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
              { id: "reviewTimeoutMs", title: "Review timeout", description: "how long one review attempt waits (ms)" },
              numberField(ed.reviewTimeoutMs, "90000", (value) => save({ reviewTimeoutMs: value })),
            ),
            ui.settingsRow(
              { id: "maxReviewAttempts", title: "Max review attempts", description: "attempts per review stage before escalating" },
              numberField(ed.maxReviewAttempts, "3", (value) => save({ maxReviewAttempts: value })),
            ),
            ui.settingsRow(
              { id: "retryDelayMs", title: "Retry delay", description: "pause between review attempts (ms)" },
              numberField(ed.retryDelayMs, "1000", (value) => save({ retryDelayMs: value })),
            ),
            ui.settingsRow(
              { id: "contextTimeoutMs", title: "Context timeout", description: "session / transcript lookup wait (ms)" },
              numberField(ed.contextTimeoutMs, "3000", (value) => save({ contextTimeoutMs: value })),
            ),
            ui.settingsRow(
              { id: "maxConsecutiveDenials", title: "Max consecutive denials", description: "backstop before asking the user" },
              numberField(ed.maxConsecutiveDenials, "3", (value) => save({ maxConsecutiveDenials: value })),
            ),
            ui.settingsRow(
              { id: "maxTotalDenials", title: "Max total denials", description: "backstop before asking the user" },
              numberField(ed.maxTotalDenials, "20", (value) => save({ maxTotalDenials: value })),
            ),
            ui.settingsRow(
              { id: "reviewScope", title: "Review scope", description: "review every permission, or only 'ask' ones" },
              ui.segmented({
                items: SEG_REVIEW_SCOPE,
                value: s.reviewScope,
                onChange: view.Handler((ev) => save({ reviewScope: (ev.value ?? s.reviewScope) as ReviewScope })),
              }),
            ),
            ui.settingsRow(
              { id: "allowInProjectEdits", title: "Allow in-project edits", description: "auto-allow edit/write inside the project" },
              ui.switch({ checked: s.allowInProjectEdits, onChange: view.Handler((ev) => save({ allowInProjectEdits: ev.checked ?? s.allowInProjectEdits })) }),
            ),
            ui.settingsRow(
              { id: "secretProtection", title: "Secret protection", description: "hard block on reading/writing .env, keys, credentials" },
              ui.switch({ checked: s.secretProtection, onChange: view.Handler((ev) => save({ secretProtection: ev.checked ?? s.secretProtection })) }),
            ),
            ui.settingsRow(
              { id: "safetyLevel", title: "Safety level", description: "standard (ASK allowed), strict (fail-closed), paranoid (maximal conservatism)" },
              ui.segmented({
                items: SEG_SAFETY_LEVEL,
                value: s.safetyLevel,
                onChange: view.Handler((ev) => save({ safetyLevel: (ev.value ?? s.safetyLevel) as SafetyLevel })),
              }),
            ),
            ui.settingsRow(
              { id: "useSecondSlotForReviewer", title: "Use second slot for reviewer", description: "Strata parallel=2 keeps chat cache in slot 0" },
              ui.switch({
                checked: s.useSecondSlotForReviewer,
                onChange: view.Handler((ev) => save({ useSecondSlotForReviewer: ev.checked ?? s.useSecondSlotForReviewer })),
              }),
            ),
          ]),

          ui.settingsList({ title: "Engine" }, [
            ui.settingsRow(
              { id: "engineEnabled", title: "Engine enabled", description: "run reviews on the plugin's own llama-server" },
              ui.switch({ checked: s.engineEnabled, onChange: view.Handler((ev) => save({ engineEnabled: ev.checked ?? s.engineEnabled })) }),
            ),
            ui.settingsRow(
              { id: "engineThinking", title: "Engine thinking", description: "emit reasoning via chat_template_kwargs.enable_thinking" },
              ui.switch({ checked: s.engineThinking, onChange: view.Handler((ev) => save({ engineThinking: ev.checked ?? s.engineThinking })) }),
            ),
            ui.settingsRow(
              { id: "engineBackend", title: "Engine backend", description: "cpu (default), cuda, vulkan" },
              ui.segmented({
                items: SEG_ENGINE_BACKEND,
                value: s.engineBackend,
                onChange: view.Handler((ev) => save({ engineBackend: (ev.value ?? s.engineBackend) as EngineBackend })),
              }),
            ),
            ui.settingsRow(
              { id: "engineBinaryDir", title: "Engine binary dir", description: "where llama-server is downloaded (empty = default)" },
              ui.field({
                editor: ed.engineBinaryDir,
                placeholder: "<plugin>/engine/bin",
                onSubmit: view.Handler(() => save({ engineBinaryDir: ed.engineBinaryDir.Text().trim() })),
              }),
            ),
            ui.settingsRow(
              { id: "engineModelsDir", title: "Engine models dir", description: "where GGUF models are downloaded (empty = default)" },
              ui.field({
                editor: ed.engineModelsDir,
                placeholder: "<plugin>/engine/models",
                onSubmit: view.Handler(() => save({ engineModelsDir: ed.engineModelsDir.Text().trim() })),
              }),
            ),
            ui.settingsRow(
              { id: "engineModel", title: "Engine model", description: "preset, HF repo+file, or local path" },
              ui.col({ gap: 8 }, [
                ui.segmented({
                  items: SEG_ENGINE_MODEL,
                  value: s.engineModel.kind === "preset" ? s.engineModel.presetId : s.engineModel.kind === "hf" ? "custom-hf" : "local-path",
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
                            Toast.Error("Auto-mode", "Local GGUF path is required");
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
              { id: "enginePort", title: "Engine port", description: "local port for llama-server" },
              numberField(ed.enginePort, "8123", (value) => save({ enginePort: value })),
            ),
            ui.settingsRow(
              { id: "engineContextSize", title: "Engine context size", description: "reviewer context window" },
              numberField(ed.engineContextSize, "8192", (value) => save({ engineContextSize: value })),
            ),
          ]),
        ]);
      }),
  });

  fetchSettings();
});