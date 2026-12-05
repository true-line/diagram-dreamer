import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  expect,
  test as base,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from "@playwright/test";

/**
 * The desktop host's claims, proved against the real Electron app.
 *
 * These are not browser tests with a fake `window.vellum` bolted on: the app
 * under test is the built main process, the sandboxed preload, and the real
 * filesystem. The only thing the test replaces is the operating system's file
 * picker, because Playwright cannot click a native dialog. Everything after
 * the pick — the IPC boundary, the main-process write, the shell's save-state
 * reducer — is the shipping path.
 */

const DESKTOP_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SAVE_STATE = "workspace.toolbar.save-state";
const SAVE = "workspace.toolbar.save";

interface Desktop {
  app: ElectronApplication;
  page: Page;
  workDir: string;
}

const test = base.extend<{
  desktop: Desktop;
  saveDelayMs: number;
}>({
  saveDelayMs: [400, { option: true }],
  desktop: async ({ saveDelayMs }, provide) => {
    const workDir = await mkdtemp(path.join(tmpdir(), "vellum-desktop-"));
    const home = path.join(workDir, "home");
    const config = path.join(workDir, "config");
    await mkdir(home, { recursive: true });
    await mkdir(config, { recursive: true });
    const app = await electron.launch({
      args: [DESKTOP_ROOT],
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: config,
        VELLUM_TEST_SAVE_DELAY_MS: String(saveDelayMs),
      },
    });
    try {
      const page = await app.firstWindow();
      await page.waitForLoadState("domcontentloaded");
      await expect(page.getByTestId("workspace.layout.root")).toBeVisible();
      await provide({ app, page, workDir });
    } finally {
      await app.close();
      await rm(workDir, { recursive: true, force: true });
    }
  },
});

/** Point the main process's native picker at a file the test controls. */
const chooseSavePath = (app: ElectronApplication, filePath: string) =>
  app.evaluate(({ dialog }, target) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
  }, filePath);

const readOrEmpty = async (filePath: string): Promise<string> => {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return "";
  }
};

const chooseOpenPath = (app: ElectronApplication, filePath: string) =>
  app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, filePath);

/** Append a marker to the editor through the real CodeMirror surface. */
async function appendToEditor(page: Page, marker: string): Promise<void> {
  await page.locator(".cm-content").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(marker);
  await expect(page.locator(".cm-content")).toContainText(marker);
}

test("the preload exposes exactly the three capabilities and Open reads a real file", async ({
  desktop,
}) => {
  const { app, page, workDir } = desktop;
  const source = path.join(workDir, "opened.md");
  const contents = "# Opened from disk\n\n```mermaid\nflowchart LR\n  A --> B\n```\n";
  await writeFile(source, contents, "utf8");
  await chooseOpenPath(app, source);

  // The bridge is an explicit surface, not `ipcRenderer` under a new name.
  const methods = await page.evaluate(() => Object.keys(window.vellum ?? {}).sort());
  expect(methods).toEqual(["exportArtifact", "openDocument", "saveDocument"]);

  // Open is a user-facing control, not just a bridge method: the picker is
  // stubbed, but the click, IPC, and editor replacement are the shipping path.
  await page.getByTestId("workspace.toolbar.open").click();
  await expect(page.getByTestId("workspace.toolbar.file-name")).toHaveText("opened.md");
  await expect(page.locator(".cm-content")).toContainText("Opened from disk");

  // The same build now offers the controls the host can actually service. An
  // untouched open is exactly what is on disk, so Save is disabled for the
  // "no unsaved changes" reason — not the "cannot write files" one.
  await expect(page.getByTestId(SAVE)).toBeDisabled();
  await expect(page.getByTestId(SAVE)).toHaveAccessibleName("No unsaved changes");
  await expect(page.getByTestId("workspace.toolbar.export-menu")).toBeEnabled();
});

test("Save goes saving → saved and writes the editor's current text", async ({ desktop }) => {
  const { app, page, workDir } = desktop;
  const target = path.join(workDir, "saved.md");
  await chooseSavePath(app, target);
  await appendToEditor(page, "\n\nSAVED_MARKER");

  await page.getByTestId(SAVE).click();
  await expect(page.getByTestId(SAVE_STATE)).toHaveText("Saving");
  await expect(page.getByTestId(SAVE_STATE)).toHaveText("Saved");

  const saved = await readFile(target, "utf8");
  expect(saved).toContain("SAVED_MARKER");
  expect(saved).toContain("```mermaid");
  await expect(page.getByTestId(SAVE)).toBeDisabled();
  await expect(page.getByTestId(SAVE)).toHaveAccessibleName("No unsaved changes");
});

test("a failed save goes saving → error, and retry can save to a fresh target", async ({
  desktop,
}) => {
  const { app, page, workDir } = desktop;
  // A directory is a real write failure on every platform: `writeFile` to a
  // directory rejects rather than producing a file.
  await chooseSavePath(app, workDir);
  await appendToEditor(page, "\n\nRETRY_MARKER");

  await page.getByTestId(SAVE).click();
  await expect(page.getByTestId(SAVE_STATE)).toHaveText("Saving");
  await expect(page.getByTestId(SAVE_STATE)).toHaveText("Save failed");
  await expect(page.getByTestId(SAVE)).toHaveAccessibleName("Retry saving document");

  // The failed Save As did not poison the remembered path, so retry opens a
  // picker again and can succeed.
  const target = path.join(workDir, "retried.md");
  await chooseSavePath(app, target);
  await page.getByTestId(SAVE).click();
  await expect(page.getByTestId(SAVE_STATE)).toHaveText("Saved");
  expect(await readFile(target, "utf8")).toContain("RETRY_MARKER");
});

test("Export delivers markdown through the main process", async ({ desktop }) => {
  const { app, page, workDir } = desktop;
  const target = path.join(workDir, "export.md");
  await chooseSavePath(app, target);
  await appendToEditor(page, "\n\nEXPORT_MARKER");

  await page.getByTestId("workspace.toolbar.export-menu").click();
  await expect(page.getByTestId("workspace.toolbar.export-svg")).toBeDisabled();
  await expect(page.getByTestId("workspace.toolbar.export-png")).toBeDisabled();
  const markdown = page.getByTestId("workspace.toolbar.export-markdown");
  await expect(markdown).toBeEnabled();
  await markdown.click();

  await expect.poll(() => readOrEmpty(target)).toContain("EXPORT_MARKER");
});

test("exportArtifact preserves SVG text and PNG bytes through the bridge", async ({ desktop }) => {
  const { app, page, workDir } = desktop;

  const svgTarget = path.join(workDir, "diagram.svg");
  await chooseSavePath(app, svgTarget);
  await page.evaluate(async () => {
    await window.vellum!.exportArtifact({
      format: "svg",
      suggestedFileName: "diagram.svg",
      contents: '<svg xmlns="http://www.w3.org/2000/svg"><text>Vellum</text></svg>',
    });
  });
  expect(await readFile(svgTarget, "utf8")).toContain("<text>Vellum</text>");

  const pngTarget = path.join(workDir, "diagram.png");
  const bytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff];
  await chooseSavePath(app, pngTarget);
  await page.evaluate(async (contents) => {
    await window.vellum!.exportArtifact({
      format: "png",
      suggestedFileName: "diagram.png",
      contents: new Uint8Array(contents),
    });
  }, bytes);
  expect([...new Uint8Array(await readFile(pngTarget))]).toEqual(bytes);
});

test.describe("slow host", () => {
  test.use({ saveDelayMs: 1_200 });

  test("a stale save cannot report saved over text it never wrote", async ({ desktop }) => {
    const { app, page, workDir } = desktop;
    const target = path.join(workDir, "stale.md");
    await chooseSavePath(app, target);

    await appendToEditor(page, "\n\nFIRST_SAVE");
    await page.getByTestId(SAVE).click();
    await expect(page.getByTestId(SAVE_STATE)).toHaveText("Saving");

    // The first write is still in flight. This text is not part of it.
    await appendToEditor(page, "\n\nSECOND_EDIT");
    await expect(page.getByTestId(SAVE_STATE)).toHaveText("Unsaved changes");

    // Wait for the slow write to land. Its outcome describes FIRST_SAVE only,
    // so the badge must not flip back to Saved over SECOND_EDIT.
    await expect.poll(() => readOrEmpty(target)).toContain("FIRST_SAVE");
    await page.waitForTimeout(100);
    await expect(page.getByTestId(SAVE_STATE)).toHaveText("Unsaved changes");
    await expect(page.locator(".cm-content")).toContainText("SECOND_EDIT");
    expect(await readFile(target, "utf8")).not.toContain("SECOND_EDIT");

    // Saving again writes the newer text, and only then may the badge say Saved.
    await page.getByTestId(SAVE).click();
    await expect(page.getByTestId(SAVE_STATE)).toHaveText("Saving");
    await expect(page.getByTestId(SAVE_STATE)).toHaveText("Saved");
    const saved = await readFile(target, "utf8");
    expect(saved).toContain("FIRST_SAVE");
    expect(saved).toContain("SECOND_EDIT");
  });

  test("an open during a slow save does not redirect the next save", async ({ desktop }) => {
    const { app, page, workDir } = desktop;
    const first = path.join(workDir, "first.md");
    const second = path.join(workDir, "second.md");
    await writeFile(first, "first original\n", "utf8");
    await writeFile(second, "second original\n", "utf8");

    // Open the first file, then start a slow save.
    await chooseOpenPath(app, first);
    await page.getByTestId("workspace.toolbar.open").click();
    await expect(page.getByTestId("workspace.toolbar.file-name")).toHaveText("first.md");
    await appendToEditor(page, "\n\nFIRST_SAVE");
    await page.getByTestId(SAVE).click();
    await expect(page.getByTestId(SAVE_STATE)).toHaveText("Saving");

    // Open a different file while that write is in flight. The save may finish
    // writing the old document to its own file, but it must not repoint the
    // main-process path at the new document.
    await chooseOpenPath(app, second);
    await page.getByTestId("workspace.toolbar.open").click();
    await expect(page.getByTestId("workspace.toolbar.file-name")).toHaveText("second.md");
    await expect(page.locator(".cm-content")).toContainText("second original");

    await expect.poll(() => readOrEmpty(first)).toContain("FIRST_SAVE");

    // The next save must go to the file the user is actually looking at.
    await appendToEditor(page, "\n\nSECOND_SAVE");
    await page.getByTestId(SAVE).click();
    await expect(page.getByTestId(SAVE_STATE)).toHaveText("Saved");
    expect(await readFile(second, "utf8")).toContain("SECOND_SAVE");
    expect(await readFile(first, "utf8")).not.toContain("SECOND_SAVE");
  });
});
