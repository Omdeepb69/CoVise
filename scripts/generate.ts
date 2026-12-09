import { readFile } from "node:fs/promises";
import { parseSystem } from "@covise/core";
import { registry } from "@covise/blocks";
import { generate, writeFiles } from "@covise/codegen";

const [fixture, out] = process.argv.slice(2);
if (!fixture || !out) {
  console.error("usage: tsx scripts/generate.ts <system.yaml> <outDir>");
  process.exit(2);
}
const parsed = parseSystem(await readFile(fixture, "utf8"));
if (!parsed.ok) throw new Error(parsed.error);
const result = generate(parsed.model, registry);
for (const d of result.diagnostics) console.log(`[${d.severity}] ${d.code}: ${d.message}`);
if (!result.ok) process.exit(1);
const report = await writeFiles(out, result.files);
console.log(JSON.stringify(report, null, 1));
