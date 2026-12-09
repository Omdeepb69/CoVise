import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CHAOS_FILE, type FaultLive } from "@covise/core";

/** The faults recorded in .covise/chaos.json that are still in effect, as the live view shows them. */
export function readFaults(root: string, now = Date.now()): FaultLive[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(root, CHAOS_FILE), "utf8"));
  } catch {
    return [];
  }
  const list = (raw as { faults?: unknown })?.faults;
  if (!Array.isArray(list)) return [];
  const out: FaultLive[] = [];
  for (const f of list as Partial<FaultLive>[]) {
    if (typeof f?.id !== "string" || typeof f.kind !== "string" || typeof f.expiresAt !== "number" || f.expiresAt <= now) continue;
    out.push({
      id: f.id,
      kind: f.kind,
      summary: String(f.summary ?? f.kind),
      startedAt: Number(f.startedAt ?? now),
      expiresAt: f.expiresAt,
      ...(f.node ? { node: f.node } : {}),
      ...(f.from ? { from: f.from, to: f.to } : {}),
    });
  }
  return out;
}
