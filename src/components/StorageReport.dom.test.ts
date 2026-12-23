// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({ answers: new Map<string, unknown>(), read: [] as string[] }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: async (path: string, init?: RequestInit) => {
    fixture.read.push(init?.method ? `${init.method} ${path}` : path);
    if (init?.method) path = `${init.method} ${path}`;
    const answer = fixture.answers.get(path);
    if (answer instanceof Error) throw answer;
    return answer;
  },
  useStore: () => ({ state: { config: null }, dispatch: () => {} }),
}));

const { BotStorageCard, StorageReportSettings } = await import("./StorageReport");
const { storageSize } = await import("./storage-size");

const MB = 1024 * 1024;
const alpha = { botId: "alpha", name: "Alpha", botFolderBytes: 314 * MB, threadFilesBytes: 1586 * MB, engineSessionsBytes: 2 * MB, totalBytes: 1902 * MB };
const beta = { botId: "beta", name: "Beta", botFolderBytes: 2048, threadFilesBytes: 0, engineSessionsBytes: 0, totalBytes: 2048 };

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const mount = async (element: ReturnType<typeof createElement>) => { flushSync(() => root.render(element)); await settle(); };

beforeEach(() => {
  setLocale("en");
  fixture.answers.clear();
  fixture.read = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

describe("StorageReportSettings", () => {
  it("lists each bot in the order the server gives, biggest first, with its split, then the space no bot owns", async () => {
    fixture.answers.set("/api/storage", { bots: [alpha, beta], updaterBytes: 540 * MB, tmpBytes: 0, measuredAt: 1 });
    await mount(createElement(StorageReportSettings));
    const rows = [...host.querySelectorAll("[data-storage-bot]")].map((row) => row.getAttribute("data-storage-bot"));
    expect(rows).toEqual(["alpha", "beta"]);
    expect(host.querySelector("[data-storage-bot=alpha]")!.textContent).toContain("Bot folder 314 MB · Thread files 1.5 GB · Engine sessions 2 MB");
    expect(host.querySelector("[data-storage-bot=alpha]")!.textContent).toContain("1.9 GB");
    expect(host.querySelector("[data-storage-other=updater]")!.textContent).toBe("Old update downloads540 MB");
    expect(host.querySelector("[data-free-space]")).toBeNull();
    expect(host.querySelector("[data-storage-other=tmp]")!.textContent).toBe("Temporary files0 B");
  });

  const report = (updaterBytes: number, tmpBytes: number) => ({ bots: [alpha], updaterBytes, tmpBytes, measuredAt: updaterBytes + tmpBytes });
  const press = async (kind: string) => { host.querySelector<HTMLButtonElement>(`[data-free-space=${kind}]`)!.click(); await settle(); };
  const confirm = async (label: string) => { [...document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button")].find((button) => button.textContent === label)!.click(); await settle(); };

  it("frees temporary files after a question, then measures again and says what went and what stays", async () => {
    fixture.answers.set("/api/storage", report(0, 540 * MB));
    fixture.answers.set("POST /api/storage/tmp/clear", { freedBytes: 500 * MB, leftBytes: 40 * MB });
    await mount(createElement(StorageReportSettings));
    await press("tmp");
    expect(fixture.read).toEqual(["/api/storage"]);
    await confirm("Cancel");
    expect(fixture.read).toEqual(["/api/storage"]);
    fixture.answers.set("/api/storage", report(0, 40 * MB));
    await press("tmp");
    await confirm("Free up");
    expect(fixture.read).toEqual(["/api/storage", "POST /api/storage/tmp/clear", "/api/storage"]);
    const row = host.querySelector("[data-storage-other=tmp]")!;
    expect(row.textContent).toContain("40 MBFree up…");
    expect(row.querySelector("[role=status]")!.textContent).toBe("500 MB freed. 40 MB stays, because something may still use it.");
  });

  it("keeps the result when the sizes cannot be measured again", async () => {
    fixture.answers.set("/api/storage", report(0, 5 * MB));
    fixture.answers.set("POST /api/storage/tmp/clear", { freedBytes: 5 * MB, leftBytes: 0 });
    await mount(createElement(StorageReportSettings));
    await press("tmp");
    fixture.answers.set("/api/storage", new Error("busy"));
    await confirm("Free up");
    expect(host.querySelector("[data-storage-other=tmp] [role=status]")!.textContent).toBe("5 MB freed.");
  });

  it("frees update downloads only through this app's own window, and says when one still waits", async () => {
    const free = vi.fn().mockResolvedValueOnce({ waiting: true }).mockRejectedValueOnce(new Error("Error invoking remote method")).mockResolvedValueOnce({ freedBytes: 540 * MB, leftBytes: 0 });
    vi.stubGlobal("ogb", { updateDownloads: { free } });
    try {
      fixture.answers.set("/api/storage", report(540 * MB, 0));
      await mount(createElement(StorageReportSettings));
      expect(host.querySelector("[data-free-space=tmp]")).toBeNull();
      for (const text of ["An update is on its way or waits to be installed, and needs these files. Install it, or quit and reopen Seira, then try again.", "That did not work. Try again."]) {
        await press("updater");
        await confirm("Free up");
        expect(host.querySelector("[data-storage-other=updater] [role=alert]")!.textContent).toBe(text);
      }
      fixture.answers.set("/api/storage", report(0, 0));
      await press("updater");
      await confirm("Free up");
      expect(host.querySelector("[data-storage-other=updater]")!.textContent).toBe("Old update downloads0 BFree up…540 MB freed.");
      expect(free).toHaveBeenCalledTimes(3);
    } finally { vi.unstubAllGlobals(); }
  });

  it("shows nothing when the server refuses the report", async () => {
    fixture.answers.set("/api/storage", new Error("forbidden"));
    await mount(createElement(StorageReportSettings));
    expect(host.innerHTML).toBe("");
  });
});

describe("BotStorageCard", () => {
  it("shows one bot's total and split", async () => {
    fixture.answers.set("/api/bots/beta/storage", { bot: beta });
    await mount(createElement(BotStorageCard, { botId: "beta", name: "Beta" }));
    expect(fixture.read).toEqual(["/api/bots/beta/storage"]);
    expect(host.querySelector("[data-bot-storage]")!.textContent).toContain("Storage2 KB");
  });

  it("shows nothing to someone who may not manage the bot", async () => {
    fixture.answers.set("/api/bots/beta/storage", new Error("forbidden"));
    await mount(createElement(BotStorageCard, { botId: "beta", name: "Beta" }));
    expect(host.innerHTML).toBe("");
  });
});

describe("storageSize", () => {
  it("picks a unit that keeps the number short", () => {
    expect([0, 1000, 1536, 10 * 1024, 1.5 * MB, 2.25 * 1024 * MB].map(storageSize)).toEqual(["0 B", "1,000 B", "1.5 KB", "10 KB", "1.5 MB", "2.3 GB"]);
  });
});
