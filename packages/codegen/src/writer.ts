import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { GeneratedFile } from "./types.js";

export const MANIFEST_PATH = ".covise/manifest.json";

interface Manifest {
  version: 1;
  /** Covise-owned files and the hash of what was last written. */
  files: Record<string, string>;
  /** User-owned files Covise created once. If one disappears while its folder remains, the user deleted it: leave it deleted. */
  scaffolded?: string[];
}

export interface WriteReport {
  written: string[];
  unchanged: string[];
  created: string[];
  appended: string[];
  kept: string[];
  /** User-owned files the user deleted; not recreated. */
  declined: string[];
  removed: string[];
  conflicts: { path: string; reason: string }[];
}

const hash = (content: string) => createHash("sha256").update(content).digest("hex");

async function readManifest(root: string): Promise<Manifest> {
  try {
    const parsed = JSON.parse(await readFile(join(root, MANIFEST_PATH), "utf8")) as Manifest;
    if (parsed.version === 1 && parsed.files && typeof parsed.files === "object") return parsed;
  } catch {
    return { version: 1, files: {} };
  }
  return { version: 1, files: {} };
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

function safeJoin(root: string, path: string): string {
  const full = resolve(root, path);
  const rel = relative(root, full);
  if (rel.startsWith("..") || rel.includes(`..${sep}`)) throw new Error(`Refusing to write outside the project: ${path}`);
  return full;
}

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

const isMigration = (path: string) => /(^|\/)migrations\/versions\/[^/]+\.py$/.test(path);
const hasMigrations = (dir: string) => existsSync(dir) && readdirSync(dir).some((f) => f.endsWith(".py") && f !== "__init__.py");

export async function writeFiles(root: string, files: GeneratedFile[], options: { force?: boolean } = {}): Promise<WriteReport> {
  const manifest = await readManifest(root);
  const next: Manifest = { version: 1, files: {} };
  const report: WriteReport = { written: [], unchanged: [], created: [], appended: [], kept: [], declined: [], removed: [], conflicts: [] };
  const scaffoldedBefore = new Set(manifest.scaffolded ?? []);
  const scaffolded = new Set<string>();
  const produced = new Set<string>();

  for (const file of files) {
    const full = safeJoin(root, file.path);
    produced.add(file.path);
    const current = await readIfExists(full);

    if (file.owner === "scaffold") {
      scaffolded.add(file.path);
      if (current === undefined) {
        if (scaffoldedBefore.has(file.path) && existsSync(dirname(full))) {
          report.declined.push(file.path);
          continue;
        }
        // A first migration only starts an empty history: next to existing migrations it would be a
        // second root revision, and Alembic would refuse to upgrade. This holds without the manifest
        // too (a copied project, a deleted .covise/).
        if (isMigration(file.path) && hasMigrations(dirname(full))) {
          report.declined.push(file.path);
          continue;
        }
        await put(full, file.content);
        report.created.push(file.path);
        continue;
      }
      const missing = (file.appendIfMissing ?? []).filter((a) => !current.includes(a.marker));
      if (missing.length) {
        const base = current.endsWith("\n") ? current : `${current}\n`;
        await put(full, base + missing.map((m) => m.text).join(""));
        report.appended.push(file.path);
      } else report.kept.push(file.path);
      continue;
    }

    const recorded = manifest.files[file.path];
    const newHash = hash(file.content);
    if (current !== undefined && current === file.content) {
      next.files[file.path] = newHash;
      report.unchanged.push(file.path);
      continue;
    }
    if (current !== undefined && !options.force) {
      const currentHash = hash(current);
      if (recorded === undefined) {
        report.conflicts.push({ path: file.path, reason: "exists but was not created by Covise" });
        continue;
      }
      if (recorded !== currentHash) {
        next.files[file.path] = recorded;
        report.conflicts.push({ path: file.path, reason: "was edited by hand since the last generate" });
        continue;
      }
    }
    await put(full, file.content);
    next.files[file.path] = newHash;
    report.written.push(file.path);
  }

  for (const [path, recorded] of Object.entries(manifest.files)) {
    if (produced.has(path)) continue;
    const full = safeJoin(root, path);
    const current = await readIfExists(full);
    if (current === undefined) continue;
    if (hash(current) === recorded || options.force) {
      await rm(full);
      report.removed.push(path);
    } else {
      next.files[path] = recorded;
      report.conflicts.push({ path, reason: "is no longer generated but was edited by hand, so it was kept" });
    }
  }

  const out: Manifest = { version: 1, files: Object.fromEntries(Object.entries(next.files).sort()), scaffolded: [...scaffolded].sort() };
  await put(join(root, MANIFEST_PATH), `${JSON.stringify(out, null, 2)}\n`);
  return report;
}

export function hasManifest(root: string): boolean {
  return existsSync(join(root, MANIFEST_PATH));
}
