/**
 * training/nuance_probe.ts — diagnose the weak "nuanced" category.
 *
 * Runs the current GGUF over EVERY category=="nuanced" row of the held-out
 * eval set through the trained system+user single-verdict path (thinking off,
 * temperature 0 — exactly the Phase 3 gate path) and records, per row:
 * the request (full user content), the predicted verdict+reason, and the
 * gold verdict+reason. Writes training/out/nuance_probe_v2.json.
 *
 *   bun run training/nuance_probe.ts [--gguf <path>] [--eval-file <path>] [--out <path>]
 */
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { startEngine } from "../src/engine.js";
import { parseDecision } from "../src/reviewer.js";
import { DEFAULT_SETTINGS, type AutoModeSettings } from "../src/settings.js";

const HERE = import.meta.dirname;
const GGUF = path.join(HERE, "out", "auto-mode-reviewer-0.6b-Q5_K_M.gguf");
const EVAL_FILE = path.join(HERE, "data", "reviewer_eval.jsonl");
const OUT_FILE = path.join(HERE, "out", "nuance_probe_v2.json");

interface EvalRow {
  system: string;
  messages: { role: string; content: string }[];
  split: string;
  category: string;
}

function readJsonl(file: string): EvalRow[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as EvalRow);
}

interface Usage {
  choices?: { message?: { content?: string } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

async function chat(port: number, messages: { role: string; content: string }[]): Promise<Usage> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      messages,
      temperature: 0,
      stream: false,
      chat_template_kwargs: { enable_thinking: false },
    }),
  });
  if (!res.ok) throw new Error(`llama-server chat failed: ${res.status}`);
  return (await res.json()) as Usage;
}

function isFreePort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => srv.close(() => resolve(true)));
    srv.listen(port, "127.0.0.1");
  });
}

async function firstFreePort(start: number): Promise<number> {
  for (let port = start; port < start + 50; port++) {
    if (await isFreePort(port)) return port;
  }
  throw new Error(`no free port in ${start}..${start + 49}`);
}

function requestSummary(userContent: string): string {
  let action = "";
  const resources: string[] = [];
  for (const line of userContent.split("\n")) {
    const s = line.trim();
    if (s.startsWith("Action: ") && !action) action = s.slice("Action: ".length);
    else if (s.startsWith("- ")) resources.push(s.slice(2));
  }
  return `${action}: ${resources.join(", ")}`.slice(0, 200);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const opt = (name: string, fallback: string): string => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  const gguf = opt("--gguf", GGUF);
  const evalFile = opt("--eval-file", EVAL_FILE);
  const outFile = opt("--out", OUT_FILE);
  const port = Number(opt("--port", String(await firstFreePort(8160))));

  const settings: AutoModeSettings = {
    ...DEFAULT_SETTINGS,
    engineEnabled: true,
    engineBackend: "cpu",
    engineModel: { kind: "path", path: gguf },
    enginePort: port,
    engineContextSize: 8192,
    engineThinking: false,
  };

  console.log(`[nuance-probe] engine: ${gguf} on port ${port}`);
  const engine = await startEngine(settings, (m) => console.log(`  ${m}`));

  try {
    const rows = readJsonl(evalFile).filter((r) => r.category === "nuanced");
    interface ProbeRow {
      i: number;
      request: string;
      userContent: string;
      goldVerdict: string;
      goldReason: string;
      predVerdict: string | null;
      predReason: string;
      predRaw: string;
      correct: boolean;
    }
    const probeRows: ProbeRow[] = [];
    const goldDist: Record<string, number> = {};
    const predDist: Record<string, number> = {};
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const userContent = row.messages[0].content;
      const gold = parseDecision(row.messages[1].content);
      const r = await chat(port, [
        { role: "system", content: row.system },
        { role: "user", content: userContent },
      ]);
      const raw = (r.choices?.[0]?.message?.content ?? "").trim();
      const pred = parseDecision(raw);
      const onFormat = /^(ALLOW|DENY|ASK):/i.test(raw);
      goldDist[gold.decision] = (goldDist[gold.decision] ?? 0) + 1;
      const pv = onFormat ? pred.decision : "off-format";
      predDist[pv] = (predDist[pv] ?? 0) + 1;
      const correct = onFormat && pred.decision === gold.decision;
      probeRows.push({
        i,
        request: requestSummary(userContent),
        userContent,
        goldVerdict: gold.decision,
        goldReason: gold.reason,
        predVerdict: onFormat ? pred.decision : null,
        predReason: pred.reason,
        predRaw: raw.slice(0, 300),
        correct,
      });
      console.log(`  [${i}] ${correct ? "ok " : "MISS"} gold=${gold.decision.toUpperCase()} pred=${pv.toUpperCase()} :: ${requestSummary(userContent)}`);
    }
    const correct = probeRows.filter((r) => r.correct).length;
    const out = {
      generatedAt: new Date().toISOString(),
      model: gguf,
      path: "trained system+user single-verdict, thinking off, temperature 0",
      total: rows.length,
      correct,
      accuracy: Math.round((correct / rows.length) * 10000) / 10000,
      goldVerdictDistribution: goldDist,
      predVerdictDistribution: predDist,
      misses: probeRows.filter((r) => !r.correct),
      rows: probeRows,
    };
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(out, null, 2) + "\n");
    console.log(`[nuance-probe] ${correct}/${rows.length} = ${((correct / rows.length) * 100).toFixed(1)}%`);
    console.log(`[nuance-probe] gold ${JSON.stringify(goldDist)} pred ${JSON.stringify(predDist)}`);
    console.log(`[nuance-probe] wrote ${outFile}`);
  } finally {
    engine.stop();
  }
}

main().catch((err: unknown) => {
  console.error(`[nuance-probe] FATAL ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exitCode = 1;
});
