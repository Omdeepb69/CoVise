import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CHAOS_FILE, normalize, parseSystem } from "@covise/core";
import { registry } from "@covise/blocks";
import { readFaults, LiveStore } from "@covise/live";
import { ChaosError, netemArgs, netemScript, readChaosState, updateChaosState, validateFault, type Fault } from "../src/index.js";
import { spawn } from "node:child_process";

const parsed = parseSystem(readFileSync(join(import.meta.dirname, "../../../e2e/fixtures/shop.yaml"), "utf8"));
if (!parsed.ok) throw new Error(parsed.error);
const system = normalize(parsed.model, registry);

const active = (p: Partial<Fault>): Fault => ({ id: "f1", kind: "pause", summary: "x", startedAt: 0, expiresAt: Date.now() + 60_000, containers: [], by: 1, ...p });

describe("fault requests", () => {
  it("accepts block and connection faults with defaults and summaries", () => {
    expect(validateFault(system, { kind: "pause", block: "db" })).toMatchObject({ node: "db", seconds: 60, summary: "db: paused (takes connections, answers nothing)" });
    expect(validateFault(system, { kind: "crash", block: "api" }).seconds).toBe(10);
    expect(validateFault(system, { kind: "latency", from: "api", to: "db", ms: 200, jitterMs: 20, seconds: 30 })).toMatchObject({ from: "api", to: "db", ms: 200, jitterMs: 20, seconds: 30, summary: "api → db: +200 ms latency (±20 ms)" });
    expect(validateFault(system, { kind: "loss", from: "api", to: "cache", percent: 100 }).summary).toBe("api → cache: 100% of packets lost");
    // A mock third party runs here: fair game.
    expect(validateFault(system, { kind: "stop", block: "llm" }).node).toBe("llm");
  });

  it("refuses what is not on the diagram, out of bounds, real third parties and clashes", () => {
    const refuse = (r: Parameters<typeof validateFault>[1], re: RegExp, act: Fault[] = []) => {
      expect(() => validateFault(system, r, act)).toThrow(ChaosError);
      expect(() => validateFault(system, r, act)).toThrow(re);
    };
    refuse({ kind: "pause", block: "nope" }, /no block "nope"/);
    refuse({ kind: "pause" }, /Name the block/);
    refuse({ kind: "latency", from: "db", to: "api", ms: 10 }, /no connection from db to api/);
    refuse({ kind: "latency", from: "api", to: "db", ms: 60_000 }, /ms must be between 1 and 5000/);
    refuse({ kind: "latency", from: "api", to: "db", ms: 100, jitterMs: 200 }, /jitter_ms must be between 0 and 100/);
    refuse({ kind: "loss", from: "api", to: "db", percent: 0 }, /percent must be between 1 and 100/);
    refuse({ kind: "pause", block: "db", seconds: 3600 }, /seconds must be between 5 and 600/);
    refuse({ kind: "stop", block: "partner" }, /real third party/);
    refuse({ kind: "latency", from: "api", to: "partner", ms: 100 }, /real third party/);
    refuse({ kind: "explode" as never, block: "db" }, /Unknown fault/);
    refuse({ kind: "stop", block: "db" }, /db already has a fault/, [active({ node: "db" })]);
    refuse({ kind: "loss", from: "api", to: "cache", percent: 5 }, /api already has a network fault/, [active({ kind: "latency", from: "api", to: "db" })]);
    // Different block, or a block fault on the caller: allowed.
    expect(validateFault(system, { kind: "stop", block: "cache" }, [active({ node: "db" })]).node).toBe("cache");
  });
});

describe("network rule", () => {
  it("delays or drops only packets to the target's addresses, and removes itself", () => {
    expect(netemArgs({ kind: "latency", ms: 200, jitterMs: 0 })).toBe("delay 200ms");
    expect(netemArgs({ kind: "latency", ms: 200, jitterMs: 20 })).toBe("delay 200ms 20ms distribution normal");
    expect(netemArgs({ kind: "loss", percent: 30 })).toBe("loss 30%");
    const s = netemScript("delay 200ms", ["172.22.0.4", "172.22.0.9"], 30);
    expect(s).toContain("ip route get 172.22.0.4");
    expect(s).toContain("u32 match ip dst 172.22.0.4/32 flowid 1:4");
    expect(s).toContain("u32 match ip dst 172.22.0.9/32 flowid 1:4");
    expect(s).toContain("netem delay 200ms");
    expect(s.trim().split("\n").slice(-3)).toEqual(['echo "covise-applied $DEV"', "sleep 30", 'tc qdisc del dev "$DEV" root']);
    expect(() => netemScript("delay 1ms", ["1.2.3.4; rm -rf /"], 5)).toThrow(/Not an IPv4/);
    expect(() => netemScript("delay 1ms", [], 5)).toThrow(/no running containers/);
  });
});

describe("the live view of faults", () => {
  it("reads faults in effect, announces start and end, and maps connections to edges", () => {
    const root = mkdtempSync(join(tmpdir(), "covise-chaos-"));
    try {
      const now = Date.now();
      mkdirSync(join(root, ".covise"));
      writeFileSync(
        join(root, CHAOS_FILE),
        JSON.stringify({
          faults: [
            { id: "a", kind: "latency", from: "api", to: "db", summary: "api → db: +200 ms latency", startedAt: now, expiresAt: now + 30_000, containers: ["c"], by: 1 },
            { id: "b", kind: "pause", node: "cache", summary: "cache: paused", startedAt: now - 90_000, expiresAt: now - 30_000, containers: ["c"], by: 1 },
          ],
        }),
      );
      const faults = readFaults(root, now);
      expect(faults.map((f) => f.id)).toEqual(["a"]);
      const store = new LiveStore();
      store.setSystem(system);
      store.setFaults(faults, now);
      const snap = store.snapshot(now);
      const edge = system.edges.find((e) => e.from === "api" && e.to === "db")!;
      expect(snap.faults?.[0]).toMatchObject({ id: "a", edge: `e${edge.index}` });
      store.setFaults([], now + 1000);
      expect(store.snapshot(now + 1000).faults).toBeUndefined();
      const feed = store.drainEvents().map((e) => e.message);
      expect(feed).toEqual(["Fault injected: api → db: +200 ms latency, for 30 s.", "Fault over: api → db: +200 ms latency."]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the fault record", () => {
  it("loses no write when several tools change it at once", async () => {
    const run = async (mode: "locked" | "unlocked") => {
      const root = mkdtempSync(join(tmpdir(), "covise-chaos-lock-"));
      mkdirSync(join(root, ".covise"));
      try {
        const writer = join(import.meta.dirname, "writer.ts");
        const start = String(Date.now() + 3000);
        const children = Array.from({ length: 8 }, (_, i) =>
          new Promise<number>((done) => spawn(process.execPath, ["--import", "tsx", writer, root, `w${i}`, "50", start, mode], { stdio: "inherit" }).on("close", (c) => done(c ?? -1))),
        );
        expect(await Promise.all(children)).toEqual(Array(8).fill(0));
        return new Set(readChaosState(root).map((f) => f.id)).size;
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    // Without the lock, overlapping writers lose records; with it, none is lost.
    expect(await run("unlocked")).toBeLessThan(400);
    expect(await run("locked")).toBe(400);
  }, 60_000);

  it("takes over a lock whose holder died", () => {
    const root = mkdtempSync(join(tmpdir(), "covise-chaos-lock-"));
    try {
      mkdirSync(join(root, ".covise"));
      // A pid that is not running.
      writeFileSync(join(root, `${CHAOS_FILE}.lock`), "999999");
      updateChaosState(root, () => ({ faults: [], result: undefined }));
      expect(readChaosState(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
