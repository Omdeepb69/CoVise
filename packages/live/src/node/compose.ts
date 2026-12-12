import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** KEY=value lines of the project's .env, the file docker compose reads for \${KEY} in the compose file. */
export function readDotenv(root: string): Map<string, string> {
  const dotenv = new Map<string, string>();
  try {
    for (const line of readFileSync(join(root, ".env"), "utf8").split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (m) dotenv.set(m[1]!, m[2]!.replace(/^(['"])(.*)\1$/, "$2"));
    }
  } catch {
    // no .env: only the environment counts
  }
  return dotenv;
}

/**
 * Secrets the compose file requires (\${KEY:?message}, used for real third-party API keys) that
 * are set neither in the environment nor in the project's .env file.
 */
export function missingSecrets(root: string, env: NodeJS.ProcessEnv = process.env): { name: string; message: string }[] {
  let compose = "";
  try {
    compose = readFileSync(join(root, "docker-compose.yml"), "utf8");
  } catch {
    return [];
  }
  const dotenv = readDotenv(root);
  const missing = new Map<string, string>();
  for (const m of compose.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*):\?([^}]*)\}/g)) {
    const name = m[1]!;
    if (!env[name] && !dotenv.get(name)) missing.set(name, m[2]!);
  }
  return [...missing].map(([name, message]) => ({ name, message }));
}

/** Placeholders for commands that never use the secrets (ps, down), so a missing key cannot block stopping. */
export function secretPlaceholders(root: string): Record<string, string> {
  return Object.fromEntries(missingSecrets(root).map((s) => [s.name, "not-needed-to-stop"]));
}

export interface ComposeResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run `docker compose <args>` in root. Output is always captured, never inherited: a parent
 * that speaks a protocol on its own stdout (an MCP server) must not see a child's output there.
 */
export function compose(
  root: string,
  args: string[],
  options: { env?: Record<string, string>; onOutput?: (chunk: string) => void } = {},
): Promise<ComposeResult> {
  return new Promise((resolve) => {
    const child = spawn("docker", ["compose", ...args], { cwd: root, env: { ...process.env, ...options.env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      options.onOutput?.(chunk.toString());
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      options.onOutput?.(chunk.toString());
    });
    child.on("error", (error) => resolve({ code: -1, stdout, stderr: `${stderr}Could not start docker: ${error.message}` }));
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}
