// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({ usersAsk: true, trusted: [] as string[], puts: [] as unknown[] }));
vi.mock("@/state/store", () => ({
  useStore: () => ({ state: { bots: [], config: null }, dispatch: () => {} }),
  api: async (path: string, init?: { method?: string; body?: string }) => {
    if (path === "/api/config" && init?.method === "PUT") {
      const body = JSON.parse(init.body ?? "{}");
      fixture.puts.push(body);
      fixture.trusted = body.signIn.trusted;
      return {};
    }
    if (path === "/api/config") return { signIn: { admins: ["boss@acme.test"], members: ["ada@acme.test", "@acme.test"], trusted: fixture.trusted } };
    if (path === "/api/auth/sessions") return { sessions: [] };
    if (path === "/api/usage?groupBy=user") return { groups: [] };
    if (path === "/api/people/plan") {
      return { applies: true, plan: "free", people: 2, limit: 5, full: false, joined: [], key: null, upgradeUrl: "https://example.test/premium",
        ...(fixture.usersAsk ? { usersAsk: true } : {}) };
    }
    return null;
  },
}));
vi.mock("../lib/session", async (original) => ({ ...await original<typeof import("../lib/session")>(), readSessionState: async () => ({ kind: "loopback" }) }));
const { PeopleSection } = await import("./PeopleSection");

let host: HTMLDivElement;
let root: Root;
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const mount = async () => {
  vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({ capabilities: { emailSignIn: true } }) }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(PeopleSection, { startOpen: true })); });
  await settle();
};
const action = () => host.querySelector<HTMLButtonElement>("[data-person-trust-action='ada@acme.test']");

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  host.remove();
  fixture.puts = [];
  fixture.trusted = [];
});

describe("always allow a trusted user", () => {
  it("offers it only for a listed address, and saves it after the admin confirms", async () => {
    fixture.usersAsk = true;
    await mount();
    expect(host.querySelectorAll("[data-person-trust-action]").length).toBe(1);
    expect(action()?.textContent).toBe("Always allow");
    vi.stubGlobal("confirm", () => false);
    await act(async () => { action()?.click(); });
    expect(fixture.puts).toEqual([]);
    vi.stubGlobal("confirm", () => true);
    await act(async () => { action()?.click(); });
    await settle();
    expect(fixture.puts).toEqual([{ signIn: { trusted: ["ada@acme.test"] } }]);
    expect(host.textContent).toContain("Always allowed");
    expect(action()?.textContent).toBe("Ask first again");
    await act(async () => { action()?.click(); });
    await settle();
    expect(fixture.puts.at(-1)).toEqual({ signIn: { trusted: [] } });
  });

  it("is absent where users' conversations don't run in Ask", async () => {
    fixture.usersAsk = false;
    await mount();
    expect(host.querySelector("[data-person-trust-action]")).toBeNull();
    expect(host.querySelector("[data-person-trust]")).toBeNull();
  });
});
