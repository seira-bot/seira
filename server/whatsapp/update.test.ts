import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { releaseOf } from "../testing/whatsapp-build.ts";
import type { WhatsAppDriver, WhatsAppDriverEvent } from "./driver.ts";
import { createWhatsAppInstaller } from "./install.ts";
import { createWhatsAppSupervisor } from "./supervisor.ts";
import { keepWhatsAppUpdated } from "./update.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const run of cleanup.splice(0).reverse()) await run();
});

/** The test double as one file that starts by itself, the way the real program does. */
const programWith = (...args: string[]) => {
  const fake = pathToFileURL(join(import.meta.dirname, "../testing/fake-seira-wa.mjs")).href;
  return `#!${process.execPath}\nprocess.argv.push(...${JSON.stringify(args)});\nimport(${JSON.stringify(fake)});\n`;
};

describe.runIf(process.platform !== "win32")("a version that WhatsApp refuses", () => {
  it("installs the newer pinned build, restarts with it, and shows updating until the number is connected", async () => {
    const OLD = programWith("--numbers=n1", `--emit=${JSON.stringify([{ type: "outdated" }, { type: "outdated" }])}`);
    const NEW = programWith("--numbers=n1");
    const dataDir = mkdtempSync(join(tmpdir(), "seira-wa-update-"));
    cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const target = "linux-x64";
    await createWhatsAppInstaller({ dataDir, target, release: releaseOf(OLD, { version: "1.1.0" }), fetchImpl: async () => new Response(OLD) }).install();

    let deliver: () => void = () => {};
    const fetchImpl = vi.fn<typeof fetch>(() => new Promise((resolve) => { deliver = () => resolve(new Response(NEW)); }));
    const installer = createWhatsAppInstaller({ dataDir, target, fetchImpl, release: releaseOf(NEW, { previous: [{ version: "1.1.0", bytes: OLD }] }) });
    const driver = createWhatsAppSupervisor({ executable: installer.verifiedExecutable, dataDir });
    cleanup.push(() => driver.stop());
    cleanup.push(keepWhatsAppUpdated({ driver, installer }));
    const states: (string | undefined)[] = [];
    driver.onStatus((_id, status) => states.push(status?.state));
    driver.register("n1");
    driver.start();

    await expect.poll(() => fetchImpl.mock.calls.length).toBe(1);
    expect(driver.status("n1")).toEqual({ state: "updating" });
    deliver();
    await expect.poll(() => driver.status("n1")?.state, { timeout: 10_000 }).toBe("connected");
    expect(states.filter((state, at) => state !== states[at - 1])).toEqual(["reconnecting", "connected", "updating", "connected"]);
    await expect.poll(() => readdirSync(join(dataDir, "tools", "whatsapp"))).toEqual(["1.2.0"]);
    expect(fetchImpl).toHaveBeenCalledOnce();
  }, 20_000);

  it("shows the real status again when WhatsApp refuses the new build too", async () => {
    const refused = `--emit=${JSON.stringify([{ type: "outdated" }])}`;
    const OLD = programWith("--numbers=n1", refused);
    const NEW = programWith("--numbers=", refused);
    const dataDir = mkdtempSync(join(tmpdir(), "seira-wa-update-"));
    cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const target = "linux-x64";
    await createWhatsAppInstaller({ dataDir, target, release: releaseOf(OLD, { version: "1.1.0" }), fetchImpl: async () => new Response(OLD) }).install();
    const installer = createWhatsAppInstaller({ dataDir, target, fetchImpl: async () => new Response(NEW), release: releaseOf(NEW, { previous: [{ version: "1.1.0", bytes: OLD }] }) });
    const driver = createWhatsAppSupervisor({ executable: installer.verifiedExecutable, dataDir });
    cleanup.push(() => driver.stop());
    const problems: string[] = [];
    cleanup.push(keepWhatsAppUpdated({ driver, installer, onProblem: (code) => problems.push(code) }));
    driver.register("n1");
    driver.start();
    await expect.poll(() => problems, { timeout: 10_000 }).toEqual(["no_newer_build"]);
    expect(driver.status("n1")).toEqual({ state: "reconnecting" });
  }, 20_000);
});

function setup({ newer = true, install = async () => {}, removeOldBuilds = async () => {} }: {
  newer?: boolean; install?: () => Promise<void>; removeOldBuilds?: () => Promise<void>;
} = {}) {
  const calls: string[] = [];
  const problems: string[] = [];
  let outdated: () => void = () => {};
  let stopping: () => void = () => {};
  const driver = {
    onEvent: (listener: (event: WhatsAppDriverEvent) => void) => {
      outdated = () => listener({ type: "outdated" });
      return () => { outdated = () => {}; };
    },
    setUpdating: (updating: boolean) => void calls.push(updating ? "updating" : "not updating"),
    stop: async () => { calls.push("stop"); stopping(); },
    start: () => void calls.push("start"),
  } as unknown as WhatsAppDriver;
  const state = { newer };
  const installer = {
    install: () => { calls.push("install"); return install(); },
    newerThanStarted: () => state.newer,
    removeOldBuilds: () => { calls.push("remove old"); return removeOldBuilds(); },
  };
  const stop = keepWhatsAppUpdated({ driver, installer, retryMs: 1_000, shownMs: 5_000, onProblem: (code) => problems.push(code) });
  cleanup.push(stop);
  return { calls, problems, state, stop, outdated: () => outdated(), onStop: (run: () => void) => { stopping = run; } };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

describe("the update", () => {
  it("does nothing when this version of Seira has no newer build", async () => {
    vi.useFakeTimers();
    const { calls, problems, outdated } = setup({ newer: false });
    outdated();
    await settle();
    expect(calls).toEqual(["not updating"]);
    expect(problems).toEqual(["no_newer_build"]);
  });

  it("stops showing the update when the new build does not connect", async () => {
    vi.useFakeTimers();
    const { calls, outdated } = setup();
    outdated();
    await settle();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(calls).toEqual(["updating", "install", "updating", "stop", "start", "remove old"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.at(-1)).toBe("not updating");
  });

  it("answers a refusal of the new build while the old builds are removed", async () => {
    vi.useFakeTimers();
    const { calls, problems, state, outdated } = setup({ removeOldBuilds: () => new Promise(() => {}) });
    outdated();
    await settle();
    expect(calls.at(-1)).toBe("remove old");
    state.newer = false;
    outdated();
    await settle();
    expect(calls.at(-1)).toBe("not updating");
    expect(problems).toEqual(["no_newer_build"]);
  });

  it("does not start WhatsApp again when it was uninstalled while the old program ended", async () => {
    vi.useFakeTimers();
    const { calls, state, onStop, outdated } = setup();
    onStop(() => { state.newer = false; });
    outdated();
    await settle();
    expect(calls).toEqual(["updating", "install", "updating", "stop", "not updating"]);
  });

  it("clears the mark when the install fails, leaves the program running, and tries again later", async () => {
    vi.useFakeTimers();
    const install = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error("offline")).mockResolvedValue();
    const { calls, problems, outdated } = setup({ install });
    outdated();
    await settle();
    outdated();
    await settle();
    expect(calls).toEqual(["updating", "install", "not updating"]);
    expect(problems).toEqual(["update_failed"]);
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toEqual(["updating", "install", "updating", "stop", "start", "remove old"]);
  });

  it("does not install again after the person removed WhatsApp", async () => {
    vi.useFakeTimers();
    const { calls, state, outdated } = setup({ install: async () => { throw new Error("cancelled"); } });
    outdated();
    await settle();
    state.newer = false;
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toEqual(["not updating"]);
  });

  it("does not start WhatsApp again when it was stopped for good during the install", async () => {
    vi.useFakeTimers();
    let finish: () => void = () => {};
    const { calls, stop, outdated } = setup({ install: () => new Promise((resolve) => { finish = resolve; }) });
    outdated();
    await settle();
    stop();
    finish();
    await settle();
    expect(calls).toEqual(["updating", "install"]);
  });

  it("does not restart a program that already runs the new build", async () => {
    vi.useFakeTimers();
    const { calls, state, outdated } = setup({ install: async () => { state.newer = false; } });
    outdated();
    await settle();
    expect(calls).toEqual(["updating", "install", "remove old"]);
  });
});
