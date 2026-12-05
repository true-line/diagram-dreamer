import type { ExportArtifact, OpenedDocument } from "@vellum/core";

/**
 * The whole renderer-to-main surface, named in one place.
 *
 * These channels are an implementation detail of the desktop host. The
 * preload imports them and exposes three explicit functions; the renderer
 * never sees a channel name or an `ipcRenderer` object, which is what makes
 * the bridge strict rather than a general RPC pipe (SPEC §12).
 */
export const DESKTOP_CHANNELS = {
  openDocument: "vellum:document:open",
  saveDocument: "vellum:document:save",
  exportArtifact: "vellum:artifact:export",
} as const;

/**
 * The typed API `contextBridge` places on `window.vellum`.
 *
 * No file paths cross from the renderer into the main process. Opening asks
 * the main process to show a picker; saving uses the path the main process
 * remembers for that picker; exporting asks for a destination. A compromised
 * renderer therefore cannot turn the bridge into an arbitrary file-write
 * primitive, which a `writeFile(path, bytes)` surface would.
 */
export interface DesktopBridge {
  openDocument: () => Promise<OpenedDocument | null>;
  saveDocument: (text: string) => Promise<void>;
  exportArtifact: (artifact: ExportArtifact) => Promise<void>;
}
