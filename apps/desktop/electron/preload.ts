import { contextBridge, ipcRenderer } from "electron";

import type { ExportArtifact, OpenedDocument } from "@vellum/core";

import { DESKTOP_CHANNELS, type DesktopBridge } from "./contract";

/**
 * The entire privileged surface available to the renderer.
 *
 * There is no generic `invoke`, no `send`, and no `ipcRenderer` here. Each
 * method names one operation the host supports and lets the main process
 * choose the path; the renderer cannot supply a destination and cannot reach
 * anything else in the main process (SPEC §12).
 */
const bridge: DesktopBridge = {
  openDocument: (): Promise<OpenedDocument | null> =>
    ipcRenderer.invoke(DESKTOP_CHANNELS.openDocument),
  saveDocument: (text: string): Promise<void> =>
    ipcRenderer.invoke(DESKTOP_CHANNELS.saveDocument, text),
  exportArtifact: (artifact: ExportArtifact): Promise<void> =>
    ipcRenderer.invoke(DESKTOP_CHANNELS.exportArtifact, artifact),
};

// Preloads run in subframes too. The Mermaid sandbox is deliberately
// untrusted, so it must not receive the file surface even though the main
// window does (SPEC §6 and §12).
if (process.isMainFrame) {
  contextBridge.exposeInMainWorld("vellum", bridge);
}
