import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const fromHere = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/**
 * Preload gets its own single-entry build.
 *
 * A multi-entry library build can split the shared channel constants into a
 * second file. That is fine for the main process, but Electron's sandboxed
 * preload loader only permits a narrow set of imports and cannot resolve that
 * relative chunk. One entry means the preload is self-contained; its only
 * runtime `require` is `electron`.
 */
export default defineConfig({
  build: {
    outDir: "dist-electron",
    emptyOutDir: false,
    target: "node22",
    minify: false,
    lib: {
      entry: fromHere("electron/preload.ts"),
      formats: ["cjs"],
      fileName: () => "preload.cjs",
    },
    rollupOptions: {
      external: ["electron", ...builtinModules, ...builtinModules.map((name) => `node:${name}`)],
    },
  },
});
