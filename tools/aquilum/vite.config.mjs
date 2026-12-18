import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import { fileURLToPath } from "node:url";

export default defineConfig(({ mode }) => ({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "./",
  publicDir: false,
  resolve: {
    alias: {
      "@tauri-apps/api/event": fileURLToPath(new URL("./aquilum-events.js", import.meta.url)),
      "foliate-js": fileURLToPath(new URL("../vendor/foliate-js", import.meta.url)),
    },
  },
  plugins: [
    preact(),
    {
      name: "hub-aquilum-data",
      enforce: "pre",
      // Aquilum reveals Markdown delimiters at the caret. In reading view
      // even a text selection must keep the rendered decorations in place.
      transform(code, id) {
        if (!id.endsWith("/Editor/extensions/livePreviewPlugin.ts")) return;
        return code.replaceAll("if (shouldReveal", "if (!state.readOnly && shouldReveal")
          .replace("const revealed = shouldRevealSyntax", "const revealed = !state.readOnly && shouldRevealSyntax");
      },
      load(id) {
        const path = id.replaceAll("\\", "/");
        const adapters = [
          ["graph/gateway", "graph-gateway", "loadGraphSnapshot, loadGraphPaths"],
          ["docs/dataview", "dataview-gateway", "runDataviewQuery, dataviewErrorMessage"],
          ["documents/toggleTaskInFile", "dataview-gateway", "toggleTaskInFile"],
          ["docs/vaultAttachments", "attachments", "attachmentUrl, cachedAttachmentUrl, forgetAttachmentUrls"],
        ];
        if (path.endsWith("/src/components/Editor/extensions/image/interaction.ts")) {
          const controls = fileURLToPath(new URL("./image-controls.js", import.meta.url));
          return `export { bindImageEmbedEvents } from ${JSON.stringify(controls)};`;
        }
        const adapter = adapters.find(([module]) => path.endsWith(`/src/modules/${module}.ts`));
        if (!adapter) return;
        const [, file, exports] = adapter;
        const gateway = fileURLToPath(new URL(`./${file}.js`, import.meta.url));
        return `export { ${exports} } from ${JSON.stringify(gateway)};`;
      },
    },
  ],
  build: { modulePreload: false, ...(mode === "books-reader" ? {
    outDir: "reader-dist",
    rollupOptions: {
      input: fileURLToPath(new URL("./books-reader.js", import.meta.url)),
      preserveEntrySignatures: "strict",
      output: {
        entryFileNames: "reader.js",
        assetFileNames: asset => asset.names.some(name => name.endsWith(".css")) ? "reader.css" : "assets/[name]-[hash][extname]",
      },
    },
  } : {}) },
}));
