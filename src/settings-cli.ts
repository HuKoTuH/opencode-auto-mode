import * as readline from "node:readline";
import { loadSettings, saveSettings, ENGINE_PRESETS, type VariantMode, type ReviewScope, type EngineBackend, type SafetyLevel } from "./settings.js";

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

function ask(question: string): Promise<string> {
  return new Promise((resolve) => rl.question(question, (answer) => resolve(answer.trim())));
}

async function pick<T>(
  title: string,
  options: { label: string; value: T }[],
): Promise<T | undefined> {
  console.log(`\n${title}`);
  options.forEach((option, index) => console.log(`  ${index + 1}. ${option.label}`));
  const answer = await ask("Выбор (номер): ");
  const index = Number(answer) - 1;
  return options[index]?.value;
}

async function main(): Promise<void> {
  const current = loadSettings();
  console.log("Настройки авто-режима — пишет auto-mode-settings.json в корне плагина.");
  console.log("Текущие настройки:");
  console.log(JSON.stringify(current, null, 2));

  while (true) {
    const param = await pick("Выберите параметр", [
      { label: "Модель", value: "model" },
      { label: "Вариант рассуждения", value: "variant" },
      { label: "Таймаут ревью", value: "reviewTimeoutMs" },
      { label: "Максимум попыток ревью", value: "maxReviewAttempts" },
      { label: "Задержка повтора", value: "retryDelayMs" },
      { label: "Таймаут контекста", value: "contextTimeoutMs" },
      { label: "Максимум отказов подряд", value: "maxConsecutiveDenials" },
      { label: "Максимум отказов всего", value: "maxTotalDenials" },
      { label: "Область ревью", value: "reviewScope" },
      { label: "Разрешить правки внутри проекта", value: "allowInProjectEdits" },
      { label: "Защита секретов", value: "secretProtection" },
      { label: "Уровень безопасности", value: "safetyLevel" },
      { label: "Второй слот для ревьюера", value: "useSecondSlot" },
      { label: "Движок включён", value: "engineEnabled" },
      { label: "Размышления движка", value: "engineThinking" },
      { label: "Бэкенд движка", value: "engineBackend" },
      { label: "Каталог бинарников движка", value: "engineBinaryDir" },
      { label: "Каталог моделей движка", value: "engineModelsDir" },
      { label: "Модель движка", value: "engineModel" },
      { label: "Порт движка", value: "enginePort" },
      { label: "Размер контекста движка", value: "engineContextSize" },
      { label: "Готово", value: "done" },
    ]);
    if (!param || param === "done") break;

    let next = { ...current };
    if (param === "model") {
      const mode = await pick("Модель", [
        { label: "Наследовать модель сессии", value: "inherit" },
        { label: "Явная модель", value: "explicit" },
        { label: "Встроенная модель", value: "builtin" },
      ]);
      if (!mode) continue;
      if (mode === "explicit") {
        const providerID = await ask("Provider ID: ");
        const id = await ask("Model ID: ");
        if (!providerID || !id) continue;
        next = { ...current, modelMode: "explicit", model: { providerID, id } };
      } else if (mode === "builtin") {
        next = { ...current, modelMode: "builtin" };
      } else {
        next = { ...current, modelMode: "inherit" };
      }
    } else if (param === "variant") {
      const mode = (await pick("Вариант рассуждения", [
        { label: "Наследовать вариант сессии", value: "inherit" },
        { label: "Низкий", value: "low" },
        { label: "Выкл", value: "off" },
        { label: "Свой", value: "custom" },
      ])) as VariantMode;
      if (!mode) continue;
      if (mode === "custom") {
        const variant = await ask("Variant ID: ");
        if (!variant) continue;
        next = { ...current, variantMode: "custom", variant };
      } else {
        next = { ...current, variantMode: mode };
      }
    } else if (param === "reviewTimeoutMs") {
      const value = await pick("Таймаут ревью", [
        { label: "30 s", value: 30_000 },
        { label: "60 s", value: 60_000 },
        { label: "90 s", value: 90_000 },
        { label: "120 s", value: 120_000 },
      ]);
      if (value === undefined) continue;
      next = { ...current, reviewTimeoutMs: value };
    } else if (param === "maxReviewAttempts") {
      const value = await pick("Максимум попыток ревью", [
        { label: "1", value: 1 },
        { label: "2", value: 2 },
        { label: "3", value: 3 },
        { label: "5", value: 5 },
      ]);
      if (value === undefined) continue;
      next = { ...current, maxReviewAttempts: value };
    } else if (param === "retryDelayMs") {
      const value = await pick("Задержка повтора", [
        { label: "500 ms", value: 500 },
        { label: "1 s", value: 1_000 },
        { label: "2 s", value: 2_000 },
      ]);
      if (value === undefined) continue;
      next = { ...current, retryDelayMs: value };
    } else if (param === "contextTimeoutMs") {
      const value = await pick("Таймаут контекста", [
        { label: "3 s", value: 3_000 },
        { label: "5 s", value: 5_000 },
      ]);
      if (value === undefined) continue;
      next = { ...current, contextTimeoutMs: value };
    } else if (param === "maxConsecutiveDenials") {
      const value = await pick("Максимум отказов подряд", [
        { label: "2", value: 2 },
        { label: "3", value: 3 },
        { label: "5", value: 5 },
      ]);
      if (value === undefined) continue;
      next = { ...current, maxConsecutiveDenials: value };
    } else if (param === "maxTotalDenials") {
      const value = await pick("Максимум отказов всего", [
        { label: "10", value: 10 },
        { label: "20", value: 20 },
        { label: "30", value: 30 },
      ]);
      if (value === undefined) continue;
      next = { ...current, maxTotalDenials: value };
    } else if (param === "reviewScope") {
      const value = (await pick("Область ревью", [
        { label: "Все разрешения", value: "all" },
        { label: "Только 'ask'", value: "prompts" },
      ])) as ReviewScope;
      if (!value) continue;
      next = { ...current, reviewScope: value };
    } else if (param === "allowInProjectEdits") {
      const value = await pick("Разрешить правки внутри проекта", [
        { label: "Да", value: true },
        { label: "Нет", value: false },
      ]);
      if (value === undefined) continue;
      next = { ...current, allowInProjectEdits: value };
    } else if (param === "secretProtection") {
      const value = await pick("Защита секретов", [
        { label: "Да (жёсткий блок на секретные пути)", value: true },
        { label: "Нет (LLM взвешивает секреты, без жёсткого блока)", value: false },
      ]);
      if (value === undefined) continue;
      next = { ...current, secretProtection: value };
    } else if (param === "safetyLevel") {
      const value = (await pick("Уровень безопасности", [
        { label: "Стандартный (ALLOW/DENY/ASK — LLM решает неопределённость)", value: "standard" },
        { label: "Строгий (ASK сворачивается в DENY — fail-closed)", value: "strict" },
        { label: "Параноидальный (strict + максимальный консервативизм)", value: "paranoid" },
      ])) as SafetyLevel;
      if (!value) continue;
      next = { ...current, safetyLevel: value };
    } else if (param === "useSecondSlot") {
      const value = await pick("Второй слот для ревьюера", [
        { label: "Да", value: true },
        { label: "Нет", value: false },
      ]);
      if (value === undefined) continue;
      next = { ...current, useSecondSlotForReviewer: value };
    } else if (param === "engineEnabled") {
      const value = await pick("Движок включён", [
        { label: "Да", value: true },
        { label: "Нет", value: false },
      ]);
      if (value === undefined) continue;
      next = { ...current, engineEnabled: value };
    } else if (param === "engineThinking") {
      const value = await pick("Размышления движка", [
        { label: "Да", value: true },
        { label: "Нет", value: false },
      ]);
      if (value === undefined) continue;
      next = { ...current, engineThinking: value };
    } else if (param === "engineBackend") {
      const value = (await pick("Бэкенд движка", [
        { label: "cpu (по умолчанию)", value: "cpu" },
        { label: "cuda", value: "cuda" },
        { label: "vulkan", value: "vulkan" },
      ])) as EngineBackend;
      if (!value) continue;
      next = { ...current, engineBackend: value };
    } else if (param === "engineBinaryDir") {
      const dir = await ask("Каталог бинарников движка (пусто = <plugin>/engine/bin): ");
      next = { ...current, engineBinaryDir: dir };
    } else if (param === "engineModelsDir") {
      const dir = await ask("Каталог моделей движка (пусто = <plugin>/engine/models): ");
      next = { ...current, engineModelsDir: dir };
    } else if (param === "engineModel") {
      const choice = await pick("Модель движка", [
        ...ENGINE_PRESETS.map((p) => ({ label: p.label, value: p.id })),
        { label: "Свой HF-репозиторий+файл", value: "custom-hf" },
        { label: "Локальный путь", value: "local-path" },
      ]);
      if (!choice) continue;
      if (choice === "custom-hf") {
        const repo = await ask("HF-репозиторий (owner/model): ");
        const file = await ask("GGUF-файл: ");
        if (!repo || !file) continue;
        next = { ...current, engineModel: { kind: "hf", repo, file } };
      } else if (choice === "local-path") {
        const pathValue = await ask("Путь к локальному GGUF: ");
        if (!pathValue) continue;
        next = { ...current, engineModel: { kind: "path", path: pathValue } };
      } else {
        next = { ...current, engineModel: { kind: "preset", presetId: choice } };
      }
    } else if (param === "enginePort") {
      const raw = await ask(`Порт движка (текущий ${current.enginePort}): `);
      const port = Number(raw);
      if (!Number.isFinite(port) || port <= 0) continue;
      next = { ...current, enginePort: port };
    } else if (param === "engineContextSize") {
      const raw = await ask(`Размер контекста движка (текущий ${current.engineContextSize}): `);
      const size = Number(raw);
      if (!Number.isFinite(size) || size <= 0) continue;
      next = { ...current, engineContextSize: size };
    }

    saveSettings(next);
    console.log("Сохранено. Перезапустите OpenCode, чтобы применить.");
  }
  rl.close();
  console.log("Готово.");
}

void main();
