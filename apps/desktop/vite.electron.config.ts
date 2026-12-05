import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const fromHere = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/**
 * The Electron main process is a Node program, not a renderer bundle.
 *
 * It stays outside the renderer's `dist`: the CI gate that proves that
 * directory is a static SPA must not have to distinguish a main-process
 * bundle from a server bundle.
 */
export default defineConfig({
  build: {
    outDir: "dist-electron",
    emptyOutDir: true,
    target: "node22",
    minify: false,
    lib: {
      entry: fromHere("electron/main.ts"),
      formats: ["cjs"],
      fileName: () => "main.cjs",
    },
    rollupOptions: {
      external: ["electron", ...builtinModules, ...builtinModules.map((name) => `node:${name}`)],
    },
  },
});
