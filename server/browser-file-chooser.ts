// agent-browser 0.37.0 sets files only through DOM.setFileInputFiles on a file input and never answers a file picker.
// A page such as WhatsApp Web creates its input when a button is clicked, so a second DevTools client turns on picker
// interception, lets the caller click, and answers the picker that the click opens.
import { localDevToolsUrl } from "./browser-dialogs.ts";
import { connectCdp, type Cdp, type CdpListeners } from "./browser-sites.ts";

export const NO_FILE_PICKER = "Clicking that element opened no file picker. Pass the file input, or the button that opens the page's file picker.";
export const NO_ACTIVE_TAB = "The browser did not name one active tab to use for the file picker.";
export const ONE_FILE_PICKER = "This file picker accepts one file.";
const PICKER_WAIT_MS = 5_000;

interface OpenedPicker { session: string; backendNodeId: number; mode: string }

export interface PickerUpload {
  devToolsUrl: unknown;
  connect?: (url: string, timeoutMs: number, listeners: CdpListeners) => Promise<Cdp>;
  /** The tab the engine works in; no other tab is intercepted or answered. */
  targetId: string;
  /** Clicks the element that opens the picker. */
  click: () => Promise<void>;
  files: readonly string[];
  waitMs?: number;
}

/** The id of the one active page tab in agent-browser's `tab_list` answer, or null when there is none or more than one. */
export function activeTargetId(data: Record<string, unknown> | null | undefined): string | null {
  const tabs = Array.isArray(data?.tabs) ? data.tabs as Array<{ active?: unknown; type?: unknown; targetId?: unknown }> : [];
  const active = tabs.filter((tab) => tab.active === true && (tab.type === undefined || tab.type === "page"));
  return active.length === 1 && typeof active[0].targetId === "string" ? active[0].targetId : null;
}

/** Puts `files` into the file picker that `click` opens. Interception is off and the connection closed when it returns or throws. */
export async function uploadThroughPicker({ devToolsUrl, connect = connectCdp, targetId, click, files, waitMs = PICKER_WAIT_MS }: PickerUpload): Promise<void> {
  const url = localDevToolsUrl(devToolsUrl);
  if (!url) throw new Error("The browser's DevTools address is not available here.");
  const state: { opened: OpenedPicker | null; session: string | null } = { opened: null, session: null };
  let wake: (() => void) | null = null;
  const cdp = await connect(url, 10_000, {
    event: ({ method, params, sessionId }) => {
      if (method !== "Page.fileChooserOpened" || !sessionId || sessionId !== state.session || typeof params?.backendNodeId !== "number") return;
      state.opened = { session: sessionId, backendNodeId: params.backendNodeId, mode: String(params.mode ?? "") };
      wake?.();
    },
    closed: () => wake?.(),
  });
  const sessions: string[] = [];
  try {
    if (!targetId) throw new Error(NO_ACTIVE_TAB);
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true }) as { sessionId?: string };
    if (!sessionId) throw new Error(NO_ACTIVE_TAB);
    state.session = sessionId;
    sessions.push(sessionId);
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Page.setInterceptFileChooserDialog", { enabled: true }, sessionId);
    await click();
    if (!state.opened) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(1, waitMs));
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
    const picker = state.opened;
    if (!picker) throw new Error(NO_FILE_PICKER);
    if (files.length > 1 && picker.mode !== "selectMultiple") throw new Error(ONE_FILE_PICKER);
    await cdp.send("DOM.setFileInputFiles", { files: [...files], backendNodeId: picker.backendNodeId }, picker.session);
  } finally {
    await Promise.all(sessions.map((session) => cdp.send("Page.setInterceptFileChooserDialog", { enabled: false }, session).catch(() => undefined)));
    cdp.close();
  }
}
