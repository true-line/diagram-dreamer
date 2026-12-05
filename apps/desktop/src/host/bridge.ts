import type { DesktopBridge } from "../../electron/contract";

declare global {
  interface Window {
    /**
     * Present when the page is running inside the Electron shell. The web host
     * has no such global and never sees the desktop composition root.
     */
    readonly vellum?: DesktopBridge;
  }
}

export type { DesktopBridge };
