/* eslint-disable react-refresh/only-export-components -- the provider and its hook are one UI-state seam, like the capability context next door. */
import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";

import type { OpenedDocument } from "@vellum/core";

import { useHostCapabilities } from "./capabilities-context";

/**
 * A document the user opened, tagged with a per-open identity.
 *
 * The id matters because opening the same file twice must still replace the
 * editor's contents. A file path alone would make the second open a no-op:
 * the route keys drafts and save outcomes by document identity, so it needs a
 * fresh identity even when the path is the same.
 */
export interface OpenedDocumentState {
  key: string;
  document: OpenedDocument;
}

interface OpenDocumentContextValue {
  /** The most recently opened document, or `null` while none has been opened. */
  opened: OpenedDocumentState | null;
  /** Whether this host can show an open picker at all. */
  canOpen: boolean;
  /** Return to the fixture/dev-state document, if one is being shown. */
  clear: () => void;
  /**
   * Ask the host for a document. Resolves with it on success, or `null` when
   * the user cancelled or the host failed. The result is also published to
   * `opened` for every route under the provider.
   */
  open: () => Promise<OpenedDocument | null>;
}

const OpenDocumentContext = createContext<OpenDocumentContextValue>({
  opened: null,
  canOpen: false,
  clear: () => {},
  open: () => Promise.resolve(null),
});

/**
 * UI state for the host's `openDocument` capability.
 *
 * This is not persistence and it is not a document store: the host still owns
 * the file, and the capability still performs the read. It is just the open
 * result and the in-flight identity the two routes need to agree on. Keeping
 * it in the shell means the workspace and the Welcome screen can both offer
 * Open without either knowing which host supplied the picker.
 */
export function OpenDocumentProvider({ children }: { children: ReactNode }) {
  const { openDocument } = useHostCapabilities();
  const [opened, setOpened] = useState<OpenedDocumentState | null>(null);
  const nextId = useRef(0);
  const latestAttempt = useRef(0);

  const open = useCallback(async (): Promise<OpenedDocument | null> => {
    if (!openDocument) return null;
    const attempt = ++latestAttempt.current;
    try {
      const document = await openDocument();
      if (!document) return null;
      const state = { key: `opened:${++nextId.current}`, document };
      // A slower earlier picker must not replace a newer open result.
      if (attempt === latestAttempt.current) setOpened(state);
      return document;
    } catch {
      // Cancellation is a normal outcome; a failed open has no user-facing
      // surface yet and must not become an unhandled rejection.
      return null;
    }
  }, [openDocument]);

  const clear = useCallback(() => {
    latestAttempt.current += 1;
    setOpened(null);
  }, []);

  const value = useMemo(
    () => ({ opened, canOpen: openDocument !== undefined, clear, open }),
    [opened, openDocument, clear, open],
  );

  return <OpenDocumentContext value={value}>{children}</OpenDocumentContext>;
}

export function useOpenDocument(): OpenDocumentContextValue {
  return useContext(OpenDocumentContext);
}
