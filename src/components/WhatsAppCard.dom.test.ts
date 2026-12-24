// @vitest-environment happy-dom
import { act, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { WhatsAppInstall, WhatsAppInstallView } from "../../shared/whatsapp-app";
import type { WhatsAppImport } from "../../shared/whatsapp-import";

const advanced = vi.hoisted(() => ({ on: false }));
const admin = vi.hoisted(() => ({ value: true as boolean | null }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => admin.value }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => advanced.on }));

const { WhatsAppAppsCard, WhatsAppCard } = await import("./WhatsAppCard");
const { WHATSAPP_IMPORT_POLL_MS, WHATSAPP_IMPORT_SLOW_POLL_MS } = await import("@/lib/whatsapp-imports");
const { WHATSAPP_INSTALL_POLL_MS, WHATSAPP_INSTALL_RETRY_MS } = await import("@/lib/whatsapp-install");

let host: HTMLDivElement;
let root: Root;
const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const text = () => host.textContent ?? "";
const buttons = () => [...host.querySelectorAll("button")].map((button) => button.textContent);

function show(state: WhatsAppInstall, handlers: { onInstall?: () => void; onInstallFromFile?: (file: File) => void; onLink?: () => void; onOpenNumbers?: () => void } = {}) {
  flushSync(() => root.render(createElement(WhatsAppCard, { state, advanced: advanced.on, onInstall: handlers.onInstall ?? (() => {}), onInstallFromFile: handlers.onInstallFromFile ?? (() => {}), ...(handlers.onLink ? { onLink: handlers.onLink } : {}), ...(handlers.onOpenNumbers ? { onOpenNumbers: handlers.onOpenNumbers } : {}) })));
}

beforeEach(() => {
  setLocale("en");
  advanced.on = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("the WhatsApp card in Apps", () => {
  it("offers one Install button with the size, and says where it installs", () => {
    const onInstall = vi.fn();
    show({ phase: "idle", totalMb: 14 }, { onInstall });
    expect(text()).toContain("Chat with customers from your own number");
    expect(text()).toContain("Installs on This computer");
    expect(buttons()).toEqual(["Install · 14 MB"]);
    host.querySelector("button")?.click();
    expect(onInstall).toHaveBeenCalledTimes(1);
  });

  it("shows the download in MB with a progress bar that screen readers can read", () => {
    show({ phase: "installing", step: "download", doneMb: 8.2, totalMb: 14 });
    expect(text()).toContain("Installing… 8.2 of 14 MB");
    const bar = $("[role=progressbar]");
    expect(bar?.getAttribute("aria-label")).toBe("Installing WhatsApp");
    expect(bar?.getAttribute("aria-valuenow")).toBe("59");
    expect($("[aria-current=step]")?.textContent).toBe("Download");
    expect(buttons()).toEqual([]);
  });

  it("says Checking and then Starting, and marks the step it is on", () => {
    show({ phase: "installing", step: "check", doneMb: 14, totalMb: 14 });
    expect(text()).toContain("Checking…");
    expect($("[aria-current=step]")?.textContent).toBe("Check");
    show({ phase: "installing", step: "start", doneMb: 14, totalMb: 14 });
    expect(text()).toContain("Starting…");
    expect($("[aria-current=step]")?.textContent).toBe("Start");
    expect($("[role=progressbar]")?.getAttribute("aria-valuenow")).toBe("100");
  });

  it("shows the error inline with Try again, and no file choice in Simple", () => {
    const onInstall = vi.fn();
    show({ phase: "failed", reason: "download", totalMb: 14 }, { onInstall });
    expect($("[role=alert]")?.textContent).toBe("Couldn't download WhatsApp. Check that this computer is online, then try again.");
    expect(buttons()).toEqual(["Try again"]);
    host.querySelector("button")?.click();
    expect(onInstall).toHaveBeenCalledTimes(1);
  });

  it("adds Install from a file in Advanced mode only", () => {
    advanced.on = true;
    show({ phase: "failed", reason: "download", totalMb: 14 });
    expect(buttons()).toEqual(["Try again", "Install from a file…"]);
  });

  it("starts the install from a file only when a file is chosen", () => {
    advanced.on = true;
    const onInstallFromFile = vi.fn();
    show({ phase: "failed", reason: "download", totalMb: 14 }, { onInstallFromFile });
    const input = $<HTMLInputElement>("input[type=file]");
    expect(input).not.toBeNull();
    input?.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onInstallFromFile).not.toHaveBeenCalled();
    const file = new File(["x"], "a.bin");
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input?.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onInstallFromFile.mock.calls).toEqual([[file]]);
  });

  it("uses the shorter error when the check fails", () => {
    show({ phase: "failed", reason: "check", totalMb: 14 });
    expect($("[role=alert]")?.textContent).toBe("Couldn't install WhatsApp. Try again.");
  });

  it("shows an installed card without a button when nothing can be linked", () => {
    show({ phase: "installed" });
    expect(text()).toContain("Installed on This computer");
    expect(buttons()).toEqual([]);
  });

  it("offers Link a number once installed, and only then", () => {
    const onLink = vi.fn();
    show({ phase: "installed" }, { onLink });
    expect(buttons()).toEqual(["Link a number"]);
    host.querySelector("button")?.click();
    expect(onLink).toHaveBeenCalledTimes(1);
    show({ phase: "idle", totalMb: 14 }, { onLink });
    expect(buttons()).toEqual(["Install · 14 MB"]);
  });

  it("offers Numbers next to Link a number once installed, and only then", () => {
    const onOpenNumbers = vi.fn();
    show({ phase: "installed" }, { onLink: () => {}, onOpenNumbers });
    expect(buttons()).toEqual(["Numbers", "Link a number"]);
    host.querySelector("button")?.click();
    expect(onOpenNumbers).toHaveBeenCalledTimes(1);
    show({ phase: "idle", totalMb: 14 }, { onLink: () => {}, onOpenNumbers });
    expect(buttons()).toEqual(["Install · 14 MB"]);
  });

  it("never names the engine, a process, a port, a session or an internal id", () => {
    const states: WhatsAppInstall[] = [
      { phase: "idle", totalMb: 14 },
      { phase: "installing", step: "download", doneMb: 3, totalMb: 14 },
      { phase: "installing", step: "start", doneMb: 14, totalMb: 14 },
      { phase: "failed", reason: "download", totalMb: 14 },
      { phase: "failed", reason: "check", totalMb: 14 },
      { phase: "installed" },
    ];
    advanced.on = true;
    for (const state of states) {
      show(state);
      expect(text()).not.toMatch(/engine|sidecar|binary|process|session|\bJID\b|device id|\bport\b|server|whatsmeow|seira-wa/i);
    }
  });
});

describe("the WhatsApp card on the install routes", () => {
  type Answer = { status: number; body: unknown };
  /** What the test server says next: `view` answers a read, `post` answers a request that starts an install. */
  let view: WhatsAppInstallView | Error | Answer;
  let post: () => Promise<Answer>;
  let requests: { method: string; path: string; init: RequestInit }[];
  const onShown = vi.fn();

  /** The imports that the test server knows, and how it answers when a card is closed. */
  let imports: WhatsAppImport[];
  let closeStatus: number;
  /** The linked numbers that the test server knows. */
  let numbers: object[];
  const reads = () => requests.filter((request) => request.method === "GET" && request.path === "/api/whatsapp/install").length;
  const importReads = () => requests.filter((request) => request.path === "/api/whatsapp/imports").length;
  const card = () => $("[data-whatsapp-import]");
  const posts = () => requests.filter((request) => request.method === "POST");
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const click = (label: string) => act(async () => { [...host.querySelectorAll("button")].find((button) => button.textContent === label)!.click(); });
  const open = () => act(async () => { root.render(createElement(WhatsAppAppsCard, { onShown, bots: [], sections: [] })); });
  const choose = (file: File) => act(async () => {
    const input = $<HTMLInputElement>("input[type=file]")!;
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const failedDownload: WhatsAppInstallView = { phase: "failed", reason: "download", totalMb: 21.5 };

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    admin.value = true;
    requests = [];
    imports = [];
    numbers = [];
    closeStatus = 200;
    onShown.mockReset();
    post = async () => { throw new Error("this test starts no install"); };
    vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      requests.push({ method, path, init });
      if (path.endsWith("/import")) return new Response(JSON.stringify({ ok: true }), { status: closeStatus, headers: { "content-type": "application/json" } });
      if (path === "/api/whatsapp/imports") return new Response(JSON.stringify({ imports }), { status: 200, headers: { "content-type": "application/json" } });
      if (path.startsWith("/api/whatsapp/numbers/") && path.includes("/chats?")) return new Response(JSON.stringify({ chats: [], more: false }), { status: 200, headers: { "content-type": "application/json" } });
      if (path === "/api/whatsapp/numbers") return new Response(JSON.stringify({ numbers }), { status: 200, headers: { "content-type": "application/json" } });
      const answer = method === "POST" ? await post() : view;
      if (answer instanceof Error) throw answer;
      const { status, body } = "status" in answer ? answer : { status: 200, body: answer };
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    });
  });
  afterEach(() => {
    act(() => root.render(null));
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows the size that was reported, then the progress, then the installed card, and reads no more", async () => {
    view = { phase: "idle", totalMb: 21.5 };
    await open();
    expect(buttons()).toEqual(["Install · 21.5 MB"]);
    expect(onShown).toHaveBeenLastCalledWith(true);
    await pass(60_000);
    expect(reads()).toBe(1);

    view = { phase: "installing", step: "download", doneMb: 0, totalMb: 21.5 };
    post = async () => ({ status: 202, body: view });
    await click("Install · 21.5 MB");
    expect(posts().map((request) => request.path)).toEqual(["/api/whatsapp/install"]);
    expect(new Headers(posts()[0]!.init.headers).get("content-type")).toBe("application/json");

    view = { phase: "installing", step: "download", doneMb: 8.2, totalMb: 21.5 };
    await pass(WHATSAPP_INSTALL_POLL_MS);
    expect(text()).toContain("Installing… 8.2 of 21.5 MB");
    view = { phase: "installing", step: "check", doneMb: 21.5, totalMb: 21.5 };
    await pass(WHATSAPP_INSTALL_POLL_MS);
    expect(text()).toContain("Checking…");
    view = { phase: "installed" };
    await pass(WHATSAPP_INSTALL_POLL_MS);
    expect(buttons()).toEqual(["Numbers", "Link a number"]);
    const ended = reads();
    await pass(60_000);
    expect(reads()).toBe(ended);
  });

  it("opens the page with the numbers of the server, and links a signed out one again", async () => {
    view = { phase: "installed" };
    await open();
    numbers = [{ id: "n1", name: "Shop", phone: "+15550100101", status: { state: "signed_out" }, holders: [], rules: [], groups: "mentioned", privateCount: 0, dailyLimit: 30 }];
    await click("Numbers");
    expect(requests.at(-1)).toMatchObject({ method: "GET", path: "/api/whatsapp/numbers" });
    const press = (find: string) => act(async () => { [...document.body.querySelectorAll<HTMLElement>("button")].find((button) => button.textContent!.includes(find))!.click(); });
    await press("Shop");
    post = async () => ({ status: 201, body: { id: "L1", phase: "waiting" } });
    await press("Link again");
    expect(document.body.textContent).toContain("Link Shop again");
    expect(JSON.parse(String(posts().at(-1)!.init.body))).toEqual({ method: "qr", number: "n1" });
  });

  it("shows progress at once, before the start has an answer, and reads nothing in that time", async () => {
    view = { phase: "idle", totalMb: 21.5 };
    await open();
    post = () => new Promise(() => {});
    await click("Install · 21.5 MB");
    expect(text()).toContain("Installing… 0 of 21.5 MB");
    await pass(60_000);
    expect(reads()).toBe(1);
  });

  it("shows a failed download inline with Try again, which starts a new install", async () => {
    view = { phase: "installing", step: "download", doneMb: 3, totalMb: 21.5 };
    await open();
    view = failedDownload;
    await pass(WHATSAPP_INSTALL_POLL_MS);
    expect($("[role=alert]")?.textContent).toBe("Couldn't download WhatsApp. Check that this computer is online, then try again.");
    expect(buttons()).toEqual(["Try again"]);
    view = { phase: "installing", step: "download", doneMb: 1, totalMb: 21.5 };
    post = async () => ({ status: 202, body: view });
    await click("Try again");
    expect(text()).toContain("Installing… 1 of 21.5 MB");
    expect($("[role=alert]")).toBeNull();
  });

  it("offers Install from a file in Advanced after a failed download, and sends the chosen file", async () => {
    advanced.on = true;
    view = failedDownload;
    await open();
    expect(buttons()).toEqual(["Try again", "Install from a file…"]);
    let answer: (answer: Answer) => void = () => {};
    post = () => new Promise((resolve) => { answer = resolve; });
    const file = new File(["synthetic"], "build.bin");
    await choose(file);
    expect(text()).toContain("Checking…");
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({ path: "/api/whatsapp/install/file", init: { body: file } });
    expect(new Headers(posts()[0]!.init.headers).get("content-type")).toBe("application/octet-stream");
    view = { phase: "installed" };
    await act(async () => answer({ status: 200, body: view }));
    expect(text()).toContain("Installed on This computer");
  });

  it("shows the check error for a file that is refused", async () => {
    advanced.on = true;
    view = failedDownload;
    await open();
    view = { phase: "failed", reason: "check", totalMb: 21.5 };
    post = async () => ({ status: 422, body: { error: "Couldn't install WhatsApp. Try again.", code: "check" } });
    await choose(new File(["wrong"], "wrong.bin"));
    expect($("[role=alert]")?.textContent).toBe("Couldn't install WhatsApp. Try again.");
    expect(buttons()).toEqual(["Try again", "Install from a file…"]);
  });

  it("shows an error when the request to install never arrives", async () => {
    view = { phase: "idle", totalMb: 21.5 };
    await open();
    post = async () => { throw new TypeError("offline"); };
    await click("Install · 21.5 MB");
    expect($("[role=alert]")?.textContent).toBe("Couldn't install WhatsApp. Try again.");
    expect(buttons()).toEqual(["Try again"]);
  });

  it("shows the run of another window when a second start is refused", async () => {
    view = { phase: "idle", totalMb: 21.5 };
    await open();
    view = { phase: "installing", step: "check", doneMb: 21.5, totalMb: 21.5 };
    post = async () => ({ status: 409, body: { error: "busy", code: "busy" } });
    await click("Install · 21.5 MB");
    expect(text()).toContain("Checking…");
    expect($("[role=alert]")).toBeNull();
  });

  it("shows no card when this computer has no build", async () => {
    view = { phase: "unavailable" };
    await open();
    expect(reads()).toBe(1);
    expect(host.innerHTML).toBe("");
    expect(onShown).toHaveBeenLastCalledWith(false);
    await pass(60_000);
    expect(reads()).toBe(1);
  });

  it.each([false, null])("shows no Install button and asks for nothing when the person is not known to be an admin (%s)", async (value) => {
    admin.value = value;
    view = { phase: "idle", totalMb: 21.5 };
    await open();
    expect(buttons()).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("shows no card when the read is refused, and does not ask again", async () => {
    view = { status: 403, body: { error: "Only an admin can change WhatsApp.", code: "forbidden" } };
    await open();
    await pass(60_000);
    expect(host.innerHTML).toBe("");
    expect(requests.filter((request) => request.path === "/api/whatsapp/install")).toHaveLength(1);
  });

  it("shows the progress of an install that already runs when the card opens", async () => {
    view = { phase: "installing", step: "download", doneMb: 6.4, totalMb: 21.5 };
    await open();
    expect(text()).toContain("Installing… 6.4 of 21.5 MB");
    expect(posts()).toEqual([]);
    view = { phase: "installed" };
    await pass(WHATSAPP_INSTALL_POLL_MS);
    expect(text()).toContain("Installed on This computer");
  });

  it("counts the older messages while they come in, says when they are in, and then reads no more", async () => {
    view = { phase: "installed" };
    imports = [{ number: "n1", state: "running", messages: 1240, chats: 38 }];
    await open();
    expect(card()?.getAttribute("data-whatsapp-import")).toBe("running");
    expect($("[role=status]")?.textContent).toBe("Importing older messages");
    expect(card()?.textContent).toContain("Messages: 1,240 · Chats: 38");
    expect(card()?.textContent).toContain("The import goes on in the background.");
    imports = [{ number: "n1", state: "stopped", messages: 1300, chats: 38 }];
    await pass(WHATSAPP_IMPORT_POLL_MS);
    expect($("[role=status]")?.textContent).toBe("No older messages are arriving");
    imports = [{ number: "n1", state: "done", messages: 5000, chats: 40 }];
    await pass(WHATSAPP_IMPORT_POLL_MS);
    expect(card()?.getAttribute("data-whatsapp-import")).toBe("stopped");
    await pass(WHATSAPP_IMPORT_SLOW_POLL_MS);
    expect($("[role=status]")?.textContent).toBe("Older messages imported");
    expect(card()?.textContent).toContain("Messages: 5,000 · Chats: 40");
    const ended = importReads();
    await pass(120_000);
    expect(importReads()).toBe(ended);
    expect(text()).not.toMatch(/engine|process|session|server|\bn1\b/i);
  });

  it("closes the card of one number for good while the import goes on", async () => {
    view = { phase: "installed" };
    imports = [{ number: "n2", state: "running", messages: 1, chats: 1 }, { number: "n1", state: "done", messages: 2, chats: 1 }];
    await open();
    expect(host.querySelectorAll("[data-whatsapp-import]")).toHaveLength(2);
    await act(async () => { $<HTMLButtonElement>("[aria-label='Close the import status']")!.click(); });
    expect(requests.at(-1)).toMatchObject({ method: "DELETE", path: "/api/whatsapp/numbers/n2/import" });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect([...host.querySelectorAll("[data-whatsapp-import]")].map((row) => row.getAttribute("data-whatsapp-import"))).toEqual(["done"]);
  });

  it("shows the card again when it could not be closed", async () => {
    view = { phase: "installed" };
    imports = [{ number: "n1", state: "done", messages: 2, chats: 1 }];
    closeStatus = 500;
    await open();
    await act(async () => { $<HTMLButtonElement>("[aria-label='Close the import status']")!.click(); });
    await pass(0);
    expect(card()).not.toBeNull();
  });

  it("shows the card at once on the Numbers page that opens after a link", async () => {
    view = { phase: "installed" };
    await open();
    expect(card()).toBeNull();
    post = async () => ({ status: 201, body: { id: "L1", phase: "linked", number: "n9", phone: "+15550100505" } });
    await click("Link a number");
    imports = [{ number: "n9", state: "running", messages: 0, chats: 0 }];
    await act(async () => { document.querySelector("[data-whatsapp-link]")!.parentElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    await pass(0);
    expect(document.querySelector("[data-whatsapp-link]")).toBeNull();
    expect(document.querySelector("[role=dialog] [data-whatsapp-import=running]")).not.toBeNull();
    expect(document.querySelectorAll("[data-whatsapp-import]")).toHaveLength(1);
  });

  it("drops the card of a removed number at once, and Undo brings it back", async () => {
    view = { phase: "installed" };
    imports = [{ number: "n7", state: "done", messages: 2, chats: 1 }, { number: "n8", state: "done", messages: 3, chats: 1 }];
    numbers = ["n7", "n8"].map((id) => ({ id, name: `Shop ${id}`, phone: "+15550100505", status: { state: "connected" }, holders: [], rules: [], groups: "never", privateCount: 0, dailyLimit: 30 }));
    await open();
    await click("Numbers");
    await pass(0);
    const cards = () => document.querySelectorAll("[data-whatsapp-import]").length;
    const inPage = (find: (button: HTMLButtonElement) => boolean) => act(async () => { [...document.querySelectorAll("button")].find(find)!.click(); });
    const remove = async () => {
      await inPage((button) => button.textContent!.includes("Shop n7"));
      await inPage((button) => button.getAttribute("aria-label") === "Number options");
      await inPage((button) => button.textContent === "Remove number");
    };
    expect(cards()).toBe(2);
    const before = importReads();
    await remove();
    expect(cards()).toBe(1);
    expect(importReads()).toBe(before);
    await inPage((button) => button.textContent === "Undo");
    expect(cards()).toBe(2);
    await remove();
    await pass(11_000);
    expect(requests.some(({ method, path }) => method === "DELETE" && path === "/api/whatsapp/numbers/n7")).toBe(true);
    expect(cards()).toBe(1);
  });

  it("looks once more when the import is gone for a moment, and not again after that", async () => {
    view = { phase: "installed" };
    const running: WhatsAppImport[] = [{ number: "n1", state: "running", messages: 2, chats: 1 }];
    imports = running;
    await open();
    imports = [];
    await pass(WHATSAPP_IMPORT_POLL_MS);
    expect(card()).toBeNull();
    imports = running;
    await pass(WHATSAPP_IMPORT_SLOW_POLL_MS);
    expect(card()).not.toBeNull();
    imports = [];
    await pass(WHATSAPP_IMPORT_POLL_MS + WHATSAPP_IMPORT_SLOW_POLL_MS);
    const ended = importReads();
    await pass(120_000);
    expect(importReads()).toBe(ended);
  });

  it("asks for no import before WhatsApp is installed", async () => {
    view = { phase: "idle", totalMb: 21.5 };
    await open();
    await pass(60_000);
    expect(importReads()).toBe(0);
  });

  it("finds an install from another window when this window gets the focus", async () => {
    view = { phase: "idle", totalMb: 21.5 };
    await open();
    view = { phase: "installing", step: "download", doneMb: 2, totalMb: 21.5 };
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(text()).toContain("Installing… 2 of 21.5 MB");
  });

  it("keeps the progress through a read that fails, and tries again", async () => {
    view = { phase: "installing", step: "download", doneMb: 6.4, totalMb: 21.5 };
    await open();
    view = new TypeError("offline");
    await pass(WHATSAPP_INSTALL_POLL_MS);
    expect(text()).toContain("Installing… 6.4 of 21.5 MB");
    view = { phase: "installed" };
    await pass(WHATSAPP_INSTALL_RETRY_MS);
    expect(text()).toContain("Installed on This computer");
  });

  it("stops reading when the card leaves the screen", async () => {
    view = { phase: "installing", step: "download", doneMb: 6.4, totalMb: 21.5 };
    await open();
    const before = reads();
    await act(async () => { root.render(null); });
    await pass(60_000);
    window.dispatchEvent(new Event("focus"));
    expect(reads()).toBe(before);
  });
});
