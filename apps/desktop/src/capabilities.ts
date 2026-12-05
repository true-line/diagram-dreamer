import type { HostCapabilities } from "@vellum/core";

/**
 * The desktop composition root's view of the preload bridge.
 *
 * `window.vellum` is present only where a preload put it there. There is no
 * user-agent check or `isElectron` flag: the host reads the capability object
 * it was given, exactly as the web host constructs browser download and file
 * picker capabilities instead. A plain HTTP preview of this same static build
 * has no bridge and therefore no capabilities, which is the honest state for
 * that page.
 */
const bridge = window.vellum;

export const desktopCapabilities: HostCapabilities = bridge
  ? {
      openDocument: () => bridge.openDocument(),
      saveDocument: (text) => bridge.saveDocument(text),
      exportArtifact: (artifact) => bridge.exportArtifact(artifact),
    }
  : {};
