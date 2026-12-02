// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "@/locales/en.json";

vi.mock("posthog-js", () => ({ default: {} }));
const f = vi.hoisted(() => ({ session: vi.fn(), list: vi.fn(), add: vi.fn(), remove: vi.fn(), works: vi.fn() }));
vi.mock("../lib/session", async (original) => ({ ...await original<typeof import("../lib/session")>(), readSessionState: f.session }));
vi.mock("@/lib/passkeys", async (original) => ({ ...await original<typeof import("@/lib/passkeys")>(), listPasskeys: f.list, addPasskey: f.add, removePasskey: f.remove, passkeysWorkHere: f.works }));
import { PasskeysSetting } from "./PasskeysSetting";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const row = { id: "p1", name: "Work laptop", host: "seira.example.com", createdAt: Date.UTC(2026, 11, 1), lastUsedAt: null, synced: true };
let host: HTMLDivElement, root: Root;
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const show = async (key?: string) => { await act(async () => root.render(createElement(PasskeysSetting, { key }))); await flush(); };
const environment = (passkeySignIn: boolean) => vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ capabilities: passkeySignIn ? { passkeySignIn: true } : {} }) }));
beforeEach(() => {
  Object.values(f).forEach((mock) => mock.mockReset());
  f.session.mockResolvedValue({ kind: "session", id: "s", label: "x", email: "a@b.test", scopes: [], expiresAt: 0 });
  f.works.mockReturnValue(true);
  environment(true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === label)!;

it("lists each passkey with its address, dates and where it lives", async () => {
  f.list.mockResolvedValue({ ok: true, value: { passkeys: [row, { ...row, id: "p2", name: "Phone", lastUsedAt: Date.UTC(2026, 11, 2), synced: false }], canAdd: true } });
  await show();
  const text = host.textContent!;
  expect(text).toContain("Work laptop");
  expect(text).toContain("Made for seira.example.com. It works only there.");
  expect(text).toContain(en["settings.passkeys.neverUsed"]);
  expect(text).toContain(en["settings.passkeys.synced"]);
  expect(text).toContain(en["settings.passkeys.deviceOnly"]);
  expect(text).toMatch(/Last used .*2026/);
  expect(button(en["passkey.add"]).disabled).toBe(false);
});

it("shows nothing without an email session or when the server offers no passkeys", async () => {
  f.session.mockResolvedValue({ kind: "session", id: "s", label: "x", scopes: [], expiresAt: 0 });
  await show();
  expect(host.textContent).toBe("");
  f.session.mockResolvedValue({ kind: "session", id: "s", label: "x", email: "a@b.test", scopes: [], expiresAt: 0 });
  environment(false);
  await show();
  expect(host.textContent).toBe("");
  expect(f.list).not.toHaveBeenCalled();
});

it("an empty list says what a passkey is for", async () => {
  f.list.mockResolvedValue({ ok: true, value: { passkeys: [], canAdd: true } });
  await show();
  expect(host.textContent).toContain(en["settings.passkeys.empty"]);
});

it("a disabled add button gives its reason", async () => {
  for (const reason of ["signInAgain", "limit", "notHere"] as const) {
    f.list.mockResolvedValue({ ok: true, value: { passkeys: [], canAdd: false, reason } });
    await show(reason);
    expect(button(en["passkey.add"]).disabled).toBe(true);
    expect(host.textContent).toContain(en[`serverError.passkey.${reason}`]);
  }
});

it("adds a passkey and reloads the list; a cancel changes nothing", async () => {
  f.list.mockResolvedValue({ ok: true, value: { passkeys: [], canAdd: true } });
  await show();
  f.add.mockResolvedValueOnce({ ok: false, cancelled: true });
  await act(async () => button(en["passkey.add"]).click()); await flush();
  expect(f.list).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  f.add.mockResolvedValueOnce({ ok: true, value: row });
  f.list.mockResolvedValue({ ok: true, value: { passkeys: [row], canAdd: true } });
  await act(async () => button(en["passkey.add"]).click()); await flush();
  expect(host.textContent).toContain("Work laptop");
});

it("removes only after the person confirms", async () => {
  f.list.mockResolvedValue({ ok: true, value: { passkeys: [row], canAdd: true } });
  f.remove.mockResolvedValue({ ok: true });
  await show();
  const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  vi.stubGlobal("confirm", confirm);
  await act(async () => button(en["settings.passkeys.remove"]).click()); await flush();
  expect(f.remove).not.toHaveBeenCalled();
  f.list.mockResolvedValue({ ok: true, value: { passkeys: [], canAdd: true } });
  await act(async () => button(en["settings.passkeys.remove"]).click()); await flush();
  expect(f.remove).toHaveBeenCalledWith("p1");
  expect(confirm.mock.calls[0]![0]).toContain("Work laptop");
  expect(host.textContent).not.toContain("Work laptop");
});
