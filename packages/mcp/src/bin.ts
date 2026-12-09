import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";

/**
 * covise-mcp [--root <folder with system.yaml>]
 *
 * Speaks MCP on stdin/stdout. Everything else (logs, docker output) goes to stderr.
 */
function rootArg(argv: string[]): string {
  const i = argv.indexOf("--root");
  if (i >= 0 && argv[i + 1]) return resolve(argv[i + 1]!);
  return resolve(process.env.COVISE_ROOT ?? process.cwd());
}

const root = rootArg(process.argv.slice(2));
if (!existsSync(root)) {
  process.stderr.write(`covise-mcp: ${root} does not exist\n`);
  process.exit(2);
}
const { server, close } = createServer({ root });
const transport = new StdioServerTransport();
let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  await close().catch(() => undefined);
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
process.stdin.on("close", () => void shutdown());
await server.connect(transport);
process.stderr.write(`covise-mcp: serving ${root}\n`);
