import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyOps, lint, normalize, parseSystem, type Diagnostic, type NormalizedSystem, type Op, type SystemModel } from "@covise/core";
import { registry } from "@covise/blocks";
import { generate, writeFiles, type WriteReport } from "@covise/codegen";

export class ToolError extends Error {}

const REFUSED = new Set(["invalid-config", "invalid-id", "unknown-type", "incompatible-edge", "self-edge", "dangling-edge"]);

export interface DiagnosticOut {
  severity: Diagnostic["severity"];
  code: string;
  where: string;
  message: string;
  explain?: string;
}

/** The design in one project folder: system.yaml, edited the same way the designer edits it. */
export class Project {
  readonly file: string;

  constructor(readonly root: string) {
    this.file = join(root, "system.yaml");
  }

  text(): string {
    return existsSync(this.file) ? readFileSync(this.file, "utf8") : "";
  }

  model(): SystemModel {
    const parsed = parseSystem(this.text());
    if (!parsed.ok) throw new ToolError(`system.yaml does not parse: ${parsed.error}`);
    return parsed.model;
  }

  system(): NormalizedSystem {
    return normalize(this.model(), registry);
  }

  diagnostics(system = this.system()): DiagnosticOut[] {
    return lint(system).map((d) => ({
      severity: d.severity,
      code: d.code,
      where: where(system, d),
      message: d.message,
      ...(d.explain ? { explain: d.explain } : {}),
    }));
  }

  /**
   * Apply ops to the file as it is now (re-read every time: someone may be editing it in the
   * designer), keeping comments, and write it atomically.
   */
  edit(ops: Op[]): void {
    let next: string;
    const before = this.text();
    try {
      next = applyOps(before, ops);
    } catch (error) {
      throw new ToolError((error as Error).message);
    }
    // Refuse what the designer would refuse: a value out of range, an unknown type, a connection
    // that cannot exist. Missing pieces (a saga not yet connected to its database) are fine:
    // designs are built one step at a time, and the review reports them.
    const invalid = (text: string) => {
      const parsed = parseSystem(text);
      if (!parsed.ok) return [`system.yaml would not parse: ${parsed.error}`];
      return normalize(parsed.model, registry).diagnostics.filter((d) => REFUSED.has(d.code)).map((d) => d.message);
    };
    const was = new Set(before.trim() ? invalid(before) : []);
    const added = invalid(next).filter((m) => !was.has(m));
    if (added.length) throw new ToolError(`Not changed: ${added.join("; ")}`);
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, next);
    renameSync(tmp, this.file);
  }

  /** Writes a starting design, only where there is none yet: a design is never replaced. */
  start(text: string): void {
    const before = this.text();
    if (before.trim()) {
      const parsed = parseSystem(before);
      if (!parsed.ok || Object.keys(parsed.model.nodes).length) {
        throw new ToolError("This project already has a design: a starter would replace it. Start the challenge in an empty folder (a new --root), or remove every block first.");
      }
    }
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, this.file);
  }

  /** A free spot on the canvas, left to right then top to bottom, clear of every block. */
  freePosition(): { x: number; y: number } {
    const layout = this.model().layout ?? {};
    const taken = Object.values(layout);
    for (let row = 0; row < 50; row++) {
      for (let col = 0; col < 8; col++) {
        const p = { x: col * 376, y: row * 124 };
        if (taken.every((t) => Math.abs(t.x - p.x) >= 300 || Math.abs(t.y - p.y) >= 100)) return p;
      }
    }
    return { x: 0, y: (taken.length + 1) * 124 };
  }

  /**
   * The index of the connection from -> to. When there are several (two queues on one broker),
   * name picks the one whose queue or topic is name.
   */
  edgeIndex(from: string, to: string, name?: string): number {
    const system = this.system();
    let matches = system.edges.filter((e) => e.from === from && e.to === to);
    if (name !== undefined) matches = matches.filter((e) => "queue" in e.config ? e.config.queue === name : "topic" in e.config ? e.config.topic === name : false);
    if (!matches.length) throw new ToolError(`No connection from ${from} to ${to}${name ? ` for ${name}` : ""}.`);
    if (matches.length > 1) {
      const names = matches.map((e) => ("queue" in e.config ? e.config.queue : "topic" in e.config ? e.config.topic : `#${e.index}`)).join(", ");
      throw new ToolError(`${from} has ${matches.length} connections to ${to} (${names}). Pass name to pick one.`);
    }
    return matches[0]!.index;
  }

  async generate(force = false): Promise<{ ok: boolean; report?: WriteReport; diagnostics: DiagnosticOut[] }> {
    const result = generate(this.model(), registry);
    const system = this.system();
    if (!result.ok) return { ok: false, diagnostics: this.diagnostics(system) };
    const report = await writeFiles(this.root, result.files, { force });
    return { ok: true, report, diagnostics: this.diagnostics(system) };
  }
}

function where(system: NormalizedSystem, d: Diagnostic): string {
  if (d.target.kind === "node") return d.target.id;
  if (d.target.kind === "edge") {
    const index = d.target.index;
    const e = system.edges.find((x) => x.index === index);
    return e ? `${e.from} -> ${e.to}` : `connection #${index}`;
  }
  return "system";
}
