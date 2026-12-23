// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import { setLocale } from "@/lib/i18n";

const ADDED = "commandcode-00000000-0000-4000-8000-000000000001";
const fixture = vi.hoisted(() => ({ state: { instances: [] as InstanceInfo[], bots: [] as Bot[], config: {} as Record<string, unknown> }, calls: [] as Array<{ path: string; method?: string; body?: unknown }>, opened: [] as string[] }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({
    state: fixture.state,
    dispatch: (action: { type: string; instances?: InstanceInfo[] }) => { if (action.type === "instances" && action.instances) fixture.state = { ...fixture.state, instances: action.instances }; },
    refreshInstances: async () => {}, refreshModels: async () => {},
  }),
  api: async (path: string, init?: { method?: string; body?: string }) => {
    if (!path.startsWith("/api/instances/command")) return path === "/api/limit-resets" ? { checkedAt: 1, engines: [] } : {};
    fixture.calls.push({ path, method: init?.method, ...(init?.body ? { body: JSON.parse(init.body) } : {}) });
    if (path === "/api/instances/command-code-accounts") return { instanceId: ADDED, instances: [...fixture.state.instances, account(ADDED, "Work", false)] };
    if (path.endsWith("/auth/start")) return { auth: { phase: "waiting", flowId: "flow", authorizationUrl: "https://commandcode.ai/studio", expiresAt: new Date(Date.now() + 60_000).toISOString() } };
    return { ok: true };
  },
}));
vi.mock("@/lib/app-links", async (original) => ({ ...await original<typeof import("@/lib/app-links")>(), openExternalLink: async (url: string) => { fixture.opened.push(url); } }));
vi.mock("@/lib/limit-resets", async (original) => ({
  ...await original<typeof import("@/lib/limit-resets")>(),
  useEngineLimits: () => [{ engine: ADDED, name: "Work", driver: "commandCode", window: "weekly", usedPercent: 40, resetsAt: null, blocked: false }],
}));
import { EnginesSettings } from "./EnginesSettings";
import { claudeSignInLink } from "./ClaudeSignIn";

function account(instanceId: string, displayName: string, authenticated: boolean): InstanceInfo {
  return {
    instanceId, driverKind: "commandCodeAgent", displayName, cliDefault: "command-code", access: "subscription",
    snapshot: { state: "available", authenticated }, models: { default: "m", options: [{ id: "m", label: "M" }] },
    install: { signInCommand: "command-code login" },
    ...(instanceId === ADDED ? { authentication: { method: "paste-code", signOut: true } } : {}),
  } as InstanceInfo;
}

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fixture.state = { instances: [account("commandCode", "Command Code", true)], bots: [], config: { botsBoxed: true } };
  fixture.calls = [];
  fixture.opened = [];
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

const render = async () => { await act(async () => { root.render(createElement(EnginesSettings)); }); };
const button = (label: string) => [...container.querySelectorAll("button")].find((item) => item.textContent === label);
const click = async (target: Element | null | undefined) => { expect(target).toBeTruthy(); await act(async () => { (target as HTMLElement).click(); }); };
const type = async (selector: string, value: string) => {
  const input = container.querySelector<HTMLInputElement>(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
};
const row = (id: string) => container.querySelector(`[data-account="${id}"]`);
const menu = async (id: string) => {
  await click(row(id)?.querySelector("[aria-haspopup=menu]"));
  const items = [...row(id)!.querySelectorAll("[role=menuitem]")].map((item) => item.textContent);
  await click(row(id)?.querySelector("[aria-haspopup=menu]"));
  return items;
};

it("adds an account, opens Command Code Studio and hands over the pasted key", async () => {
  await render();
  await click(button("Add another Command Code account"));
  await type("form[data-add-account] input", "Work");
  await click(button("Add and sign in"));
  await render();
  expect(fixture.opened).toEqual(["https://commandcode.ai/studio"]);
  const key = await type(`[data-account="${ADDED}"] form[data-command-code-sign-in] input`, " synthetic-key ");
  expect(key.type).toBe("password");
  await click(button("Finish"));
  expect(fixture.calls).toEqual([
    { path: "/api/instances/command-code-accounts", method: "POST", body: { displayName: "Work" } },
    { path: `/api/instances/${ADDED}/auth/start`, method: "POST" },
    { path: `/api/instances/${ADDED}/auth/complete`, method: "POST", body: { flowId: "flow", code: "synthetic-key" } },
  ]);
});

it("keeps the login outside Seira apart from an added account, which shows its own usage", async () => {
  fixture.state.instances.push(account(ADDED, "Work", true));
  await render();
  expect(await menu("commandCode")).toEqual(["Hide"]);
  expect(await menu(ADDED)).toEqual(["Rename", "Sign out"]);
  expect(row(ADDED)?.textContent).toContain("Remove");
  expect(row("commandCode")?.textContent).not.toContain("Remove");
  expect(row(ADDED)?.querySelector("[data-provider-weekly]")?.getAttribute("title")).toContain("40% used");
  expect(row("commandCode")?.querySelector("[data-provider-weekly]")).toBeNull();
});

it("shows the CLI's own sign-in for the login outside Seira", async () => {
  fixture.state.instances = [account("commandCode", "Command Code", false)];
  await render();
  await click(button("Sign in"));
  expect(row("commandCode")?.textContent).toContain("command-code login");
  expect(fixture.calls).toEqual([]);
});

it("still hides the provider and removes an added account when the CLI is not installed", async () => {
  fixture.state.instances = [account("commandCode", "Command Code", false), account(ADDED, "Work", false)]
    .map((instance) => ({ ...instance, snapshot: { state: "unavailable", reason: "Not installed" } }) as InstanceInfo);
  await render();
  await click([...container.querySelectorAll("[aria-haspopup=menu]")].find((item) => !item.closest("[data-account]")));
  expect([...document.querySelectorAll("[role=menuitem]")].map((item) => item.textContent)).toContain("Hide");
  expect(row("commandCode")).toBeNull();
  await click([...row(ADDED)!.querySelectorAll("button")].find((item) => item.textContent === "Remove"));
  await click([...document.querySelectorAll("button")].filter((item) => item.textContent === "Remove").at(-1));
  expect(fixture.calls).toEqual([{ path: `/api/instances/${ADDED}`, method: "DELETE" }]);
  await act(async () => { root.render(createElement(EnginesSettings, { simple: true, more: { id: "more", open: true, onToggle: () => {} } })); });
  expect(container.querySelector("[data-simple-engine=commandCode] [aria-haspopup=menu]"), "the row in Settings").toBeTruthy();
});

it("says why no account can be added where bots run outside the box", async () => {
  fixture.state.config = {};
  await render();
  expect(button("Add another Command Code account")).toBeUndefined();
  expect(container.querySelector("[data-accounts-need-box]")?.textContent).toContain("protected box");
});

it("opens only Command Code's own pages for a key", () => {
  expect(claudeSignInLink("https://commandcode.ai/studio", "command-code")).toBe("https://commandcode.ai/studio");
  for (const url of ["http://commandcode.ai/studio", "https://commandcode.ai.example.test/", "https://claude.ai/", "https://a:b@commandcode.ai/"]) expect(claudeSignInLink(url, "command-code"), url).toBeNull();
  expect(claudeSignInLink("https://commandcode.ai/studio")).toBeNull();
});
