import { describe, expect, it, vi } from "vitest";

import { NO_FILE_PICKER, ONE_FILE_PICKER, uploadThroughPicker } from "./browser-file-chooser.ts";
import type { Cdp, CdpListeners } from "./browser-sites.ts";

const URL = "ws://127.0.0.1:9222/devtools/browser/abc-123";

function fakeBrowser(options: { picker?: { mode: string; backendNodeId: number } | null; pages?: string[] } = {}) {
  const calls: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
  let listeners: CdpListeners = {};
  let closed = 0;
  const { picker = { mode: "selectSingle", backendNodeId: 7 }, pages = ["t1"] } = options;
  const cdp: Cdp = {
    async send(method, params, sessionId) {
      calls.push({ method, ...(params ? { params } : {}), ...(sessionId ? { sessionId } : {}) });
      if (method === "Target.getTargets") return { targetInfos: [...pages.map((targetId) => ({ targetId, type: "page" })), { targetId: "w", type: "service_worker" }] };
      if (method === "Target.attachToTarget") return { sessionId: `s-${String(params?.targetId)}` };
      return {};
    },
    close() { closed += 1; },
  };
  const connect = vi.fn(async (_url: string, _timeout: number, given: CdpListeners) => { listeners = given; return cdp; });
  const open = () => { if (picker) listeners.event?.({ method: "Page.fileChooserOpened", sessionId: "s-t1", params: { backendNodeId: picker.backendNodeId, mode: picker.mode } }); };
  return { calls, connect, open, closed: () => closed, methods: () => calls.map((call) => call.method) };
}

describe("uploadThroughPicker", () => {
  it("turns on interception, clicks, then sets the files on the picker's input (AC-01)", async () => {
    const browser = fakeBrowser();
    await uploadThroughPicker({ devToolsUrl: URL, connect: browser.connect, files: ["/a.png"], click: async () => { browser.calls.push({ method: "click" }); browser.open(); } });
    const methods = browser.methods();
    expect(methods.indexOf("Page.setInterceptFileChooserDialog")).toBeLessThan(methods.indexOf("click"));
    expect(browser.calls.find((call) => call.method === "DOM.setFileInputFiles")).toEqual({
      method: "DOM.setFileInputFiles", params: { files: ["/a.png"], backendNodeId: 7 }, sessionId: "s-t1",
    });
    expect(browser.closed()).toBe(1);
  });

  it("waits for a picker that opens after the click returns", async () => {
    const browser = fakeBrowser();
    await uploadThroughPicker({ devToolsUrl: URL, connect: browser.connect, files: ["/a.png"], click: async () => { setTimeout(browser.open, 10); } });
    expect(browser.methods()).toContain("DOM.setFileInputFiles");
  });

  it("returns an error when the click opens no picker (AC-02)", async () => {
    const browser = fakeBrowser({ picker: null });
    await expect(uploadThroughPicker({ devToolsUrl: URL, connect: browser.connect, files: ["/a.png"], waitMs: 20, click: async () => {} })).rejects.toThrow(NO_FILE_PICKER);
    expect(browser.methods()).not.toContain("DOM.setFileInputFiles");
  });

  it("refuses two files for a one-file picker and sets none (AC-03)", async () => {
    const browser = fakeBrowser();
    await expect(uploadThroughPicker({ devToolsUrl: URL, connect: browser.connect, files: ["/a.png", "/b.png"], click: async () => browser.open() })).rejects.toThrow(ONE_FILE_PICKER);
    expect(browser.methods()).not.toContain("DOM.setFileInputFiles");
  });

  it("sets several files on a multiple-file picker", async () => {
    const browser = fakeBrowser({ picker: { mode: "selectMultiple", backendNodeId: 9 } });
    await uploadThroughPicker({ devToolsUrl: URL, connect: browser.connect, files: ["/a.png", "/b.png"], click: async () => browser.open() });
    expect(browser.calls.find((call) => call.method === "DOM.setFileInputFiles")?.params).toEqual({ files: ["/a.png", "/b.png"], backendNodeId: 9 });
  });

  it("turns interception off and closes the connection after a failed click (AC-04)", async () => {
    const browser = fakeBrowser({ pages: ["t1", "t2"] });
    await expect(uploadThroughPicker({ devToolsUrl: URL, connect: browser.connect, files: ["/a.png"], click: async () => { throw new Error("Element not found"); } })).rejects.toThrow("Element not found");
    const off = browser.calls.filter((call) => call.method === "Page.setInterceptFileChooserDialog" && call.params?.enabled === false);
    expect(off.map((call) => call.sessionId)).toEqual(["s-t1", "s-t2"]);
    expect(browser.closed()).toBe(1);
  });

  it("does not connect to an address that is not local", async () => {
    const connect = vi.fn();
    await expect(uploadThroughPicker({ devToolsUrl: "ws://203.0.113.9:9222/devtools/browser/abc", connect, files: ["/a.png"], click: async () => {} })).rejects.toThrow(/DevTools address/);
    expect(connect).not.toHaveBeenCalled();
  });
});
