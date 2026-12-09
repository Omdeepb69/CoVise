import { readFileSync } from "node:fs";
import { build } from "esbuild";

// One self-contained file: node covise-mcp.mjs --root <project>. Also copied into the VS Code extension.
await build({
  entryPoints: ["src/bin.ts"],
  define: { __COVISE_ANALYZER__: JSON.stringify(readFileSync(new URL("../analysis/src/analyzer.py", import.meta.url), "utf8")) },
  bundle: true,
  outfile: "dist/covise-mcp.mjs",
  platform: "node",
  format: "esm",
  target: "node20",
  banner: { js: "#!/usr/bin/env node\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  minify: true,
  legalComments: "none",
  logLevel: "info",
});
