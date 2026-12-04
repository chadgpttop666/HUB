import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "./",
  publicDir: false,
  resolve: {
    alias: {
      "@tauri-apps/api/event": fileURLToPath(new URL("./aquilum-events.js", import.meta.url)),
    },
  },
  plugins: [
    preact(),
    {
      name: "hub-graph-data",
      enforce: "pre",
      load(id) {
        if (!id.replaceAll("\\", "/").endsWith("/src/modules/graph/gateway.ts")) return;
        const gateway = fileURLToPath(new URL("./graph-gateway.js", import.meta.url));
        return "export { loadGraphSnapshot, loadGraphPaths } from " + JSON.stringify(gateway) + ";";
      },
    },
  ],
  build: { modulePreload: false, rollupOptions: { output: { inlineDynamicImports: true } } },
});
