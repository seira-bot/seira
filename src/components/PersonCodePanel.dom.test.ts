// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({ calls: 0, plain: false, cancelled: [] as string[], fail: null as null | { code: string }, hint: null as string | null }));
vi.mock("@/state/api", () => ({
  api: async (_path: string, init?: { method?: string }) => {
    if (init?.method === "DELETE") { fixture.cancelled.push(_path); return {}; }
    fixture.calls += 1;
    if (fixture.fail) throw Object.assign(new Error("HTTP 409"), { status: 409, body: fixture.fail });
    return {
      id: `p${fixture.calls}`, code: `CODE-${fixture.calls}`, expiresAt: Date.now() + 86_400_000,
      url: fixture.hint ? null : "https://team.acme.test/pair#code=X", inviteUrl: fixture.hint ? null : "seira://pair?c=X",
      hint: fixture.hint, ...(fixture.plain ? {} : { person: "bob@acme.test" }),
    };
  },
}));
const { PersonCodePanel } = await import("./PersonCodePanel");

let host: HTMLDivElement;
let root: Root;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const open = async (onClose = () => {}) => { await act(async () => { root.render(createElement(PersonCodePanel, { entry: "bob@acme.test", role: "member", onClose })); }); await settle(); };

beforeEach(() => { fixture.calls = 0; fixture.plain = false; fixture.cancelled = []; fixture.fail = null; fixture.hint = null; host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ""; });

describe("PersonCodePanel", () => {
  it("shows the code, the link, the QR code and the end time", async () => {
    await open();
    const text = document.body.textContent ?? "";
    expect(text).toContain("Sign-in code for bob@acme.test");
    expect(text).toContain("Give this code only to bob@acme.test. It works once, until");
    expect(document.querySelector("[data-person-code]")?.textContent).toBe("CODE-1");
    expect(document.querySelector("[data-person-code-link]")?.textContent).toBe("https://team.acme.test/pair#code=X");
    expect(document.querySelector("[data-person-code-qr] svg")).not.toBeNull();
    expect(document.querySelector("[role=dialog]")?.getAttribute("aria-labelledby")).toBeTruthy();
  });

  it("asks again for a new code", async () => {
    await open();
    const again = [...document.querySelectorAll("button")].find((button) => button.textContent === "Get a new code")!;
    await act(async () => { again.click(); });
    await settle();
    expect(document.querySelector("[data-person-code]")?.textContent).toBe("CODE-2");
  });

  it("tells a server without a public address to use the sign-in page", async () => {
    fixture.hint = "no public address";
    await open();
    expect(document.querySelector("[data-person-code-qr]")).toBeNull();
    expect(document.body.textContent).toContain("Type it on the sign-in page of this server.");
  });

  it("explains a refusal in plain words", async () => {
    fixture.fail = { code: "person_signed_in" };
    await open();
    const alert = document.querySelector("[data-person-code-error]")?.textContent ?? "";
    expect(alert).toBe("bob@acme.test is signed in now, so they do not need a code.");
    expect(alert).not.toMatch(/person_|HTTP|409/);
  });

  it("never shows a plain code from an older server", async () => {
    fixture.plain = true;
    await open();
    expect(document.querySelector("[data-person-code]")).toBeNull();
    expect(document.body.textContent).not.toContain("CODE-1");
    expect(fixture.cancelled).toEqual(["/api/auth/pairing/p1"]);
    expect(document.querySelector("[data-person-code-error]")?.textContent).toBe("Could not make a code. Try again.");
  });
});
