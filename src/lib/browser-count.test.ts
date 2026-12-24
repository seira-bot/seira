import { afterEach, describe, expect, it, vi } from "vitest";

import { showBrowserCount, titleWithCount } from "./browser-count";

describe("the count in the browser tab", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("prefixes the title with the count, replaces an older count, and drops it at zero", () => {
    expect(titleWithCount("Seira", 3)).toBe("(3) Seira");
    expect(titleWithCount("(3) Seira", 5)).toBe("(5) Seira");
    expect(titleWithCount("(5) Acme", 0)).toBe("Acme");
    expect(titleWithCount("Acme", 0)).toBe("Acme");
  });

  it("sets the title and the app badge, and clears both", () => {
    const doc = { title: "Seira" };
    const setAppBadge = vi.fn(async () => {});
    const clearAppBadge = vi.fn(async () => {});
    vi.stubGlobal("document", doc);
    vi.stubGlobal("navigator", { setAppBadge, clearAppBadge });

    showBrowserCount(2);
    expect(doc.title).toBe("(2) Seira");
    expect(setAppBadge).toHaveBeenCalledWith(2);

    showBrowserCount(0);
    expect(doc.title).toBe("Seira");
    expect(clearAppBadge).toHaveBeenCalled();
  });

  it("keeps the page's own title, such as a white-label name or a preview page's", () => {
    const doc = { title: "Isolated Seira Chat" };
    vi.stubGlobal("document", doc);
    vi.stubGlobal("navigator", {});
    showBrowserCount(0);
    expect(doc.title).toBe("Isolated Seira Chat");
    showBrowserCount(1);
    expect(doc.title).toBe("(1) Isolated Seira Chat");
  });

  it("still sets the title where the Badging API is missing or refuses", () => {
    const doc = { title: "Seira" };
    vi.stubGlobal("document", doc);
    vi.stubGlobal("navigator", {});
    showBrowserCount(1);
    expect(doc.title).toBe("(1) Seira");

    vi.stubGlobal("navigator", { setAppBadge: () => Promise.reject(new Error("NotAllowedError")) });
    showBrowserCount(4);
    expect(doc.title).toBe("(4) Seira");
  });
});
