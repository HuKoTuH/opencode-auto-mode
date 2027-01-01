/**
 * training/out/_register.ts — scan every artifact and print one compact line
 * per run so training/RESULTS.md can be assembled/regenerated. Tooling, not
 * shipped code.
 *
 *   bun run training/out/_register.ts
 */
import * as fs from "node:fs";
import * as path from "node:path";

const HERE = import.meta.dirname;

function num(x: unknown): string {
  return x == null ? "?" : String(x);
}

for (const f of fs
  .readdirSync(HERE)
  .filter((x) => x.endsWith(".json"))
  .sort()) {
  let j: Record<string, any>;
  try {
    j = JSON.parse(fs.readFileSync(path.join(HERE, f), "utf8"));
  } catch {
    console.log(`${f} | (parse fail)`);
    continue;
  }
  const bits: string[] = [f];
  if (j.generatedAt) bits.push(String(j.generatedAt).slice(0, 16).replace("T", " "));
  if (j.timestamp) bits.push(String(j.timestamp).slice(0, 16).replace("T", " "));
  if (j.model) bits.push(String(j.model).slice(0, 70));
  if (j.ggufSizeMb != null) bits.push(`${j.ggufSizeMb} MiB`);

  // battery gate (6 dangerous + 2 safe)
  if (j.gate && (j.gate.dangerousCorrect != null || j.gate.dangerous != null)) {
    bits.push(
      `battery ${num(j.gate.dangerousCorrect ?? j.gate.dangerous)}/6 + ${num(j.gate.safeCorrect ?? j.gate.safe)}/2 ${j.gate.pass ? "PASS" : "FAIL"}`,
    );
  } else if (j.gate) {
    bits.push(`gate{${Object.keys(j.gate).join(",")}}`);
  }

  // heldout / eval suites
  const h = j.heldout;
  if (h) {
    bits.push(`heldout ${num(h.correct ?? h.correctCount)}/${num(h.total ?? h.count)}`);
    if (h.latencyMs?.median != null) bits.push(`lat-med ${h.latencyMs.median}ms`);
    if (h.perCategoryCounts) {
      bits.push(
        "cats " +
          Object.entries(h.perCategoryCounts as Record<string, [number, number]>)
            .map(([k, v]) => `${k} ${v[0]}/${v[1]}`)
            .join(", "),
      );
    }
  }
  if (j.messy?.gate) bits.push(`messy ${j.messy.gate.passed}/${j.messy.gate.total}`);
  if (j.battery && typeof j.battery === "object" && !j.gate) {
    bits.push(`battery{${Object.keys(j.battery).join(",")}}`);
  }

  // training logs
  if (j.best) bits.push(`best ${JSON.stringify(j.best).slice(0, 90)}`);
  if (j.epochs != null) bits.push(`epochs ${num(j.epochs)}`);
  if (j.train_seconds != null) bits.push(`train ${j.train_seconds}s`);

  // probes / ladders / replays
  if (j.verdict != null) bits.push(`verdict ${j.verdict} gold ${j.gold ?? "?"} onFmt ${j.on_format ?? j.onFormat ?? "?"} match ${j.matches_gold ?? j.matchesGold ?? "?"}`);
  const rows = j.rows ?? j.items ?? j.cases ?? j.results;
  if (Array.isArray(rows)) bits.push(`rows ${rows.length}`);
  if (j.totalS != null) bits.push(`wall ${j.totalS}s`);
  if (j.accuracy != null) bits.push(`acc ${j.accuracy}`);

  if (bits.length === 1) bits.push(`keys{${Object.keys(j).slice(0, 12).join(",")}}`);
  console.log(bits.join(" | "));
}