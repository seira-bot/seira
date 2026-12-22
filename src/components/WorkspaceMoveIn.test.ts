// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { readMoveCode, writeMoveCode } from "@/lib/workspace-move-code";

const mocks = vi.hoisted(() => ({ api: vi.fn(), address: null as string | null }));
vi.mock("@/state/store", () => ({ api: mocks.api, useStore: () => ({ dispatch: () => {} }) }));
vi.mock("@/lib/workspace-move-code", async (original) => ({ ...await original<typeof import("@/lib/workspace-move-code")>(), moveOutAddress: () => mocks.address }));
import { WorkspaceBackupSettings } from "./WorkspaceBackupSettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const MOVE = "/api/workspace-backup/move-in";
const code = { address: "https://old.example.com", id: "11111111-2222-4333-8444-555555555555", token: "secret_token-1", sha256: "a".repeat(64) };
const summary = { format: "seira.workspace-backup", version: 1, id: "archive", createdAt: "2026-09-11T00:00:00Z", appVersion: "0.1.71", files: 9, directories: 3, bytes: 1234, bots: 2, groups: 1, threads: 4, messages: 8, warnings: [], exclusions: [] };
const refused = (message: string, status: number) => Object.assign(new Error(message), { status });
/** Replies by "METHOD path". A function runs each time. */
let replies: Record<string, unknown>;
let host: HTMLDivElement, root: Root;

const text = () => document.body.textContent ?? "";
const one = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const calls = (key: string) => mocks.api.mock.calls.filter(([path, init]) => `${init?.method ?? "GET"} ${path}` === key);
const click = (selector: string) => act(async () => { one(selector).click(); });
const press = (label: string) => act(async () => { [...document.querySelectorAll("button")].find((button) => button.textContent === label)!.click(); });
const set = (selector: string, value: string, at = 0) => act(async () => {
  const input = document.querySelectorAll<HTMLInputElement>(selector)[at]!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const submit = (selector: string) => act(async () => { one<HTMLFormElement>(selector).requestSubmit(); });
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
const mount = () => act(async () => { root = createRoot(host); root.render(createElement(WorkspaceBackupSettings)); });

beforeEach(() => {
  setLocale("en");
  vi.useFakeTimers();
  mocks.address = null;
  replies = { "GET /api/workspace-backup/status": { busy: false }, [`POST ${MOVE}`]: { id: "pull-1" }, [`DELETE ${MOVE}/pull-1`]: { ended: true } };
  mocks.api.mockReset().mockImplementation(async (path: string, init?: { method?: string }) => {
    const key = `${init?.method ?? "GET"} ${path}`;
    const reply = replies[key];
    const value = typeof reply === "function" ? reply() : reply;
    if (value === undefined) throw refused(`no reply for ${key}`, 500);
    if (value instanceof Error) throw value;
    return value;
  });
  host = document.createElement("div"); document.body.append(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; vi.useRealTimers(); });

const enter = async () => {
  await click("[data-backup-move-in]");
  await set("[data-move-in-code]", writeMoveCode(code));
};

describe("Move in from another server", () => {
  it("fills in the address, shows the download, then the check, and asks for the password when the file is here", async () => {
    await mount();
    await enter();
    expect(one<HTMLInputElement>("[data-move-in-address]").value).toBe("https://old.example.com");
    replies[`GET ${MOVE}/pull-1`] = { state: "pulling", received: 0, total: null };
    await submit("[data-move-in-form]");
    expect(JSON.parse(calls(`POST ${MOVE}`)[0][1].body)).toEqual(code);
    expect(text()).toContain("Connecting to the old server…");
    replies[`GET ${MOVE}/pull-1`] = { state: "pulling", received: 1024 ** 2, total: 4 * 1024 ** 2 };
    await tick();
    expect(text()).toContain("Downloading 1.0 MB of 4.0 MB (25%)");
    expect(one("[role=progressbar]").getAttribute("aria-valuenow")).toBe("25");
    replies[`GET ${MOVE}/pull-1`] = { state: "pulling", received: 4 * 1024 ** 2, total: 4 * 1024 ** 2 };
    await tick();
    expect(text()).toContain("Checking the backup…");
    replies[`GET ${MOVE}/pull-1`] = { state: "ready", received: 4 * 1024 ** 2, total: 4 * 1024 ** 2 };
    await tick();
    expect(text()).toContain("The backup arrived from your old server.");
    expect(document.querySelector("input[type=file]")).toBeNull();
    replies["POST /api/workspace-backup/preview"] = { id: "stage-1", summary };
    await set("#backup-import input[type=password]", "correct horse battery");
    await submit("#backup-import");
    expect(JSON.parse(calls("POST /api/workspace-backup/preview")[0][1].body)).toEqual({ id: "pull-1", password: "correct horse battery" });
    expect(text()).toContain("Validated backup");
    expect(document.body.innerHTML + JSON.stringify({ ...localStorage })).not.toContain(code.token);
  });

  it("shows the server's refusal of an address and keeps the form", async () => {
    await mount();
    await enter();
    await set("[data-move-in-address]", "http://192.0.2.1");
    replies[`POST ${MOVE}`] = refused("That address does not use https, so the backup was not pulled from it.", 400);
    await submit("[data-move-in-form]");
    expect(one("[role=alert]").textContent).toBe("That address does not use https, so the backup was not pulled from it.");
    expect(one<HTMLInputElement>("[data-move-in-address]").value).toBe("http://192.0.2.1");
  });

  it("sends nothing for text that is not a whole code", async () => {
    await mount();
    await click("[data-backup-move-in]");
    await set("[data-move-in-code]", writeMoveCode(code).slice(0, 60));
    await set("[data-move-in-address]", "https://old.example.com");
    await submit("[data-move-in-form]");
    expect(one("[role=alert]").textContent).toContain("not a complete move code");
    expect(calls(`POST ${MOVE}`)).toHaveLength(0);
  });

  it("shows why a pull failed, once, and offers the form again", async () => {
    await mount();
    await enter();
    replies[`GET ${MOVE}/pull-1`] = { state: "failed", received: 5, total: 9, error: "The backup that arrived does not match." };
    await submit("[data-move-in-form]");
    expect(one("[role=alert]").textContent).toBe("The backup that arrived does not match.");
    expect(document.querySelector("[data-move-in-form]")).not.toBeNull();
    expect(calls(`DELETE ${MOVE}/pull-1`)).toHaveLength(1);
  });

  it("finds a running pull after a reload, survives a lost answer, and waits on the row until the person continues", async () => {
    replies["GET /api/workspace-backup/status"] = { busy: false, moveInId: "pull-1" };
    replies[`GET ${MOVE}/pull-1`] = { state: "pulling", received: 1, total: 2 };
    await mount();
    expect(text()).toContain("(50%)");
    replies[`GET ${MOVE}/pull-1`] = new TypeError("Failed to fetch");
    await tick();
    expect(document.querySelector("[role=alert]")).toBeNull();
    replies[`GET ${MOVE}/pull-1`] = { state: "ready", received: 2, total: 2 };
    await tick();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(document.querySelector("[data-move-in-arrived]")).not.toBeNull();
    await click("[data-backup-move-in]");
    expect(document.querySelector("#backup-import")).not.toBeNull();
    replies["POST /api/workspace-backup/preview"] = refused("This backup has expired.", 404);
    await set("#backup-import input[type=password]", "correct horse battery");
    await submit("#backup-import");
    expect(one("#backup-import [role=alert]").textContent).toBe("That backup is no longer on this server. Start the move again.");
  });

  const arrived = async () => {
    replies["GET /api/workspace-backup/status"] = { busy: false, moveInId: "pull-1" };
    replies[`GET ${MOVE}/pull-1`] = { state: "ready", received: 2, total: 2 };
    await mount();
    await click("[data-backup-move-in]");
    await set("#backup-import input[type=password]", "correct horse battery");
  };

  it("discards a backup that arrived, so another code can be entered", async () => {
    await arrived();
    await click("[data-move-in-discard]");
    expect(calls(`DELETE ${MOVE}/pull-1`)).toHaveLength(1);
    await click("[data-backup-move-in]");
    expect(document.querySelector("[data-move-in-form]")).not.toBeNull();
  });

  it("keeps the checked backup when its dialog closes, also during the check, and never shows it as a chosen file", async () => {
    await arrived();
    let release!: (value: unknown) => void;
    replies["POST /api/workspace-backup/preview"] = () => new Promise((resolve) => { release = resolve; });
    await submit("#backup-import");
    await press("Cancel");
    expect(document.querySelector("[role=dialog]")).toBeNull();
    await act(async () => { release({ id: "stage-1", summary }); });
    expect(text()).toContain("Validated backup");
    expect(document.querySelector("input[type=file]")).toBeNull();
    await press("Cancel");
    await click("[data-backup-move-in]");
    expect(text()).toContain("Replace installation");
    await press("Cancel");
    await click("[data-backup-import]");
    expect(text()).not.toContain("Replace installation");
    await press("Cancel");
    await click("[data-backup-move-in]");
    expect(text()).toContain("Replace installation");
    replies[`DELETE ${MOVE}/stage-1`] = { ended: true };
    await click("[data-move-in-discard]");
    expect(calls(`DELETE ${MOVE}/stage-1`)).toHaveLength(1);
    await click("[data-backup-move-in]");
    expect(document.querySelector("[data-move-in-form]")).not.toBeNull();
  });

  it("shows on the row why a start was refused after the dialog closed", async () => {
    await mount();
    await enter();
    let refuse!: (cause: Error) => void;
    replies[`POST ${MOVE}`] = () => new Promise((_resolve, reject) => { refuse = reject; });
    await submit("[data-move-in-form]");
    await press("Cancel");
    await act(async () => { refuse(refused("The address of that server could not be found.", 400)); });
    expect(one("[role=alert]").textContent).toBe("The address of that server could not be found.");
  });

  it("does not offer a file that Stop is deleting", async () => {
    replies[`GET ${MOVE}/pull-1`] = { state: "pulling", received: 1, total: 2 };
    await mount();
    await enter();
    await submit("[data-move-in-form]");
    let deleted!: (value: unknown) => void;
    replies[`DELETE ${MOVE}/pull-1`] = () => new Promise((resolve) => { deleted = resolve; });
    replies[`GET ${MOVE}/pull-1`] = { state: "ready", received: 2, total: 2 };
    await click("[data-move-in-stop]");
    await tick();
    expect(document.querySelector("#backup-import")).toBeNull();
    await act(async () => { deleted({ ended: true }); });
    expect(document.querySelector("[data-move-in-form]")).not.toBeNull();
  });

  it("stops a pull", async () => {
    replies[`GET ${MOVE}/pull-1`] = { state: "pulling", received: 1, total: 2 };
    await mount();
    await enter();
    await submit("[data-move-in-form]");
    await click("[data-move-in-stop]");
    expect(calls(`DELETE ${MOVE}/pull-1`)).toHaveLength(1);
    expect(document.querySelector("[data-move-in-form]")).not.toBeNull();
  });
});

describe("Move to another server", () => {
  const fill = async () => {
    await click("[data-backup-export]");
    if (document.querySelector("[data-backup-move-out]")) await click("[data-backup-move-out]");
    await set("#backup-export input[type=password]", "correct horse battery", 0);
    await set("#backup-export input[type=password]", "correct horse battery", 1);
  };
  beforeEach(() => { replies["POST /api/workspace-backup/export"] = { id: code.id, filename: "x.seirabackup", sha256: code.sha256 }; });

  it("gives a code that holds what the new server needs, and downloads nothing", async () => {
    mocks.address = code.address;
    replies["POST /api/workspace-backup/move-out"] = { token: code.token };
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click");
    await mount();
    await fill();
    await press("Make move code");
    expect(readMoveCode(one<HTMLInputElement>("[data-move-code]").value)).toEqual(code);
    expect(download).not.toHaveBeenCalled();
    expect(JSON.stringify({ ...localStorage })).not.toContain(code.token);
  });

  it("keeps the form with the reason when no code can be made", async () => {
    mocks.address = code.address;
    replies["POST /api/workspace-backup/move-out"] = refused("This server cannot hand a backup to a new server.", 404);
    await mount();
    await fill();
    await press("Make move code");
    expect(one("#backup-export [role=alert]").textContent).toBe("This server cannot hand a backup to a new server.");
    expect(document.querySelector("[data-move-code]")).toBeNull();
  });

  it("offers no code where the page has no https address", async () => {
    await mount();
    await click("[data-backup-export]");
    expect(document.querySelector("[data-backup-move-out]")).toBeNull();
  });
});
