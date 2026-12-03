// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../locales/en.json";

vi.mock("posthog-js", () => ({ default: {} }));
const f = vi.hoisted(() => ({ verify: vi.fn(), start: vi.fn(), signIn: vi.fn(), add: vi.fn(), works: vi.fn() }));
vi.mock("../lib/session", async (original) => ({
  ...await original<typeof import("../lib/session")>(),
  startEmailSignIn: f.start, verifyEmailSignIn: f.verify,
  readSessionState: vi.fn().mockResolvedValue({ kind: "unauthenticated", error: "" }),
}));
vi.mock("../lib/passkeys", async (original) => ({ ...await original<typeof import("../lib/passkeys")>(), signInWithPasskey: f.signIn, addPasskey: f.add, passkeysWorkHere: f.works }));
vi.mock("../components/DesktopWorkspaceSwitcher", () => ({ DesktopWorkspaceSwitcher: () => null }));
import { PairPage, passkeysOffered } from "./PairPage";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement, root: Root, replaced: string[];
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const environment = (capabilities: Record<string, unknown>) => vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ environmentId: "e", label: "Home", platform: "linux", version: "1", capabilities }) }));
const show = async () => { await act(async () => root.render(createElement(PairPage, { initialCode: null, initialEmail: "a@b.test" }))); await flush(); };
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === label);
const type = async (id: string, value: string) => {
  const input = host.querySelector<HTMLInputElement>(`#${id}`)!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
};

beforeEach(() => {
  Object.values(f).forEach((mock) => mock.mockReset());
  f.works.mockReturnValue(true);
  replaced = [];
  vi.stubGlobal("location", { replace: (url: string) => replaced.push(url), search: "", protocol: "https:", hostname: "seira.example.com", origin: "https://seira.example.com" });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("offers passkeys only when the server says so and this browser can use them", () => {
  const env = (passkeySignIn?: true) => ({ environmentId: "e", label: "x", platform: "linux", version: "1", capabilities: { remoteSessions: true as const, selfUpdate: "operator" as const, ...(passkeySignIn ? { passkeySignIn } : {}) } });
  expect(passkeysOffered(env(true), true)).toBe(true);
  expect(passkeysOffered(env(true), false)).toBe(false);
  expect(passkeysOffered(env(), true)).toBe(false);
  expect(passkeysOffered(null, true)).toBe(false);
});

it("shows the passkey button in email mode when passkeys are offered", async () => {
  environment({ emailSignIn: true, passkeySignIn: true });
  await show();
  expect(button(en["pair.passkey.signIn"])).toBeTruthy();
});

it.each([
  ["the server does not offer passkeys", { emailSignIn: true }, true],
  ["the browser cannot use passkeys", { emailSignIn: true, passkeySignIn: true }, false],
])("hides the passkey button when %s", async (_why, capabilities, works) => {
  environment(capabilities); f.works.mockReturnValue(works);
  await show();
  expect(host.querySelector("form")).not.toBeNull();
  expect(button(en["pair.passkey.signIn"])).toBeUndefined();
});

it("signs in with a passkey and continues like an email sign-in", async () => {
  environment({ emailSignIn: true, passkeySignIn: true });
  f.signIn.mockResolvedValue({ ok: true, value: null });
  await show();
  await act(async () => button(en["pair.passkey.signIn"])!.click()); await flush();
  expect(f.signIn).toHaveBeenCalledTimes(1);
  expect(replaced).toEqual(["https://seira.example.com/"]);
});

it("a cancelled passkey prompt shows no error", async () => {
  environment({ emailSignIn: true, passkeySignIn: true });
  f.signIn.mockResolvedValue({ ok: false, cancelled: true });
  await show();
  await act(async () => button(en["pair.passkey.signIn"])!.click()); await flush();
  expect(replaced).toEqual([]);
  expect(host.textContent).not.toContain("passkey did not work");
});

async function signInByEmail() {
  environment({ emailSignIn: true, passkeySignIn: true });
  f.start.mockResolvedValue({ ok: true }); f.verify.mockResolvedValue({ ok: true });
  await show();
  await act(async () => button(en["cloudBuy.signIn.send"])!.click()); await flush();
  await type("signin-code", "12345678");
  await act(async () => button(en["pair.signIn"])!.click()); await flush();
}

it("after an email sign-in it offers to add a passkey, and Not now continues", async () => {
  await signInByEmail();
  expect(replaced).toEqual([]);
  expect(host.textContent).toContain(en["pair.passkey.offer"]);
  await act(async () => button(en["pair.passkey.later"])!.click());
  expect(f.add).not.toHaveBeenCalled();
  expect(replaced).toEqual(["https://seira.example.com/"]);
});

it("Add a passkey saves it and continues; a cancel keeps the offer open", async () => {
  await signInByEmail();
  f.add.mockResolvedValueOnce({ ok: false, cancelled: true });
  await act(async () => button(en["passkey.add"])!.click()); await flush();
  expect(replaced).toEqual([]);
  expect(button(en["pair.passkey.later"])).toBeTruthy();
  f.add.mockResolvedValueOnce({ ok: true, value: {} });
  await act(async () => button(en["passkey.add"])!.click()); await flush();
  expect(replaced).toEqual(["https://seira.example.com/"]);
});

it("without passkeys an email sign-in continues at once", async () => {
  environment({ emailSignIn: true });
  f.start.mockResolvedValue({ ok: true }); f.verify.mockResolvedValue({ ok: true });
  await show();
  await act(async () => button(en["cloudBuy.signIn.send"])!.click()); await flush();
  await type("signin-code", "12345678");
  await act(async () => button(en["pair.signIn"])!.click()); await flush();
  expect(replaced).toEqual(["https://seira.example.com/"]);
});

it.each(["//evil.example", "/\\evil.example", "javascript:alert(1)", "https://evil.example", "/%2F%2Fevil.example"])(
  "an email sign-in with next %j stays on this origin", async (next) => {
    vi.stubGlobal("location", { replace: (url: string) => replaced.push(url), search: `?next=${encodeURIComponent(next)}`, protocol: "https:", hostname: "seira.example.com", origin: "https://seira.example.com" });
    environment({ emailSignIn: true });
    f.start.mockResolvedValue({ ok: true }); f.verify.mockResolvedValue({ ok: true });
    await show();
    await act(async () => button(en["cloudBuy.signIn.send"])!.click()); await flush();
    await type("signin-code", "12345678");
    await act(async () => button(en["pair.signIn"])!.click()); await flush();
    expect(replaced).toHaveLength(1);
    expect(new URL(replaced[0], "https://seira.example.com").origin).toBe("https://seira.example.com");
  });
