import type { LoadReport } from "./node/session.js";
import { formatEstimate } from "./capacity.js";

const ms = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`);
const pct = (x: number) => `${(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`;

/** A load test or benchmark result as text: verdict first, then the steps, then the evidence. */
export function formatReport(r: LoadReport): string {
  const lines: string[] = [];
  const mix = r.requests.map((q) => (r.requests.length > 1 && q.weight !== 1 ? `${q.name} ×${q.weight}` : q.name)).join(", ");
  if (r.kind === "benchmark") {
    const head: Record<LoadReport["outcome"], string> = {
      "found-limit": `Sustained about ${r.sustained} requests per second within p95 ≤ ${r.settings.limits.p95Ms} ms and ≤ ${pct(r.settings.limits.errorRate)} errors.`,
      "reached-max": `Sustained ${r.sustained} requests per second, the most asked for (${r.settings.max}): the limit is higher.`,
      "generator-limited": `Sustained at least ${r.sustained} requests per second. Above that the load generator itself ran out of capacity on this machine, so the system's limit is unknown.`,
      "failed-at-start": `Did not sustain even the first step (${r.settings.start} requests per second).`,
      cancelled: `Stopped before the end. Best sustained so far: ${r.sustained} requests per second.`,
      completed: "",
    };
    lines.push(head[r.outcome]);
  } else {
    const s = r.steps[0];
    lines.push(
      r.outcome === "cancelled"
        ? "Load test stopped before the end."
        : `${s?.rate} requests per second for ${s?.result.measureSeconds} s: ${s?.verdict.ok ? "held within the limits" : "did not hold"}.`,
    );
  }
  if (r.stoppedBy) lines.push(r.stoppedBy);
  if (r.kind === "benchmark" && r.estimate?.capacity !== undefined && r.agrees !== undefined) {
    lines.push(
      r.agrees
        ? `The design predicted about ${r.estimate.capacity}: the measurement agrees (within 30%).`
        : `The design predicted about ${r.estimate.capacity}, but ${r.sustained} was measured: something the estimate does not model is the limit (see below).`,
    );
  }
  if (r.breaking) lines.push(`${r.kind === "benchmark" ? `At ${r.breaking.rate} requests per second` : "What went wrong"}: ${r.breaking.why.join("; ")}.`);
  if (r.previous) {
    const delta = r.previous.sustained ? Math.round(((r.sustained - r.previous.sustained) / r.previous.sustained) * 100) : 0;
    lines.push(
      `Last benchmark of this mix (${r.previous.at.slice(0, 16).replace("T", " ")}${r.previous.sameDesign ? ", same design" : ", before the design changed"}): ${r.previous.sustained} requests per second${r.previous.sustained ? ` (${delta >= 0 ? "+" : ""}${delta}%)` : ""}.`,
    );
  }
  if (r.bottleneck) {
    lines.push("", "What the live view showed:");
    const findings = r.bottleneck.findings.slice(0, 5);
    if (!findings.includes(r.bottleneck.verdict)) lines.push(`  ${r.bottleneck.verdict}`);
    for (const f of findings) lines.push(`  - ${f}`);
  }
  if (r.breaking?.resources) {
    const busy = Object.entries(r.breaking.resources).sort((a, b) => b[1].cpu - a[1].cpu).slice(0, 5);
    lines.push("", "CPU and memory at that point (100% = one core):");
    for (const [node, x] of busy) lines.push(`  ${node}: ${x.cpu}% CPU, ${x.memoryMb} MB${x.containers > 1 ? ` over ${x.containers} containers` : ""}`);
  }
  lines.push("", `Steps (to ${r.target}: ${mix}):`);
  lines.push("  asked/s  done/s   p50      p95      p99      errors  ");
  for (const s of r.steps) {
    const x = s.result;
    lines.push(
      `  ${String(s.rate).padEnd(8)} ${x.achieved.toFixed(0).padEnd(8)} ${ms(x.p50).padEnd(8)} ${ms(x.p95).padEnd(8)} ${ms(x.p99).padEnd(8)} ${pct(x.errorRate).padEnd(7)} ${s.verdict.ok ? "ok" : s.verdict.reasons.join(", ")}`,
    );
  }
  if (r.skipped.length) {
    lines.push("", "Left out of the mix (describe them in load.yaml to include them):");
    for (const s of r.skipped) lines.push(`  ${s.name}: ${s.reason}`);
  }
  if (r.estimate) lines.push("", r.kind === "benchmark" ? "The prediction, from route times at the first step:" : "Capacity estimate, from route times at this light load:", formatEstimate(r.estimate));
  lines.push("", r.caveat);
  return lines.join("\n");
}
