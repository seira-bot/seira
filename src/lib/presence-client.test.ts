import { describe, expect, it } from "vitest";

import { setLanguageChoice } from "./language-preference";
import { duePing, isComposerInput, openTarget, PRESENCE_MIN_INTERVAL_MS, pingState, presenceBody, shownLanguage } from "./presence-client";

describe("presence client", () => {
  it("sends the device's zone and the app's language with the desktop source", () => {
    expect(presenceBody("Asia/Kolkata", "pt-br")).toEqual({ source: "desktop", timeZone: "Asia/Kolkata", language: "pt-br" });
    expect(presenceBody("", "en")).toEqual({ source: "desktop", language: "en" });
    expect(presenceBody("UTC", "en", "thread-1")).toEqual({ source: "desktop", timeZone: "UTC", language: "en", threadId: "thread-1" });
  });

  it("names the pack the app shows: the device's pick, else the server's language", () => {
    expect(shownLanguage("pt-BR")).toBe("pt-br");
    setLanguageChoice("es");
    expect(shownLanguage("pt-br")).toBe("es");
  });

  it("pings once a minute at most, and at once the first time", () => {
    expect(duePing(null, 1_000)).toBe(true);
    expect(duePing(1_000, 1_000 + PRESENCE_MIN_INTERVAL_MS - 1)).toBe(false);
    expect(duePing(1_000, 1_000 + PRESENCE_MIN_INTERVAL_MS)).toBe(true);
  });

  it("reads only a well-formed open target from the answer", () => {
    expect(openTarget({ ok: true, returned: true, open: { botId: "chief", threadId: "t1" } })).toEqual({ botId: "chief", threadId: "t1" });
    expect(openTarget({ ok: true, returned: false })).toBeNull();
    expect(openTarget({ ok: true, returned: true, open: { botId: 5, threadId: "t1" } })).toBeNull();
    expect(openTarget(null)).toBeNull();
    expect(openTarget("nope")).toBeNull();
  });

  it("adds the state to the body only when it is away or typing", () => {
    expect(presenceBody("UTC", "en", undefined, "away")).toEqual({ source: "desktop", timeZone: "UTC", language: "en", state: "away" });
    expect(presenceBody("UTC", "en", "t1", "typing")).toEqual({ source: "desktop", timeZone: "UTC", language: "en", threadId: "t1", state: "typing" });
    expect(presenceBody("UTC", "en", undefined, "active")).toEqual({ source: "desktop", timeZone: "UTC", language: "en" });
    expect(presenceBody("UTC", "en")).not.toHaveProperty("state");
  });

  it("says away when the window hid, typing when the person wrote since the last ping, else nothing", () => {
    expect(pingState({ hidden: true, typed: true })).toBe("away");
    expect(pingState({ hidden: false, typed: true })).toBe("typing");
    expect(pingState({ hidden: false, typed: false })).toBeUndefined();
  });

  it("counts only input from a composer as typing", () => {
    const inside = { closest: (selector: string) => (selector === '[data-tour="composer"]' ? {} : null) };
    const outside = { closest: () => null };
    expect(isComposerInput(inside as unknown as EventTarget)).toBe(true);
    expect(isComposerInput(outside as unknown as EventTarget)).toBe(false);
    expect(isComposerInput(null)).toBe(false);
    expect(isComposerInput({} as EventTarget)).toBe(false);
  });
});
