import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FACTS_VERSION, type Facts } from "./facts.js";

/** The libcst version the analyzer is tested with. */
export const LIBCST_VERSION = "1.8.6";

declare const __COVISE_ANALYZER__: string | undefined;

/** analyzer.py: inlined by esbuild in the bundles, read next to this file otherwise. */
function analyzerSource(): string {
  if (typeof __COVISE_ANALYZER__ === "string") return __COVISE_ANALYZER__;
  return readFileSync(new URL("./analyzer.py", import.meta.url), "utf8");
}

let scriptPath: string | undefined;
function script(): string {
  if (scriptPath && existsSync(scriptPath)) return scriptPath;
  const source = analyzerSource();
  const dir = join(tmpdir(), "covise-analyzer");
  mkdirSync(dir, { recursive: true });
  scriptPath = join(dir, `analyzer-${createHash("sha256").update(source).digest("hex").slice(0, 12)}.py`);
  if (!existsSync(scriptPath)) writeFileSync(scriptPath, source);
  return scriptPath;
}

interface Exec {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function exec(command: string, args: string[], input: string | undefined, timeoutMs: number, env: NodeJS.ProcessEnv = process.env): Promise<Exec> {
  return new Promise((resolve) => {
    // A neutral working directory: uv and Python must not pick up the user's project config.
    const child = spawn(command, args, { cwd: tmpdir(), env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: e.message, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, timedOut });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input ?? "");
  });
}

export interface Runner {
  /** How Python is started, for messages: "uv (libcst 1.8.6)". */
  label: string;
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

/**
 * How to run the analyzer, in order: COVISE_PYTHON (a Python with libcst), uv (fetches libcst
 * into its own cache, never into the user's environment), a python3 that already has libcst.
 * Never pip-installs anything.
 */
export async function findRunner(env: NodeJS.ProcessEnv = process.env): Promise<Runner | { unavailable: string }> {
  if (env.COVISE_PYTHON) return { label: `COVISE_PYTHON (${env.COVISE_PYTHON})`, command: env.COVISE_PYTHON, args: ["-I"] };
  const uv = await exec("uv", ["--version"], undefined, 10_000, env);
  if (uv.code === 0) {
    return {
      label: `uv (libcst ${LIBCST_VERSION})`,
      command: "uv",
      args: ["run", "--isolated", "--no-project", "--no-config", "--quiet", "--with", `libcst==${LIBCST_VERSION}`, "python", "-I"],
      env: { ...env, UV_NO_CONFIG: "1" },
    };
  }
  for (const python of ["python3", "python"]) {
    const probe = await exec(python, ["-I", "-c", "import libcst"], undefined, 10_000, env);
    if (probe.code === 0) return { label: `${python} with libcst`, command: python, args: ["-I"] };
  }
  return { unavailable: "Code analysis needs uv (https://docs.astral.sh/uv/) or a Python with libcst. Install uv, or set COVISE_PYTHON." };
}

export class AnalyzerError extends Error {}

/** Run analyzer.py over the given service folders. The first run through uv downloads libcst. */
export async function runAnalyzer(
  root: string,
  services: { id: string; dir: string }[],
  runner: Runner,
  timeoutMs = 120_000,
): Promise<Facts> {
  const result = await exec(runner.command, [...runner.args, script()], JSON.stringify({ root: resolve(root), services }), timeoutMs, runner.env);
  if (result.timedOut) throw new AnalyzerError(`code analysis took longer than ${Math.round(timeoutMs / 1000)}s`);
  if (result.code !== 0) throw new AnalyzerError(`code analysis failed (${runner.label}): ${result.stderr.trim().split("\n").slice(-3).join(" ")}`);
  let facts: Facts;
  try {
    facts = JSON.parse(result.stdout) as Facts;
  } catch {
    throw new AnalyzerError(`code analysis printed something that is not JSON: ${result.stdout.slice(0, 200)}`);
  }
  if (facts.version !== FACTS_VERSION) throw new AnalyzerError(`analyzer version ${facts.version}, expected ${FACTS_VERSION}`);
  return facts;
}
