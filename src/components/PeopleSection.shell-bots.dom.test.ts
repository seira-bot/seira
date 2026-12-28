// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({ shellBots: undefined as string[] | undefined, refusedBots: undefined as string[] | undefined }));
vi.mock("@/state/store", () => ({
  useStore: () => ({ state: { bots: [], config: null }, dispatch: () => {} }),
  api: async (path: string) => {
    if (path === "/api/config") return { signIn: { admins: ["boss@acme.test"], members: ["ada@acme.test"] } };
    if (path === "/api/auth/sessions") return { sessions: [] };
    if (path === "/api/usage?groupBy=user") return { groups: [] };
    if (path === "/api/people/plan") {
      return { applies: true, plan: "free", people: 2, limit: 5, full: false, joined: [], key: null, upgradeUrl: "https://example.test/premium",
        ...(fixture.shellBots ? { shellBots: fixture.shellBots } : {}), ...(fixture.refusedBots ? { refusedBots: fixture.refusedBots } : {}) };
    }
    return null;
  },
}));
vi.mock("../lib/session", async (original) => ({ ...await original<typeof import("../lib/session")>(), readSessionState: async () => ({ kind: "loopback" }) }));
const { PeopleSection } = await import("./PeopleSection");

let host: HTMLDivElement;
let root: Root;
const mount = async () => {
  vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({ capabilities: { emailSignIn: true } }) }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(PeopleSection, { startOpen: true })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  host.remove();
});

describe("bots that keep a shell for users", () => {
  it("names them under the people list", async () => {
    fixture.shellBots = ["Grok desk", "Scout"];
    await mount();
    const note = host.querySelector("[data-people-shell-bots]");
    expect(note?.textContent).toContain("Grok desk, Scout");
    expect(note?.textContent).toContain("can still run commands on this server");
  });

  it("says nothing when every bot's engine runs users' conversations without a shell", async () => {
    fixture.shellBots = undefined;
    await mount();
    expect(host.querySelector("[data-people-shell-bots]")).toBeNull();
  });
});

describe("bots that answer no user", () => {
  it("names them with the reason and both ways out, and says nothing when there are none", async () => {
    fixture.refusedBots = ["Grok desk", "Scout"];
    await mount();
    const note = host.querySelector("[data-people-refused-bots]")?.textContent;
    expect(note).toContain("can't hide the skills installed on this server: Grok desk, Scout.");
    expect(note).toContain("Claude Code, Codex or an API model");
    expect(note).toContain("Always allow");
    act(() => root.unmount());
    fixture.refusedBots = undefined;
    await mount();
    expect(host.querySelector("[data-people-refused-bots]")).toBeNull();
  });
});
