import * as readline from "node:readline";
import { loadSettings, saveSettings, type VariantMode, type ReviewScope } from "./settings.js";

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
  const answer = await ask("Choice (number): ");
  const index = Number(answer) - 1;
  return options[index]?.value;
}

async function main(): Promise<void> {
  const current = loadSettings();
  console.log("Auto-mode settings — writes auto-mode-settings.json in the plugin root.");
  console.log("Current settings:");
  console.log(JSON.stringify(current, null, 2));

  while (true) {
    const param = await pick("Pick a parameter", [
      { label: "Model", value: "model" },
      { label: "Reasoning variant", value: "variant" },
      { label: "Review timeout", value: "reviewTimeoutMs" },
      { label: "Max review attempts", value: "maxReviewAttempts" },
      { label: "Retry delay", value: "retryDelayMs" },
      { label: "Context timeout", value: "contextTimeoutMs" },
      { label: "Max consecutive denials", value: "maxConsecutiveDenials" },
      { label: "Max total denials", value: "maxTotalDenials" },
      { label: "Review scope", value: "reviewScope" },
      { label: "Allow in-project edits", value: "allowInProjectEdits" },
      { label: "Use second slot for reviewer", value: "useSecondSlot" },
      { label: "Done", value: "done" },
    ]);
    if (!param || param === "done") break;

    let next = { ...current };
    if (param === "model") {
      const mode = await pick("Model", [
        { label: "Inherit session model", value: "inherit" },
        { label: "Explicit model", value: "explicit" },
        { label: "Built-in model", value: "builtin" },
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
      const mode = (await pick("Reasoning variant", [
        { label: "Inherit session variant", value: "inherit" },
        { label: "Low", value: "low" },
        { label: "Off", value: "off" },
        { label: "Custom", value: "custom" },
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
      const value = await pick("Review timeout", [
        { label: "30 s", value: 30_000 },
        { label: "60 s", value: 60_000 },
        { label: "90 s", value: 90_000 },
        { label: "120 s", value: 120_000 },
      ]);
      if (value === undefined) continue;
      next = { ...current, reviewTimeoutMs: value };
    } else if (param === "maxReviewAttempts") {
      const value = await pick("Max review attempts", [
        { label: "1", value: 1 },
        { label: "2", value: 2 },
        { label: "3", value: 3 },
        { label: "5", value: 5 },
      ]);
      if (value === undefined) continue;
      next = { ...current, maxReviewAttempts: value };
    } else if (param === "retryDelayMs") {
      const value = await pick("Retry delay", [
        { label: "500 ms", value: 500 },
        { label: "1 s", value: 1_000 },
        { label: "2 s", value: 2_000 },
      ]);
      if (value === undefined) continue;
      next = { ...current, retryDelayMs: value };
    } else if (param === "contextTimeoutMs") {
      const value = await pick("Context timeout", [
        { label: "3 s", value: 3_000 },
        { label: "5 s", value: 5_000 },
      ]);
      if (value === undefined) continue;
      next = { ...current, contextTimeoutMs: value };
    } else if (param === "maxConsecutiveDenials") {
      const value = await pick("Max consecutive denials", [
        { label: "2", value: 2 },
        { label: "3", value: 3 },
        { label: "5", value: 5 },
      ]);
      if (value === undefined) continue;
      next = { ...current, maxConsecutiveDenials: value };
    } else if (param === "maxTotalDenials") {
      const value = await pick("Max total denials", [
        { label: "10", value: 10 },
        { label: "20", value: 20 },
        { label: "30", value: 30 },
      ]);
      if (value === undefined) continue;
      next = { ...current, maxTotalDenials: value };
    } else if (param === "reviewScope") {
      const value = (await pick("Review scope", [
        { label: "All permissions", value: "all" },
        { label: "Only 'ask' permissions", value: "prompts" },
      ])) as ReviewScope;
      if (!value) continue;
      next = { ...current, reviewScope: value };
    } else if (param === "allowInProjectEdits") {
      const value = await pick("Allow in-project edits", [
        { label: "Yes", value: true },
        { label: "No", value: false },
      ]);
      if (value === undefined) continue;
      next = { ...current, allowInProjectEdits: value };
    } else if (param === "useSecondSlot") {
      const value = await pick("Use second slot for reviewer", [
        { label: "Yes", value: true },
        { label: "No", value: false },
      ]);
      if (value === undefined) continue;
      next = { ...current, useSecondSlotForReviewer: value };
    }

    saveSettings(next);
    console.log("Saved. Restart OpenCode to apply.");
  }
  rl.close();
  console.log("Done.");
}

void main();
