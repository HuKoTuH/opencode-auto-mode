/** @jsxImportSource @opentui/solid */
import { createMemo, createSignal, Show, type JSX } from "solid-js";
import { Plugin } from "@opencode/plugin/tui";
import type { Context } from "@opencode/plugin/tui/context";
import type { ResolvedTheme } from "@opencode/theme/tui";
import { readDecisions } from "./state.js";
import { AutoMode, SESSION_MODES, type SessionMode } from "./rpc.js";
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

/** One-line Russian explanation per mode — the TUI select descriptions and
 * the footer tooltip. The GUI pill mirrors these (its own copy: the window
 * half stays self-contained, like the settings mirror). */
const MODE_DESCRIPTIONS: Record<SessionMode, string> = {
  "read-only": "запись закрыта — правки отклоняются",
  auto: "ревьюер 0.6B решает каждый запрос",
  "all-edits": "правки разрешены везде; остальное решает ревьюер",
  "full-access": "гейт выключен — всё проходит без ревьюера",
};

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
        title: "Одобрить ожидающий запрос",
        group: "Авто-режим",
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
        title: "Отклонить ожидающий запрос",
        group: "Авто-режим",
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
  const label = createMemo(() => (thinking() ? "проверяю" : "ждёт вашего решения"));

  // The glyph comes from opentui's intrinsic <spinner>, not our own timer:
  // npm installs can split solid-js into two instances (the plugin's exact
  // pin vs @opentui/solid's peer pin), which freezes timer-driven signal
  // renders. The spinner element animates on its own renderable, so the
  // badge works regardless of how dependencies resolve.
  return (
    <box flexDirection="row" gap={1}>
      <spinner frames={SPINNER_FRAMES} interval={120} color={theme.text.feedback.warning.base} />
      <text fg={theme.text.feedback.warning.base}>авто-режим: {label()}</text>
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

  const param = await select("Настройки авто-режима", [
    { title: "Модель", value: "model", description: "наследовать модель сессии или задать явную" },
    { title: "Вариант рассуждения", value: "variant", description: "inherit, low, off (none) или свой id" },
    { title: "Таймаут ревью", value: "reviewTimeoutMs", description: "сколько ждёт одна попытка ревью" },
    { title: "Максимум попыток ревью", value: "maxReviewAttempts", description: "попыток на стадию ревью перед эскалацией" },
    { title: "Задержка повтора", value: "retryDelayMs", description: "пауза между попытками ревью" },
    { title: "Таймаут контекста", value: "contextTimeoutMs", description: "ожидание поиска сессии / транскрипта" },
    { title: "Максимум отказов подряд", value: "maxConsecutiveDenials", description: "подстраховка перед вопросом к пользователю" },
    { title: "Максимум отказов всего", value: "maxTotalDenials", description: "подстраховка перед вопросом к пользователю" },
    { title: "Область ревью", value: "reviewScope", description: "ревьюить каждое разрешение или только 'ask'" },
    { title: "Разрешить правки внутри проекта", value: "allowInProjectEdits", description: "авто-разрешение edit/write внутри проекта" },
    { title: "Защита секретов", value: "secretProtection", description: "жёсткий блок на чтение/запись .env, ключей, credentials" },
    { title: "Уровень безопасности", value: "safetyLevel", description: "standard (ASK разрешён), strict (fail-closed), paranoid (максимальный консервативизм)" },
    { title: "Второй слот для ревьюера", value: "useSecondSlot", description: "Strata parallel=2 держит кэш чата в слоте 0" },
    { title: "Движок включён", value: "engineEnabled", description: "ревью на собственном llama-server плагина" },
    { title: "Размышления движка", value: "engineThinking", description: "выводить рассуждение через chat_template_kwargs.enable_thinking" },
    { title: "Бэкенд движка", value: "engineBackend", description: "cpu (по умолчанию), cuda, vulkan" },
    { title: "Каталог бинарников движка", value: "engineBinaryDir", description: "куда скачивается llama-server" },
    { title: "Каталог моделей движка", value: "engineModelsDir", description: "куда скачиваются GGUF-модели" },
    { title: "Модель движка", value: "engineModel", description: "пресет, HF-репозиторий+файл или локальный путь" },
    { title: "Порт движка", value: "enginePort", description: "локальный порт llama-server" },
    { title: "Размер контекста движка", value: "engineContextSize", description: "окно контекста ревьюера" },
  ]);
  if (!param) return;

  let next: AutoModeSettings = { ...current };
  if (param === "model") {
    const mode = await select("Модель", [
      { title: "Наследовать модель сессии", value: "inherit", description: "следовать модели, выбранной в UI" },
      { title: "Явная модель", value: "explicit", description: "задать providerID и id модели ниже" },
      { title: "Встроенная модель", value: "builtin", description: "исследованная модель ревьюера плагина" },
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
    const mode = (await select("Вариант рассуждения", [
      { title: "Наследовать вариант сессии", value: "inherit", description: "безопасно для кэша: то же усилие, что у сессии" },
      { title: "Низкий", value: "low", description: "принудительно низкое усилие" },
      { title: "Выкл", value: "off", description: "отключить рассуждение (вариант 'none')" },
      { title: "Свой", value: "custom", description: "ввести id варианта ниже" },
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
    const value = await select("Таймаут ревью", [
      { title: "30 s", value: 30_000 },
      { title: "60 s", value: 60_000 },
      { title: "90 s", value: 90_000 },
      { title: "120 s", value: 120_000 },
    ]);
    if (value === undefined) return;
    next = { ...current, reviewTimeoutMs: value };
  } else if (param === "maxReviewAttempts") {
    const value = await select("Максимум попыток ревью", [
      { title: "1", value: 1 },
      { title: "2", value: 2 },
      { title: "3", value: 3 },
      { title: "5", value: 5 },
    ]);
    if (value === undefined) return;
    next = { ...current, maxReviewAttempts: value };
  } else if (param === "retryDelayMs") {
    const value = await select("Задержка повтора", [
      { title: "500 ms", value: 500 },
      { title: "1 s", value: 1_000 },
      { title: "2 s", value: 2_000 },
    ]);
    if (value === undefined) return;
    next = { ...current, retryDelayMs: value };
  } else if (param === "contextTimeoutMs") {
    const value = await select("Таймаут контекста", [
      { title: "3 s", value: 3_000 },
      { title: "5 s", value: 5_000 },
    ]);
    if (value === undefined) return;
    next = { ...current, contextTimeoutMs: value };
  } else if (param === "maxConsecutiveDenials") {
    const value = await select("Максимум отказов подряд", [
      { title: "2", value: 2 },
      { title: "3", value: 3 },
      { title: "5", value: 5 },
    ]);
    if (value === undefined) return;
    next = { ...current, maxConsecutiveDenials: value };
  } else if (param === "maxTotalDenials") {
    const value = await select("Максимум отказов всего", [
      { title: "10", value: 10 },
      { title: "20", value: 20 },
      { title: "30", value: 30 },
    ]);
    if (value === undefined) return;
    next = { ...current, maxTotalDenials: value };
  } else if (param === "reviewScope") {
    const value = (await select("Область ревью", [
      { title: "Все разрешения", value: "all" },
      { title: "Только 'ask'", value: "prompts" },
    ])) as ReviewScope;
    if (!value) return;
    next = { ...current, reviewScope: value };
  } else if (param === "allowInProjectEdits") {
    const value = await select("Разрешить правки внутри проекта", [
      { title: "Да", value: true },
      { title: "Нет", value: false },
    ]);
    if (value === undefined) return;
    next = { ...current, allowInProjectEdits: value };
  } else if (param === "secretProtection") {
    const value = await select("Защита секретов", [
      { title: "Да", value: true, description: "жёсткий блок на доступ к содержимому секретных путей" },
      { title: "Нет", value: false, description: "LLM взвешивает секреты; без детерминированного блока" },
    ]);
    if (value === undefined) return;
    next = { ...current, secretProtection: value };
  } else if (param === "safetyLevel") {
    const value = (await select("Уровень безопасности", [
      { title: "Стандартный", value: "standard", description: "ALLOW/DENY/ASK — LLM решает неопределённость" },
      { title: "Строгий", value: "strict", description: "ASK сворачивается в DENY — fail-closed" },
      { title: "Параноидальный", value: "paranoid", description: "strict + максимальный консервативизм в промпте ревьюера" },
    ])) as SafetyLevel;
    if (!value) return;
    next = { ...current, safetyLevel: value };
  } else if (param === "useSecondSlot") {
    const value = await select("Второй слот для ревьюера", [
      { title: "Да", value: true, description: "ревью идут без serializeReview" },
      { title: "Нет", value: false, description: "ревью сериализуются друг за другом" },
    ]);
    if (value === undefined) return;
    next = { ...current, useSecondSlotForReviewer: value };
  } else if (param === "engineEnabled") {
    const value = await select("Движок включён", [
      { title: "Да", value: true, description: "ревью идут на собственном llama-server плагина" },
      { title: "Нет", value: false, description: "ревью идут через ctx.generate.text" },
    ]);
    if (value === undefined) return;
    next = { ...current, engineEnabled: value };
  } else if (param === "engineThinking") {
    const value = await select("Размышления движка", [
      { title: "Да", value: true, description: "выводить рассуждение через chat_template_kwargs.enable_thinking" },
      { title: "Нет", value: false, description: "рассуждение выключено — строгий+быстрый режим по умолчанию для ревью" },
    ]);
    if (value === undefined) return;
    next = { ...current, engineThinking: value };
  } else if (param === "engineBackend") {
    const value = (await select("Бэкенд движка", [
      { title: "cpu", value: "cpu", description: "только CPU (по умолчанию)" },
      { title: "cuda", value: "cuda", description: "GPU NVIDIA" },
      { title: "vulkan", value: "vulkan", description: "GPU Vulkan" },
    ])) as EngineBackend;
    if (!value) return;
    next = { ...current, engineBackend: value };
  } else if (param === "engineBinaryDir") {
    const dir = await prompt("Каталог бинарников движка", "<plugin>/engine/bin");
    if (dir === undefined) return;
    next = { ...current, engineBinaryDir: dir };
  } else if (param === "engineModelsDir") {
    const dir = await prompt("Каталог моделей движка", "<plugin>/engine/models");
    if (dir === undefined) return;
    next = { ...current, engineModelsDir: dir };
  } else if (param === "engineModel") {
    const choice = await select("Модель движка", [
      ...ENGINE_PRESETS.map((p) => ({ title: p.label, value: p.id, description: p.blurb })),
      { title: "Свой HF-репозиторий+файл", value: "custom-hf", description: "скачать GGUF из любого HF-репозитория" },
      { title: "Локальный путь", value: "local-path", description: "использовать GGUF, уже лежащий на диске" },
    ]);
    if (!choice) return;
    if (choice === "custom-hf") {
      const repo = await prompt("HF-репозиторий", "owner/model");
      const file = await prompt("GGUF-файл", "model.gguf");
      if (!repo || !file) return;
      next = { ...current, engineModel: { kind: "hf", repo, file } };
    } else if (choice === "local-path") {
      const pathValue = await prompt("Путь к локальному GGUF", "");
      if (!pathValue) return;
      next = { ...current, engineModel: { kind: "path", path: pathValue } };
    } else {
      next = { ...current, engineModel: { kind: "preset", presetId: choice } };
    }
  } else if (param === "enginePort") {
    const raw = await prompt("Порт движка", String(current.enginePort));
    if (raw === undefined) return;
    const port = Number(raw);
    if (!Number.isFinite(port) || port <= 0) return;
    next = { ...current, enginePort: port };
  } else if (param === "engineContextSize") {
    const raw = await prompt("Размер контекста движка", String(current.engineContextSize));
    if (raw === undefined) return;
    const size = Number(raw);
    if (!Number.isFinite(size) || size <= 0) return;
    next = { ...current, engineContextSize: size };
  }

  saveSettings(next);
  await ctx.ui.dialog.alert({ title: "Сохранено", message: "Перезапустите OpenCode, чтобы применить." });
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
    const [modeInfo, setModeInfo] = createSignal<{ sessionID: string; mode: SessionMode } | undefined>();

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
        const raw = res?.mode;
        const mode: SessionMode = (SESSION_MODES as readonly string[]).includes(raw ?? "")
          ? (raw as SessionMode)
          : "auto";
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
          title: "Настройки авто-режима",
          group: "Авто-режим",
          palette: true,
          run: () => {
            void openSettingsMenu(ctx);
          },
        },
        {
          id: "auto-mode.toggleMode",
          title: "Авто-режим: выбрать режим",
          description: "Режим текущей сессии: только чтение, авто, все правки или полный доступ",
          group: "Авто-режим",
          palette: true,
          run: async () => {
            const sessionID = currentSessionID();
            if (!sessionID) {
              ctx.ui.toast.show({
                variant: "warning",
                title: "Авто-режим",
                message: "Откройте сессию, чтобы выбрать её режим",
                duration: 4000,
              });
              return;
            }
            // Like answer(): the RPC can fail (server offline, method gone) —
            // warn instead of throwing into the keymap dispatch.
            try {
              const client = ctx.client.rpc(AutoMode);
              const current = (await client.getSessionMode({ sessionId: sessionID })) as
                | { mode?: string }
                | undefined;
              const cur = current?.mode;
              const modeOptions: { title: string; value: SessionMode; description: string }[] = [
                { title: "Только чтение", value: "read-only", description: MODE_DESCRIPTIONS["read-only"] },
                { title: "Авто", value: "auto", description: MODE_DESCRIPTIONS.auto },
                { title: "Все правки", value: "all-edits", description: MODE_DESCRIPTIONS["all-edits"] },
                { title: "Полный доступ", value: "full-access", description: MODE_DESCRIPTIONS["full-access"] },
              ];
              const options = modeOptions.map((opt) =>
                opt.value === cur ? { ...opt, title: `${opt.title} · текущий` } : opt,
              );
              const mode = await ctx.ui.dialog.select<SessionMode>({ title: "Режим сессии", options });
              if (!mode) return;
              await client.setSessionMode({ sessionId: sessionID, mode });
              setModeInfo({ sessionID, mode });
              ctx.ui.toast.show({
                variant: "success",
                title: "Авто-режим",
                message: `Режим сессии: ${modeLabel(mode)}`,
                duration: 4000,
              });
            } catch (err) {
              ctx.ui.toast.show({
                variant: "warning",
                title: "Авто-режим",
                message: `Не удалось выбрать режим: ${err instanceof Error ? err.message : String(err)}`,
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
          title: "Авто-режим",
          message: `Не удалось ответить: ${message}`,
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
              {` авто-режим: ${info ? modeLabel(info.mode) : ""} `}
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