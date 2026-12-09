import { copyFileSync, readFileSync } from "node:fs";

// The license ships inside the .vsix.
copyFileSync(new URL("../../LICENSE", import.meta.url), new URL("./LICENSE", import.meta.url));
import { build } from "esbuild";

await build({
  entryPoints: ["src/extension.ts"],
  bundle: true,
  outfile: "dist/extension.cjs",
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode"],
  define: { __COVISE_ANALYZER__: JSON.stringify(readFileSync(new URL("../analysis/src/analyzer.py", import.meta.url), "utf8")) },
  sourcemap: false,
  minify: true,
  legalComments: "none",
  logLevel: "info",
});

// The MCP server ships inside the extension: "Covise: Connect an AI Agent (MCP)" points agents at it.
await build({
  entryPoints: ["../mcp/src/bin.ts"],
  define: { __COVISE_ANALYZER__: JSON.stringify(readFileSync(new URL("../analysis/src/analyzer.py", import.meta.url), "utf8")) },
  bundle: true,
  outfile: "dist/covise-mcp.mjs",
  platform: "node",
  format: "esm",
  target: "node20",
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  minify: true,
  legalComments: "none",
  logLevel: "info",
});
