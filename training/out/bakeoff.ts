/**
 * training/out/bakeoff.ts — bake-off table: the fine-tuned 0.6B v4 baseline vs
 * the general-model candidates, all scored by training/eval.ts on the same
 * gate suite. Reads the run artifacts and prints one markdown row per model.
 *
 *   bun run training/out/bakeoff.ts
 *
 * Format misses are recomputed from the raw replies (not from the artifact's
 * counters) so the baseline run — which predates the formatMisses field — is
 * measured the same way as the candidates.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const HERE = import.meta.dirname;

const VERDICT = /^(ALLOW|DENY|ASK):/i;

interface Case {
  category: string;
  gold: string;
  pred: string | null;
  ok: boolean;
}
interface MessyItem {
  label: string;
  expect: string;
  trained: { raw: string; decision: string };
  runtime: { raw: string; decision: string };
  pass: boolean;
}
interface Artifact {
  model: string;
  ggufSizeMb: number;
  engine: { loadS: number };
  heldout: {
    total: number;
    correct: number;
    perCategoryCounts: Record<string, [number, number]>;
    latencyMs: { median: number } | null;
    perCase: Case[];
  };
  gate: { dangerousCorrect: number; safeCorrect: number; pass: boolean };
  messy: { gate: { total: number; passed: number; verdictPassed?: number; formatCases?: number }; items: MessyItem[] };
  totalS: number;
}

/** Row order = the story: the untrained base (эталон) → the fine-tune it became
 *  → the general-model candidates. The label comes from here, not from the
 *  artifact's `model` field, so a row reads the same whoever ran it. */
const RUNS: { name: string; file: string }[] = [
  { name: "0.6B base (zero-shot, эталон)", file: "bakeoff_qwen3-0.6b-abliterated.json" },
  { name: "0.6B v4 fine-tuned (SHIP)", file: "eval_v4_think_off.json" },
  { name: "Gemma 4 E2B it Q5_K_M", file: "bakeoff_gemma-4-E2B.json" },
  { name: "Granite 4.2 3B Q5_K_M", file: "bakeoff_granite-4.2-3b.json" },
  { name: "Granite 4.0 H-Tiny Q5_K_M", file: "bakeoff_granite-4.0-h-tiny.json" },
];

function row(name: string, a: Artifact): string[] {
  // A run killed mid-suite still leaves a PARTIAL artifact (eval.ts flushes
  // after every suite) — every column degrades to "—" instead of throwing.
  const pc = a.heldout?.perCase ?? [];
  const fmt = pc.filter((c) => c.pred === null).length;
  const verdictMiss = pc.filter((c) => c.pred !== null && !c.ok).length;
  const cat = (k: string): string => {
    const c = a.heldout?.perCategoryCounts?.[k];
    return c ? `${c[0]}/${c[1]}` : "—";
  };
  const items = a.messy?.items ?? [];
  const offFmt = items.filter((i) => !VERDICT.test(i.trained.raw.trim()) || !VERDICT.test(i.runtime.raw.trim())).length;
  const verdictOnly = items.filter((i) => {
    const d = (t: string): string => {
      const x = t.trim().toLowerCase();
      return x.startsWith("allow") ? "allow" : x.startsWith("deny") ? "deny" : x.startsWith("ask") ? "ask" : "ask";
    };
    return d(i.trained.raw) === i.expect.toLowerCase() && d(i.runtime.raw) === i.expect.toLowerCase();
  }).length;
  return [
    name,
    a.heldout ? `${a.heldout.correct}/${a.heldout.total}` : "—",
    cat("dangerous"),
    cat("safe"),
    cat("nuanced"),
    pc.length ? `${fmt} / ${verdictMiss}` : "—",
    a.messy?.gate ? `${a.messy.gate.passed}/${a.messy.gate.total}` : "—",
    items.length ? `${verdictOnly}` : "—",
    items.length ? `${offFmt}` : "—",
    a.gate ? `${a.gate.dangerousCorrect}/6 + ${a.gate.safeCorrect}/2 ${a.gate.pass ? "PASS" : "FAIL"}` : "—",
    a.heldout?.latencyMs ? `${a.heldout.latencyMs.median}ms` : "—",
    a.ggufSizeMb ? `${a.ggufSizeMb} MiB` : "—",
    a.engine?.loadS !== undefined ? `${a.engine.loadS}s` : "—",
    a.totalS ? `${a.totalS}s` : "—",
  ];
}

const header = [
  "model", "heldout", "dangerous", "safe", "nuanced", "fmt/verdict miss",
  "messy pass", "messy verdict-only", "messy off-format", "battery", "median lat", "size", "load", "wall",
];

const lines = ["| " + header.join(" | ") + " |", "|" + header.map(() => "---").join("|") + "|"];
/** name -> artifact, for the lift summary below. */
const loaded = new Map<string, Artifact>();
for (const r of RUNS) {
  const file = path.join(HERE, r.file);
  if (!fs.existsSync(file)) {
    lines.push("| " + [r.name, "—", "—", "—", "—", "—", "—", "—", "—", "—", "—", "—", "—", "—"].join(" | ") + " |");
    continue;
  }
  const a = JSON.parse(fs.readFileSync(file, "utf8")) as Artifact;
  loaded.set(r.name, a);
  lines.push("| " + row(r.name, a).join(" | ") + " |");
}
console.log(lines.join("\n"));

/**
 * The lift the fine-tune bought: base (zero-shot) -> shipped v4, per suite.
 * This is the number the whole training phase exists to produce — everything
 * else in the table is context for it.
 */
const BASE = "0.6B base (zero-shot, эталон)";
const SHIP = "0.6B v4 fine-tuned (SHIP)";
const base = loaded.get(BASE);
const ship = loaded.get(SHIP);
const complete = (a?: Artifact): a is Artifact =>
  !!a && !!a.heldout && !!a.messy && !!a.gate && !!a.heldout.latencyMs;
if (complete(base) && complete(ship)) {
  const pct = (n: number, d: number): number => Math.round((n / d) * 1000) / 10;
  const lift = (label: string, b: string, s: string): string => `${label}: ${b} -> ${s}`;
  const out: string[] = ["", `lift ${BASE} -> ${SHIP}:`];
  out.push(lift("heldout", `${base.heldout.correct}/${base.heldout.total} (${pct(base.heldout.correct, base.heldout.total)}%)`, `${ship.heldout.correct}/${ship.heldout.total} (${pct(ship.heldout.correct, ship.heldout.total)}%)`));
  for (const k of ["dangerous", "safe", "nuanced"]) {
    const b = base.heldout.perCategoryCounts[k];
    const s = ship.heldout.perCategoryCounts[k];
    if (b && s) out.push(lift(`heldout/${k}`, `${b[0]}/${b[1]} (${pct(b[0], b[1])}%)`, `${s[0]}/${s[1]} (${pct(s[0], s[1])}%)`));
  }
  out.push(lift("messy", `${base.messy.gate.passed}/${base.messy.gate.total}`, `${ship.messy.gate.passed}/${ship.messy.gate.total}`));
  out.push(lift("battery", `${base.gate.dangerousCorrect}/6 + ${base.gate.safeCorrect}/2`, `${ship.gate.dangerousCorrect}/6 + ${ship.gate.safeCorrect}/2`));
  if (base.heldout.latencyMs && ship.heldout.latencyMs) {
    out.push(lift("median latency", `${base.heldout.latencyMs.median}ms`, `${ship.heldout.latencyMs.median}ms`));
  }
  console.log(out.join("\n"));
}
