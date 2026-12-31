/** @jsxImportSource @opentui/solid */
import { createMemo, createSignal, Show, type JSX } from "solid-js";
import { Plugin } from "@opencode/plugin/tui";
import type { Context } from "@opencode/plugin/tui/context";
import type { ResolvedTheme } from "@opencode/theme/tui";
import { readDecisions } from "./state.js";
import { AutoMode } from "./rpc.js";
import { loadSettings, saveSettings, ENGINE_PRESETS, type AutoModeSettings, type VariantMode, type ReviewScope, type EngineBackend, type SafetyLevel } from "./settings.js";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const MAX_RESOURCE = 48;
const POLL_MS = 1_000;
const STALE_MS = 90_000;

type Reply = "once" | "reject";

type Pending = {
  requestID: string;
  sessionID: string;
  action: string;
  resource: string;
  at: number;
  escalated: boolean;
};

function str(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max - 1) + "…" : value;
}

// `ctx.data.session.list()` is unreliable across betas: on 0.0.0-beta-17823
// the host's session store memo never invalidates, so iterating sessions to
// find pending permissions sees an empty list forever. Instead the badge is
// fed by permission events plus the server plugin's decision file: tier-3
// reviews run inside the evaluate hook BEFORE a permission request exists,
// so "reviewing" records (synthetic IDs) create spinner entries, and the
// permission.asked event that follows an escalation adopts the matching
// entry so its spinner time carries over.
function Badge(props: {
  pending: () => Pending | undefined;
  answer: (reply: "once" | "reject") => Promise<void>;
  allowKey: string;
  denyKey: string;
  keymap: Pick<Context["keymap"], "layer">;
  theme: () => ResolvedTheme;
}): JSX.Element {
  const theme = props.theme();

  props.keymap.layer(() => ({
    mode: "base",
    commands: [
      {
        id: "auto-mode.allow",
        title: "Allow pending permission",
        group: "Auto-mode",
        palette: true,
        bind: props.allowKey,
        // Only real, escalated requests can be answered — during review no
        // server-side permission request exists yet.
        enabled: () => props.pending()?.escalated === true,
        run: () => {
          void props.answer("once");
        },
      },
      {
        id: "auto-mode.deny",
        title: "Deny pending permission",
        group: "Auto-mode",
        palette: true,
        bind: props.denyKey,
        enabled: () => props.pending()?.escalated === true,
        run: () => {
          void props.answer("reject");
        },
      },
    ],
  }));

  const thinking = createMemo(() => {
    const p = props.pending();
    return p !== undefined && !p.escalated;
  });
  const label = createMemo(() => (thinking() ? "reviewing" : "needs your approval"));

  // The glyph comes from opentui's intrinsic <spinner>, not our own timer:
  // npm installs can split solid-js into two instances (the plugin's exact
  // pin vs @opentui/solid's peer pin), which freezes timer-driven signal
  // renders. The spinner element animates on its own renderable, so the
  // badge works regardless of how dependencies resolve.
  return (
    <box flexDirection="row" gap={1}>
      <spinner frames={SPINNER_FRAMES} interval={120} color={theme.text.feedback.warning.base} />
      <text fg={theme.text.feedback.warning.base}>auto-mode {label()}</text>
    </box>
  );
}

// Settings menu: one dialog per parameter, then a value dialog. The server
// plugin reads auto-mode-settings.json once on load, so changes apply on the
// next restart — the alert says so instead of pretending they are live.
async function openSettingsMenu(ctx: Context): Promise<void> {
  const current = loadSettings();
  const select = <T,>(
    title: string,
    options: { title: string; value: T; description?: string }[],
  ): Promise<T | undefined> => ctx.ui.dialog.select({ title, options });
  const prompt = (title: string, placeholder: string): Promise<string | undefined> =>
    ctx.ui.dialog.prompt({ title, placeholder });

  const param = await select("Auto-mode settings", [
    { title: "Model", value: "model", description: "inherit the session model, or set an explicit one" },
    { title: "Reasoning variant", value: "variant", description: "inherit, low, off (none), or a custom id" },
    { title: "Review timeout", value: "reviewTimeoutMs", description: "how long one review attempt waits" },
    { title: "Max review attempts", value: "maxReviewAttempts", description: "attempts per review stage before escalating" },
    { title: "Retry delay", value: "retryDelayMs", description: "pause between review attempts" },
    { title: "Context timeout", value: "contextTimeoutMs", description: "session / transcript lookup wait" },
    { title: "Max consecutive denials", value: "maxConsecutiveDenials", description: "backstop before asking the user" },
    { title: "Max total denials", value: "maxTotalDenials", description: "backstop before asking the user" },
    { title: "Review scope", value: "reviewScope", description: "review every permission, or only 'ask' ones" },
    { title: "Allow in-project edits", value: "allowInProjectEdits", description: "auto-allow edit/write inside the project" },
    { title: "Secret protection", value: "secretProtection", description: "hard block on reading/writing .env, keys, credentials" },
    { title: "Safety level", value: "safetyLevel", description: "standard (ASK allowed), strict (fail-closed), paranoid (maximal conservatism)" },
    { title: "Use second slot for reviewer", value: "useSecondSlot", description: "Strata parallel=2 keeps chat cache in slot 0" },
    { title: "Engine enabled", value: "engineEnabled", description: "run reviews on the plugin's own llama-server" },
    { title: "Engine thinking", value: "engineThinking", description: "emit reasoning via chat_template_kwargs.enable_thinking" },
    { title: "Engine backend", value: "engineBackend", description: "cpu (default), cuda, vulkan" },
    { title: "Engine binary dir", value: "engineBinaryDir", description: "where llama-server is downloaded" },
    { title: "Engine models dir", value: "engineModelsDir", description: "where GGUF models are downloaded" },
    { title: "Engine model", value: "engineModel", description: "preset, HF repo+file, or local path" },
    { title: "Engine port", value: "enginePort", description: "local port for llama-server" },
    { title: "Engine context size", value: "engineContextSize", description: "reviewer context window" },
  ]);
  if (!param) return;

  let next: AutoModeSettings = { ...current };
  if (param === "model") {
    const mode = await select("Model", [
      { title: "Inherit session model", value: "inherit", description: "follow the model picked in the UI" },
      { title: "Explicit model", value: "explicit", description: "set providerID and model id below" },
      { title: "Built-in model", value: "builtin", description: "the plugin's researched reviewer model" },
    ]);
    if (!mode) return;
    if (mode === "explicit") {
      const providerID = await prompt("Provider ID", "strata");
      const id = await prompt("Model ID", "glimmer-gsq-rco-iq3_xxs");
      if (!providerID || !id) return;
      next = { ...current, modelMode: "explicit", model: { providerID, id } };
    } else if (mode === "builtin") {
      next = { ...current, modelMode: "builtin" };
    } else {
      next = { ...current, modelMode: "inherit" };
    }
  } else if (param === "variant") {
    const mode = (await select("Reasoning variant", [
      { title: "Inherit session variant", value: "inherit", description: "cache-safe: same effort as the session" },
      { title: "Low", value: "low", description: "force low effort" },
      { title: "Off", value: "off", description: "disable reasoning (variant 'none')" },
      { title: "Custom", value: "custom", description: "type a variant id below" },
    ])) as VariantMode;
    if (!mode) return;
    if (mode === "custom") {
      const variant = await prompt("Variant ID", "low");
      if (!variant) return;
      next = { ...current, variantMode: "custom", variant };
    } else {
      next = { ...current, variantMode: mode };
    }
  } else if (param === "reviewTimeoutMs") {
    const value = await select("Review timeout", [
      { title: "30 s", value: 30_000 },
      { title: "60 s", value: 60_000 },
      { title: "90 s", value: 90_000 },
      { title: "120 s", value: 120_000 },
    ]);
    if (value === undefined) return;
    next = { ...current, reviewTimeoutMs: value };
  } else if (param === "maxReviewAttempts") {
    const value = await select("Max review attempts", [
      { title: "1", value: 1 },
      { title: "2", value: 2 },
      { title: "3", value: 3 },
      { title: "5", value: 5 },
    ]);
    if (value === undefined) return;
    next = { ...current, maxReviewAttempts: value };
  } else if (param === "retryDelayMs") {
    const value = await select("Retry delay", [
      { title: "500 ms", value: 500 },
      { title: "1 s", value: 1_000 },
      { title: "2 s", value: 2_000 },
    ]);
    if (value === undefined) return;
    next = { ...current, retryDelayMs: value };
  } else if (param === "contextTimeoutMs") {
    const value = await select("Context timeout", [
      { title: "3 s", value: 3_000 },
      { title: "5 s", value: 5_000 },
    ]);
    if (value === undefined) return;
    next = { ...current, contextTimeoutMs: value };
  } else if (param === "maxConsecutiveDenials") {
    const value = await select("Max consecutive denials", [
      { title: "2", value: 2 },
      { title: "3", value: 3 },
      { title: "5", value: 5 },
    ]);
    if (value === undefined) return;
    next = { ...current, maxConsecutiveDenials: value };
  } else if (param === "maxTotalDenials") {
    const value = await select("Max total denials", [
      { title: "10", value: 10 },
      { title: "20", value: 20 },
      { title: "30", value: 30 },
    ]);
    if (value === undefined) return;
    next = { ...current, maxTotalDenials: value };
  } else if (param === "reviewScope") {
    const value = (await select("Review scope", [
      { title: "All permissions", value: "all" },
      { title: "Only 'ask' permissions", value: "prompts" },
    ])) as ReviewScope;
    if (!value) return;
    next = { ...current, reviewScope: value };
  } else if (param === "allowInProjectEdits") {
    const value = await select("Allow in-project edits", [
      { title: "Yes", value: true },
      { title: "No", value: false },
    ]);
    if (value === undefined) return;
    next = { ...current, allowInProjectEdits: value };
  } else if (param === "secretProtection") {
    const value = await select("Secret protection", [
      { title: "Yes", value: true, description: "hard block on content access to secret paths" },
      { title: "No", value: false, description: "the LLM weighs secrets; no deterministic block" },
    ]);
    if (value === undefined) return;
    next = { ...current, secretProtection: value };
  } else if (param === "safetyLevel") {
    const value = (await select("Safety level", [
      { title: "Standard", value: "standard", description: "ALLOW/DENY/ASK — the LLM judges ambiguity" },
      { title: "Strict", value: "strict", description: "ASK collapses to DENY — fail-closed" },
      { title: "Paranoid", value: "paranoid", description: "strict + maximal conservatism in the reviewer prompt" },
    ])) as SafetyLevel;
    if (!value) return;
    next = { ...current, safetyLevel: value };
  } else if (param === "useSecondSlot") {
    const value = await select("Use second slot for reviewer", [
      { title: "Yes", value: true, description: "reviews run without serializeReview" },
      { title: "No", value: false, description: "reviews serialize behind each other" },
    ]);
    if (value === undefined) return;
    next = { ...current, useSecondSlotForReviewer: value };
  } else if (param === "engineEnabled") {
    const value = await select("Engine enabled", [
      { title: "Yes", value: true, description: "reviews run on the plugin's own llama-server" },
      { title: "No", value: false, description: "reviews run through ctx.generate.text" },
    ]);
    if (value === undefined) return;
    next = { ...current, engineEnabled: value };
  } else if (param === "engineThinking") {
    const value = await select("Engine thinking", [
      { title: "Yes", value: true, description: "emit reasoning via chat_template_kwargs.enable_thinking" },
      { title: "No", value: false, description: "thinking off — the strict+fast default for reviews" },
    ]);
    if (value === undefined) return;
    next = { ...current, engineThinking: value };
  } else if (param === "engineBackend") {
    const value = (await select("Engine backend", [
      { title: "cpu", value: "cpu", description: "CPU only (default)" },
      { title: "cuda", value: "cuda", description: "NVIDIA GPU" },
      { title: "vulkan", value: "vulkan", description: "Vulkan GPU" },
    ])) as EngineBackend;
    if (!value) return;
    next = { ...current, engineBackend: value };
  } else if (param === "engineBinaryDir") {
    const dir = await prompt("Engine binary dir", "<plugin>/engine/bin");
    if (dir === undefined) return;
    next = { ...current, engineBinaryDir: dir };
  } else if (param === "engineModelsDir") {
    const dir = await prompt("Engine models dir", "<plugin>/engine/models");
    if (dir === undefined) return;
    next = { ...current, engineModelsDir: dir };
  } else if (param === "engineModel") {
    const choice = await select("Engine model", [
      ...ENGINE_PRESETS.map((p) => ({ title: p.label, value: p.id, description: p.blurb })),
      { title: "Custom HF repo+file", value: "custom-hf", description: "download a GGUF from any HF repo" },
      { title: "Local path", value: "local-path", description: "use a GGUF already on disk" },
    ]);
    if (!choice) return;
    if (choice === "custom-hf") {
      const repo = await prompt("HF repo", "owner/model");
      const file = await prompt("GGUF file", "model.gguf");
      if (!repo || !file) return;
      next = { ...current, engineModel: { kind: "hf", repo, file } };
    } else if (choice === "local-path") {
      const pathValue = await prompt("Local GGUF path", "");
      if (!pathValue) return;
      next = { ...current, engineModel: { kind: "path", path: pathValue } };
    } else {
      next = { ...current, engineModel: { kind: "preset", presetId: choice } };
    }
  } else if (param === "enginePort") {
    const raw = await prompt("Engine port", String(current.enginePort));
    if (raw === undefined) return;
    const port = Number(raw);
    if (!Number.isFinite(port) || port <= 0) return;
    next = { ...current, enginePort: port };
  } else if (param === "engineContextSize") {
    const raw = await prompt("Engine context size", String(current.engineContextSize));
    if (raw === undefined) return;
    const size = Number(raw);
    if (!Number.isFinite(size) || size <= 0) return;
    next = { ...current, engineContextSize: size };
  }

  saveSettings(next);
  await ctx.ui.dialog.alert({ title: "Saved", message: "Restart OpenCode to apply." });
}

export default Plugin.define({
  id: "opencode-auto-mode",
  setup: async (ctx) => {
    const options = ctx.options as Record<string, any>;
    const keybinds = (options.keybinds ?? {}) as Record<string, unknown>;
    const allowKey = str(keybinds.allow, "ctrl+alt+a");
    const denyKey = str(keybinds.deny, "ctrl+alt+d");

    // Palette commands: the settings menu and the session-mode toggle. The
    // mode indicator (prompt.footer.status slot) and the toggle both go
    // through the server part's RPC: the per-session override the GUI pill
    // sets, or transcript detection when no override exists.
    const [modeInfo, setModeInfo] = createSignal<{ sessionID: string; mode: "auto" | "read-only" } | undefined>();

    const currentSessionID = (): string | undefined => {
      try {
        const route = ctx.ui.router.current();
        return route.type === "session" ? route.sessionID : undefined;
      } catch {
        return undefined;
      }
    };

    const pollMode = async () => {
      const sessionID = currentSessionID();
      if (!sessionID) {
        setModeInfo(undefined);
        return;
      }
      try {
        const res = (await ctx.client.rpc(AutoMode).getSessionMode({ sessionId: sessionID })) as
          | { mode?: string }
          | undefined;
        const mode = res?.mode === "read-only" ? "read-only" : "auto";
        // Keep the previous object when nothing changed — the poll ticks
        // every second and a new reference would re-render the footer.
        setModeInfo((prev) => (prev && prev.sessionID === sessionID && prev.mode === mode ? prev : { sessionID, mode }));
      } catch {
        // server offline / RPC unavailable — keep the last known label
      }
    };
    void pollMode();

    ctx.keymap.layer(() => ({
      mode: "base",
      commands: [
        {
          id: "auto-mode.settings",
          title: "Auto-mode settings",
          group: "Auto-mode",
          palette: true,
          run: () => {
            void openSettingsMenu(ctx);
          },
        },
        {
          id: "auto-mode.toggleMode",
          title: "Auto-mode: toggle mode",
          description: "Flip the current session between auto and read-only",
          group: "Auto-mode",
          palette: true,
          run: async () => {
            const sessionID = currentSessionID();
            if (!sessionID) {
              ctx.ui.toast.show({
                variant: "warning",
                title: "Auto-mode",
                message: "Open a session to toggle its mode",
                duration: 4000,
              });
              return;
            }
            // Like answer(): the RPC can fail (server offline, method gone) —
            // warn instead of throwing into the keymap dispatch.
            try {
              const client = ctx.client.rpc(AutoMode);
              const current = (await client.getSessionMode({ sessionId: sessionID })) as { mode?: string } | undefined;
              const mode = current?.mode === "read-only" ? "auto" : "read-only";
              await client.setSessionMode({ sessionId: sessionID, mode });
              setModeInfo({ sessionID, mode });
              ctx.ui.toast.show({
                variant: "success",
                title: "Auto-mode",
                message: `Session mode: ${mode}`,
                duration: 4000,
              });
            } catch (err) {
              ctx.ui.toast.show({
                variant: "warning",
                title: "Auto-mode",
                message: `Mode toggle failed: ${err instanceof Error ? err.message : String(err)}`,
                duration: 4000,
              });
            }
          },
        },
      ],
    }));

    // Own pending list, fed by events. Keeping it locally (instead of reading
    // the host's session store) makes the badge independent of host store
    // behavior across betas.
    const [pending, setPending] = createSignal<Pending[]>([]);
    const firstSeen = new Map<string, number>();

    const addPending = (data: {
      id: string;
      sessionID: string;
      action: string;
      resources: readonly string[];
    }) => {
      if (pending().some((p) => p.requestID === data.id)) return;
      // An asked event means the server plugin's review already finished with
      // ASK. Adopt a matching in-review entry so its spinner duration carries
      // over instead of restarting the badge from scratch.
      const inReview = pending().find(
        (p) => !p.escalated && p.sessionID === data.sessionID && p.action === data.action,
      );
      if (inReview) {
        firstSeen.delete(inReview.requestID);
        setPending((prev) =>
          prev.map((p) =>
            p === inReview ? { ...p, requestID: data.id, escalated: true } : p,
          ),
        );
        firstSeen.set(data.id, inReview.at);
        return;
      }
      const at = firstSeen.get(data.id) ?? Date.now();
      firstSeen.set(data.id, at);
      setPending((prev) => [
        ...prev,
        {
          requestID: data.id,
          sessionID: data.sessionID,
          action: data.action,
          resource: truncate(data.resources.join(" ") || data.action, MAX_RESOURCE),
          at,
          escalated: true,
        },
      ]);
    };

    const removePending = (requestID: string) => {
      firstSeen.delete(requestID);
      setPending((prev) => prev.filter((p) => p.requestID !== requestID));
    };

    // Primary channel: the host data bus. Some host versions forward only a
    // subset of event types, so the raw server stream below is the fallback;
    // handlers dedupe by request ID.
    const unsubs = [
      ctx.data.on("permission.asked", (event) => addPending(event.data)),
      ctx.data.on("permission.replied", (event) => removePending(event.data.requestID)),
    ];

    // Fallback channel: the raw server event stream, with reconnection.
    const abort = new AbortController();
    const runStream = async () => {
      while (!abort.signal.aborted) {
        try {
          for await (const event of ctx.client.event.subscribe({ signal: abort.signal })) {
            if (event.type === "permission.asked") addPending(event.data);
            else if (event.type === "permission.replied") removePending(event.data.requestID);
          }
        } catch {
          // fall through to reconnect
        }
        if (abort.signal.aborted) return;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    };
    void runStream();

    // Reconcile with the server plugin's decision file:
    // - "reviewing" records create spinner entries (they precede any event,
    //   since the evaluate hook runs before the request is published)
    // - "ask" escalates the entry, "allow"/"deny" resolves it
    // - entries that outlived every record and the review window are pruned
    const poll = setInterval(() => {
      snapshotView();
      // Piggyback the mode indicator on the existing 1s tick — the RPC is a
      // cheap local call, same granularity as the badge.
      void pollMode();
      const decisions = readDecisions();
      const now = Date.now();
      let next = pending();
      let dirty = false;

      for (const [reviewID, rec] of Object.entries(decisions)) {
        if (rec.decision !== "reviewing") continue;
        if (next.some((p) => p.requestID === reviewID)) continue;
        if (now - rec.at >= STALE_MS) continue;
        firstSeen.set(reviewID, rec.at);
        next = [
          ...next,
          {
            requestID: reviewID,
            sessionID: rec.sessionID,
            action: rec.action ?? "",
            resource: truncate(
              (rec.resources ?? []).join(" ") || rec.action || "",
              MAX_RESOURCE,
            ),
            at: rec.at,
            escalated: false,
          },
        ];
        dirty = true;
      }

      const reconciled: Pending[] = [];
      for (const p of next) {
        const record = decisions[p.requestID];
        if (record?.decision === "allow" || record?.decision === "deny") {
          firstSeen.delete(p.requestID);
          dirty = true;
          continue;
        }
        if (record?.decision === "ask" && !p.escalated) {
          reconciled.push({ ...p, escalated: true });
          dirty = true;
          continue;
        }
        if (!record && now - p.at >= STALE_MS) {
          firstSeen.delete(p.requestID);
          dirty = true;
          continue;
        }
        reconciled.push(p);
      }
      if (dirty) setPending(reconciled);
    }, POLL_MS);

    // View scoping: decision records live in a machine-global file (and on
    // shared servers permission events are global too), so without filtering
    // every open TUI would badge other TUIs' reviews. Router + tabs state is
    // client-local — a foreign session is never the current route nor an open
    // tab here — which discriminates both separate-server and shared-server
    // setups. Snapshotted on the existing poll tick (1s granularity is fine
    // for a status badge) instead of relying on host reactivity.
    const [visibleIDs, setVisibleIDs] = createSignal<ReadonlySet<string>>(new Set());
    const snapshotView = () => {
      const ids = new Set<string>();
      try {
        if (ctx.ui.tabs.enabled()) {
          for (const tab of ctx.ui.tabs.list()) ids.add(tab.sessionID);
        }
      } catch {
        // tabs unavailable — route only
      }
      try {
        const route = ctx.ui.router.current();
        if (route.type === "session") ids.add(route.sessionID);
      } catch {
        // router unavailable — tabs only
      }
      const key = [...ids].sort().join(",");
      const prev = [...visibleIDs()].sort().join(",");
      if (key !== prev) setVisibleIDs(ids);
    };
    snapshotView();

    const mostRecent = createMemo(() => {
      const visible = visibleIDs();
      const requests = pending().filter((p) => visible.has(p.sessionID));
      return requests.length > 0 ? requests[requests.length - 1] : undefined;
    });

    const answer = async (reply: "once" | "reject") => {
      const pendingRequest = mostRecent();
      if (!pendingRequest) return;
      try {
        await ctx.client.permission.reply({
          sessionID: pendingRequest.sessionID,
          requestID: pendingRequest.requestID,
          decision: reply,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.ui.toast.show({
          variant: "error",
          title: "Auto-mode",
          message: `Failed to reply: ${message}`,
          duration: 4000,
        });
      }
    };

    // Top-right overlay, above the permission dialog (which covers the bottom
    // bar). Only visible while this TUI has a session with a pending review:
    // spinner while reviewing, ⚠ when it needs the user.
    const disposeBadge = ctx.ui.slot({
      append: "app",
      render: () => (
        <Show when={mostRecent() !== undefined}>
          <box position="absolute" top={0} right={0} zIndex={10_000}>
            <Badge
              pending={mostRecent}
              answer={answer}
              allowKey={allowKey}
              denyKey={denyKey}
              keymap={ctx.keymap}
              theme={() => ctx.theme}
            />
          </box>
        </Show>
      ),
    });

    // Mode indicator in the prompt footer status slot — only for the session
    // the slot belongs to. Warning color when read-only, muted otherwise.
    const disposeModeSlot = ctx.ui.slot({
      append: "prompt.footer.status",
      render: (input) => {
        const info = modeInfo();
        const show = info !== undefined && input.sessionID !== undefined && info.sessionID === input.sessionID;
        return (
          <Show when={show}>
            <text fg={info?.mode === "read-only" ? ctx.theme.text.feedback.warning.base : ctx.theme.text.muted}>
              {` auto-mode: ${info?.mode ?? ""} `}
            </text>
          </Show>
        );
      },
    });

    return () => {
      for (const unsub of unsubs) unsub();
      abort.abort();
      clearInterval(poll);
      disposeBadge();
      disposeModeSlot();
    };
  },
});