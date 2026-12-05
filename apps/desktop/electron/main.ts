import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { app, BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from "electron";

import type { ExportArtifact, OpenedDocument } from "@vellum/core";

import { DESKTOP_CHANNELS } from "./contract";

/**
 * The main process owns everything the renderer must not: native dialogs, file
 * paths, and filesystem access.
 *
 * The renderer only ever hands over text. It never names a path; the path a
 * save writes to is the one the main process itself learned from its own open
 * dialog. That keeps the preload bridge from becoming a general
 * `writeFile(path, bytes)` primitive (SPEC §12).
 */

/** The file each renderer last opened. Keyed by WebContents, not a global. */
const documentPaths = new Map<number, string>();
const saveQueues = new Map<number, Promise<void>>();
/**
 * Per-renderer open ordering. `openAttempts` numbers every open invocation so
 * a slower earlier read cannot commit its path after a newer open. A
 * successfully committed open also advances `openGenerations`, which saves
 * capture so an open of any file invalidates older save outcomes.
 */
const openAttempts = new Map<number, number>();
const openGenerations = new Map<number, number>();

const MARKDOWN_FILTERS = [
  { name: "Markdown", extensions: ["md", "markdown", "mmd"] },
  { name: "All Files", extensions: ["*"] },
];

/**
 * A test seam for the stale-completion gate. It slows the real write; it does
 * not replace it, so the gate still exercises the real filesystem path.
 */
const configuredSaveDelay = Number(process.env["VELLUM_TEST_SAVE_DELAY_MS"] ?? 0);
const saveDelayMs = Number.isFinite(configuredSaveDelay) ? Math.max(0, configuredSaveDelay) : 0;

const delay = (ms: number) =>
  ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve();

/**
 * A test seam for overlapping opens: per-attempt delays, so an earlier open
 * can be made to finish after a later one. Empty outside the test gate.
 */
const openDelaysMs = (process.env["VELLUM_TEST_OPEN_DELAYS_MS"] ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter((value) => value !== "")
  .map(Number)
  .filter((value) => Number.isFinite(value) && value >= 0);

function windowFor(event: IpcMainInvokeEvent): BrowserWindow {
  // The preload only exposes the bridge in the main frame, but a renderer is
  // allowed to embed an untrusted Mermaid sandbox iframe. Reject calls from
  // any subframe here too: the file surface belongs to the app, not to
  // content it renders (SPEC §6 and §12).
  if (event.senderFrame !== event.sender.mainFrame) {
    throw new Error("File capabilities are only available to the main frame");
  }
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || window.isDestroyed()) throw new Error("The document window is gone");
  return window;
}

function isExportArtifact(value: unknown): value is ExportArtifact {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate["suggestedFileName"] !== "string") return false;

  switch (candidate["format"]) {
    case "svg":
    case "markdown":
      return typeof candidate["contents"] === "string";
    case "png":
      return candidate["contents"] instanceof Uint8Array;
    default:
      return false;
  }
}

ipcMain.handle(DESKTOP_CHANNELS.openDocument, async (event): Promise<OpenedDocument | null> => {
  const window = windowFor(event);
  const id = event.sender.id;
  // Every invocation takes a number. A slower earlier read may still return
  // its document to the renderer, but it must not repoint saves after a newer
  // open has already published the document the user is looking at.
  const attempt = (openAttempts.get(id) ?? 0) + 1;
  openAttempts.set(id, attempt);

  const result = await dialog.showOpenDialog(window, {
    properties: ["openFile"],
    filters: MARKDOWN_FILTERS,
  });
  const filePath = result.filePaths[0];
  if (result.canceled || !filePath) return null;

  const openDelayMs = attempt <= openDelaysMs.length ? openDelaysMs[attempt - 1]! : 0;
  const text = await (openDelayMs > 0
    ? delay(openDelayMs).then(() => readFile(filePath, "utf8"))
    : readFile(filePath, "utf8"));

  if (openAttempts.get(id) === attempt) {
    documentPaths.set(id, filePath);
    openGenerations.set(id, (openGenerations.get(id) ?? 0) + 1);
  }
  return { fileName: path.basename(filePath), filePath, text };
});

ipcMain.handle(DESKTOP_CHANNELS.saveDocument, async (event, text: unknown): Promise<void> => {
  if (typeof text !== "string") throw new TypeError("Document text must be a string");
  const window = windowFor(event);
  const id = event.sender.id;

  // The open generation this text belongs to. Any open that completes after
  // this point means the user has left the document this save was for.
  const generationAtInvocation = openGenerations.get(id) ?? 0;

  // Writes for one renderer are chained in invocation order. Without this, a
  // slow first write could finish after a faster second one and leave the old
  // text on disk while the renderer reports the new text saved.
  const previous = saveQueues.get(id) ?? Promise.resolve();
  const current = previous
    .catch(() => {})
    .then(async () => {
      // An open completed while this save was queued: the text belongs to a
      // document the user has already left.
      if ((openGenerations.get(id) ?? 0) !== generationAtInvocation) return;

      // Read the path at execution time, not invocation time. When two saves
      // are issued before the first Save As establishes a path, the second
      // must write to the target the first one chose, not treat that target as
      // an open and return without writing the newer text.
      let filePath = documentPaths.get(id);
      if (!filePath) {
        const result = await dialog.showSaveDialog(window, {
          defaultPath: path.join(app.getPath("home"), "untitled.md"),
          filters: MARKDOWN_FILTERS,
        });
        if (result.canceled || !result.filePath) throw new Error("Save cancelled");
        filePath = result.filePath;
      }

      await delay(saveDelayMs);

      const generationNow = openGenerations.get(id) ?? 0;
      if (generationNow !== generationAtInvocation && documentPaths.get(id) === filePath) {
        // The file this save would write was reopened while the write was in
        // flight. Its text is stale relative to the fresh document the user is
        // looking at, so writing it would clobber the reopen. A save for a
        // different file the user has left still lands in that file.
        return;
      }

      await writeFile(filePath, text, "utf8");
      // A Save As target is remembered only after it was actually written, and
      // only if an open did not claim the mapping while the write was in
      // flight. A failed first write must not leave a path that later saves
      // keep retrying without offering the picker again.
      if ((openGenerations.get(id) ?? 0) === generationAtInvocation) {
        documentPaths.set(id, filePath);
      }
    });

  saveQueues.set(id, current);
  try {
    await current;
  } finally {
    if (saveQueues.get(id) === current) {
      saveQueues.delete(id);
    }
  }
});

ipcMain.handle(DESKTOP_CHANNELS.exportArtifact, async (event, artifact: unknown): Promise<void> => {
  if (!isExportArtifact(artifact)) throw new TypeError("Invalid export artifact");
  const window = windowFor(event);

  const result = await dialog.showSaveDialog(window, {
    // The dialog starts at this name; the renderer does not get to turn a
    // suggestion into an arbitrary write path without the user confirming
    // it in the native picker.
    defaultPath: path.join(app.getPath("home"), path.basename(artifact.suggestedFileName)),
    filters: [{ name: artifact.format.toUpperCase(), extensions: [artifact.format] }],
  });
  if (result.canceled || !result.filePath) return;

  if (artifact.format === "png") {
    await writeFile(result.filePath, artifact.contents);
  } else {
    await writeFile(result.filePath, artifact.contents, "utf8");
  }
});

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1440,
    height: 960,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      // The preload only needs `electron` and contextBridge, so the renderer
      // can also run without a Node-capable preload sandbox.
      sandbox: true,
    },
  });

  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.once("destroyed", () => {
    documentPaths.delete(window.webContents.id);
    saveQueues.delete(window.webContents.id);
    openAttempts.delete(window.webContents.id);
    openGenerations.delete(window.webContents.id);
  });

  // Electron loads the built renderer with `loadFile`, so this stays a static
  // SPA with no server behind it, exactly like the web host.
  void window.loadFile(path.join(__dirname, "..", "dist", "index.html"));
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

void app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
