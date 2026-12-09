import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const base = process.env.TMPDIR ?? "/tmp";
const work = mkdtempSync(join(base, "covise-vscode-"));
const workspace = join(work, "workspace");
cpSync(resolve("../../e2e/fixtures/shop.yaml"), join(workspace, "system.yaml"), { recursive: true });
const report = join(work, "report.txt");
const binary = process.env.VSCODE_BINARY ?? "/usr/share/code/code";
const result = spawnSync(
  binary,
  [
    "--new-window",
    "--disable-extensions",
    "--disable-workspace-trust",
    "--skip-welcome",
    "--skip-release-notes",
    `--user-data-dir=${join(work, "user")}`,
    `--extensions-dir=${join(work, "exts")}`,
    `--extensionDevelopmentPath=${resolve(".")}`,
    `--extensionTestsPath=${resolve("test/suite.cjs")}`,
    workspace,
  ],
  // The fixture's real-mode third party reads its key from the environment, as a user's .env would provide it.
  { env: { COVISE_E2E_PARTNER_KEY: "e2e-partner-key", ...process.env, COVISE_TEST_REPORT: report }, encoding: "utf8", timeout: process.env.COVISE_TEST_RUN === "1" ? 900000 : 180000 },
);
let text = "";
try {
  text = readFileSync(report, "utf8");
} catch {
  text = `no report written\n${result.stdout}\n${result.stderr}`;
}
// Closing VS Code (deactivate) must take back the faults it injected: the suite left one in place.
const close = `${report}.close.json`;
try {
  if (existsSync(close)) {
    const { container } = JSON.parse(readFileSync(close, "utf8"));
    const state = spawnSync("docker", ["inspect", "-f", "{{.State.Status}}", container], { encoding: "utf8" }).stdout.trim();
    text += `${state === "running" ? "ok  " : "FAIL"}  closing VS Code takes back the faults it injected (cache is ${state})\n`;
  }
} finally {
  // Whatever happened, nothing the Docker run started stays up.
  if (process.env.COVISE_TEST_RUN === "1") spawnSync("docker", ["compose", "down", "-v", "--remove-orphans"], { cwd: workspace, stdio: "ignore", env: { COVISE_E2E_PARTNER_KEY: "e2e-partner-key", ...process.env } });
}
console.log(text.trim());
rmSync(work, { recursive: true, force: true });
process.exit(text.includes("FAIL") || !text.includes("ok") ? 1 : 0);
