// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  puts: [] as string[],
  signIn: {} as Record<string, unknown>,
  emailSignIn: false,
}));
vi.mock("@/state/store", () => ({
  useStore: () => ({ state: { bots: [], config: null }, dispatch: () => {} }),
  api: async (path: string, init?: { method?: string; body?: string }) => {
    if (path === "/api/config" && init?.method === "PUT") {
      fixture.puts.push(init.body!);
      const asked = (JSON.parse(init.body!) as { signIn: Record<string, unknown> }).signIn;
      fixture.signIn = { ...fixture.signIn, ...asked };
      fixture.emailSignIn = asked.mailThroughSeira === true;
      return {};
    }
    if (path === "/api/config") return { signIn: fixture.signIn };
    if (path === "/api/auth/sessions") return { sessions: [] };
    if (path === "/api/usage?groupBy=user") return { groups: [] };
    return null;
  },
}));
vi.mock("../lib/session", async (original) => ({ ...await original<typeof import("../lib/session")>(), readSessionState: async () => ({ kind: "loopback" }) }));
const { PeopleSection } = await import("./PeopleSection");

let host: HTMLDivElement;
let root: Root;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const mount = async () => {
  vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({ capabilities: { emailSignIn: fixture.emailSignIn } }) }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(PeopleSection, { startOpen: true })); });
  await settle();
};
const toggle = () => host.querySelector<HTMLButtonElement>("[data-people-mail-switch] button[role=switch]");

beforeEach(() => {
  fixture.puts = [];
  fixture.emailSignIn = false;
  fixture.signIn = { admins: ["boss@acme.test"], members: [], mailThroughSeira: false, ownMailServer: false, seiraMailAvailable: true };
});
afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  host.remove();
});

describe("the Seira mail switch in People", () => {
  it("AC-12 shows the switch with one sentence on what Seira sees, saves it, and lets invites work", async () => {
    await mount();
    const row = host.querySelector("[data-people-mail-switch]")!;
    expect(row.textContent).toContain("Send sign-in codes by email through Seira");
    expect(row.textContent).toContain("Seira sees each address and code it sends, and does not keep them.");
    expect(toggle()!.getAttribute("aria-checked")).toBe("false");
    expect(host.textContent).toContain("Turn on the switch below");
    await act(async () => { toggle()!.click(); });
    await settle();
    expect(fixture.puts).toEqual([JSON.stringify({ signIn: { mailThroughSeira: true } })]);
    expect(toggle()!.getAttribute("aria-checked")).toBe("true");
    expect(host.textContent).not.toContain("will not work here");
  });

  it("AC-11 hides the switch while the server has its own mail server", async () => {
    fixture.signIn = { ...fixture.signIn, ownMailServer: true };
    fixture.emailSignIn = true;
    await mount();
    expect(toggle()).toBeNull();
    expect(host.textContent).not.toContain("Send sign-in codes by email through Seira");
  });

  it("hides the switch when no Seira mail service is configured and keeps the plain warning", async () => {
    fixture.signIn = { ...fixture.signIn, seiraMailAvailable: false };
    await mount();
    expect(toggle()).toBeNull();
    expect(host.textContent).toContain("pairing code from Remote access");
    expect(host.textContent).not.toContain("Turn on the switch below");
  });

  it("AC-14 hides the switch on a server whose account service already sends codes, even when the switch is saved on", async () => {
    fixture.signIn = { ...fixture.signIn, mailThroughSeira: true, seiraMailAvailable: false };
    fixture.emailSignIn = true;
    await mount();
    expect(toggle()).toBeNull();
    expect(host.textContent).not.toContain("Send sign-in codes by email through Seira");
    expect(host.textContent).not.toContain("will not work here");
  });
});
