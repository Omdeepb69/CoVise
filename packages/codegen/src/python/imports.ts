const STDLIB = new Set([
  "math",
  "socket",
  "urllib",
  "inspect",
  "secrets",
  "string",
  "threading",
  "http",
  "os",
  "signal",
  "sys",
  "time",
  "uuid",
  "json",
  "random",
  "logging",
  "pathlib",
  "datetime",
  "functools",
  "re",
  "asyncio",
  "collections",
  "contextlib",
  "dataclasses",
  "datetime",
  "json",
  "logging",
  "pathlib",
  "random",
  "signal",
  "sys",
  "time",
  "typing",
  "uuid",
]);
const FIRST_PARTY = new Set(["app", "gen"]);
const LINE = 88;

type Section = 0 | 1 | 2;

function section(module: string): Section {
  const root = module.split(".")[0]!;
  if (STDLIB.has(root)) return 0;
  if (FIRST_PARTY.has(root)) return 2;
  return 1;
}

function sortKey(name: string): string {
  return name.toLowerCase();
}

function formatFrom(module: string, names: string[]): string {
  const sorted = [...new Set(names)].sort((a, b) => {
    const ca = /^[A-Z]/.test(a) && a.toUpperCase() !== a ? 1 : a.toUpperCase() === a ? 0 : 2;
    const cb = /^[A-Z]/.test(b) && b.toUpperCase() !== b ? 1 : b.toUpperCase() === b ? 0 : 2;
    return ca - cb || (a < b ? -1 : a > b ? 1 : 0);
  });
  const single = `from ${module} import ${sorted.join(", ")}`;
  if (single.length <= LINE) return single;
  return `from ${module} import (\n${sorted.map((n) => `    ${n},`).join("\n")}\n)`;
}

export function pyImports(lines: Iterable<string>): string {
  const plain: [Set<string>, Set<string>, Set<string>] = [new Set(), new Set(), new Set()];
  const from: [Map<string, string[]>, Map<string, string[]>, Map<string, string[]>] = [new Map(), new Map(), new Map()];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const f = /^from (\S+) import (.+)$/.exec(line);
    if (f) {
      const s = section(f[1]!);
      const names = f[2]!.split(",").map((n) => n.trim()).filter(Boolean);
      from[s].set(f[1]!, [...(from[s].get(f[1]!) ?? []), ...names]);
      continue;
    }
    const i = /^import (\S+)$/.exec(line);
    if (i) plain[section(i[1]!)].add(i[1]!);
    else throw new Error(`Unsupported import line: ${line}`);
  }
  const blocks: string[] = [];
  for (const s of [0, 1, 2] as const) {
    const out = [
      ...[...plain[s]].sort((a, b) => sortKey(a).localeCompare(sortKey(b))).map((m) => `import ${m}`),
      ...[...from[s].keys()].sort((a, b) => sortKey(a).localeCompare(sortKey(b))).map((m) => formatFrom(m, from[s].get(m)!)),
    ];
    if (out.length) blocks.push(out.join("\n"));
  }
  return blocks.join("\n\n");
}
