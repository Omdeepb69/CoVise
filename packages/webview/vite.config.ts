import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  base: "./",
  build: {
    outDir: resolve(__dirname, "../extension/dist/webview"),
    emptyOutDir: true,
    assetsDir: "",
    cssCodeSplit: false,
    sourcemap: false,
    rollupOptions: {
      input: resolve(__dirname, "index.html"),
      output: {
        entryFileNames: "webview.js",
        chunkFileNames: "[name].js",
        assetFileNames: "webview[extname]",
      },
    },
  },
  server: { port: 5199, strictPort: true },
});
