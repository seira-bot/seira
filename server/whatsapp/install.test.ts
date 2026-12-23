import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { inChunks, releaseOf } from "../testing/whatsapp-build.ts";
import { createWhatsAppInstaller, WHATSAPP_INSTALL_FAILED, type WhatsAppInstallerOptions } from "./install.ts";
import { NO_WHATSAPP_RELEASE } from "./release.ts";

const GOOD = "the pinned program, version 1.2.0";
const OLD = "the pinned program, version 1.1.0";
const posix = process.platform !== "win32";

const folders: string[] = [];
let warnings: string[] = [];
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "seira-wa-install-"));
  folders.push(dir);
  return dir;
};
beforeEach(() => {
  warnings = [];
  vi.spyOn(console, "warn").mockImplementation((line: string) => void warnings.push(line));
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A download that sends one byte and then waits. It ends when the request is cancelled, as a real one does. */
const silentDownload = () => vi.fn<typeof fetch>(async (_url, init) => new Response(new ReadableStream<Uint8Array>({
  start(controller) {
    controller.enqueue(Buffer.from("x"));
    init!.signal!.addEventListener("abort", () => controller.error(init!.signal!.reason));
  },
})));
const answer = (body: string | ReadableStream<Uint8Array>, init?: ResponseInit) => vi.fn<typeof fetch>(async () => new Response(body, init));

function setup(options: Partial<WhatsAppInstallerOptions> = {}) {
  const dataDir = options.dataDir ?? folder();
  const fetchImpl = options.fetchImpl ?? answer(GOOD);
  const installer = createWhatsAppInstaller({ release: releaseOf(GOOD), target: "linux-x64", storeEdition: false, ...options, dataDir, fetchImpl });
  const root = join(dataDir, "tools", "whatsapp");
  return { dataDir, fetchImpl, installer, root, program: join(root, "1.2.0", "seira-wa") };
}

/** Nothing is left that could be started or mistaken for an install. */
function expectNothingInstalled({ root, installer }: Pick<ReturnType<typeof setup>, "root" | "installer">) {
  expect(existsSync(root) ? readdirSync(root) : []).toEqual([]);
  expect(installer.verifiedExecutable()).toBeNull();
}

describe("before an install", () => {
  it("offers the install and puts nothing in the data folder", () => {
    const { dataDir, fetchImpl, installer } = setup();
    expect(installer.state()).toEqual({ phase: "idle", totalMb: 0 });
    expect(installer.verifiedExecutable()).toBeNull();
    expect(readdirSync(dataDir)).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty manifest", { release: NO_WHATSAPP_RELEASE }],
    ["a system without a build", { target: "linux-arm64-musl" }],
    ["an edition that must not download programs", { storeEdition: true }],
  ])("offers nothing and makes no request with %s", async (_name, options) => {
    const { dataDir, fetchImpl, installer } = setup(options);
    expect(installer.state()).toEqual({ phase: "unavailable" });
    await expect(installer.install()).rejects.toMatchObject({ problem: "unavailable" });
    await expect(installer.installFromFile(inChunks(GOOD))).rejects.toMatchObject({ problem: "unavailable" });
    expect(installer.state()).toEqual({ phase: "unavailable" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it("knows the Mac App Store edition by itself", () => {
    vi.stubEnv("SEIRA_MAC_APP_STORE", "1");
    try {
      expect(createWhatsAppInstaller({ dataDir: folder(), release: releaseOf(GOOD), target: "linux-x64" }).state()).toEqual({ phase: "unavailable" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not start an installed program in an edition that must not run one", async () => {
    const { dataDir, installer } = setup();
    await installer.install();
    const release = releaseOf("a later program", { version: "1.3.0", previous: [{ version: "1.2.0", bytes: GOOD }] });
    expect(setup({ dataDir, release }).installer.verifiedExecutable()).not.toBeNull();
    expect(setup({ dataDir, release, storeEdition: true }).installer.verifiedExecutable()).toBeNull();
  });

  it("does not start a program that is there but is not pinned any more", async () => {
    const first = setup();
    await first.installer.install();
    const next = setup({ dataDir: first.dataDir, release: NO_WHATSAPP_RELEASE });
    expect(next.installer.state()).toEqual({ phase: "unavailable" });
    expect(next.installer.verifiedExecutable()).toBeNull();
  });
});

describe("download", () => {
  it("puts the checked program in its version folder and hands out its path", async () => {
    const { fetchImpl, installer, root, program } = setup();
    await installer.install();
    expect(readFileSync(program, "utf8")).toBe(GOOD);
    expect(readdirSync(root)).toEqual(["1.2.0"]);
    expect(installer.state()).toEqual({ phase: "installed" });
    expect(installer.verifiedExecutable()).toBe(program);
    expect(fetchImpl).toHaveBeenCalledOnce();
    if (posix) {
      expect(statSync(program).mode & 0o777).toBe(0o700);
      expect(statSync(root).mode & 0o777).toBe(0o700);
    }
  });

  it("names the program for Windows", async () => {
    const { installer, root } = setup({ target: "win32-x64", release: releaseOf(GOOD, { target: "win32-x64" }) });
    await installer.install();
    expect(readdirSync(join(root, "1.2.0"))).toEqual(["seira-wa.exe"]);
  });

  it("keeps the bytes private, without an exec bit and without the final name, until they are checked", async () => {
    let during: { names: string[]; modes: number[] } | undefined;
    const context: ReturnType<typeof setup> = setup({ fetchImpl: vi.fn<typeof fetch>(async () => new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!during) return void (during = { names: [], modes: [] }, controller.enqueue(Buffer.from(GOOD.slice(0, 10))));
        await expect.poll(() => readdirSync(context.root).some((name) => statSync(join(context.root, name)).size === 10)).toBe(true);
        const names = readdirSync(context.root);
        during = { names, modes: names.map((name) => statSync(join(context.root, name)).mode & 0o777) };
        controller.enqueue(Buffer.from(GOOD.slice(10)));
        controller.close();
      },
    }, { highWaterMark: 0 }))) });
    await context.installer.install();
    expect(during!.names).toEqual([expect.stringMatching(/^\.part-/u)]);
    if (posix) expect(during!.modes).toEqual([0o600]);
  });

  it.each([
    ["other bytes of the same size", GOOD.replace("pinned", "PINNED")],
    ["a download that ends early", GOOD.slice(0, -1)],
    ["an empty download", ""],
  ])("deletes %s and says so without a detail", async (_name, body) => {
    const context = setup({ fetchImpl: answer(body) });
    await expect(context.installer.install()).rejects.toMatchObject({ message: WHATSAPP_INSTALL_FAILED });
    expect(WHATSAPP_INSTALL_FAILED).toBe("Couldn't install WhatsApp. Try again.");
    expect(context.installer.state()).toMatchObject({ phase: "failed" });
    expectNothingInstalled(context);
  });

  it("can be tried again after a bad download", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("bad")).mockResolvedValueOnce(new Response(GOOD));
    const { installer, program } = setup({ fetchImpl });
    await expect(installer.install()).rejects.toMatchObject({ problem: "check" });
    await installer.install();
    expect(installer.verifiedExecutable()).toBe(program);
  });

  it("stops at the pinned size, whether or not the server says the size", async () => {
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({ pull: (controller) => { sent += 10; controller.enqueue(Buffer.alloc(10)); } }, { highWaterMark: 0 });
    const context = setup({ fetchImpl: answer(endless) });
    await expect(context.installer.install()).rejects.toMatchObject({ problem: "check" });
    expect(sent).toBeLessThan(GOOD.length + 30);
    expectNothingInstalled(context);

    let read = false;
    const said = new ReadableStream<Uint8Array>({ pull: (controller) => { read = true; controller.enqueue(Buffer.from(GOOD)); controller.close(); } }, { highWaterMark: 0 });
    const declared = setup({ fetchImpl: answer(said, { headers: { "content-length": String(GOOD.length + 1) } }) });
    await expect(declared.installer.install()).rejects.toMatchObject({ problem: "check" });
    expect(read).toBe(false);
    expectNothingInstalled(declared);
  });

  it("follows a redirect to the release storage and to nowhere else", async () => {
    const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
    const good = vi.fn<typeof fetch>().mockResolvedValueOnce(redirect("https://release-assets.githubusercontent.com/file?token=1")).mockResolvedValueOnce(new Response(GOOD));
    const context = setup({ fetchImpl: good });
    await context.installer.install();
    expect(good.mock.calls.map(([, init]) => init?.redirect)).toEqual(["manual", "manual"]);

    for (const location of ["https://example.com/seira-wa", "http://github.com/seira-wa", "https://release-assets.githubusercontent.com:8443/x"]) {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(redirect(location)).mockResolvedValue(new Response(GOOD));
      const refused = setup({ fetchImpl });
      await expect(refused.installer.install(), location).rejects.toMatchObject({ message: WHATSAPP_INSTALL_FAILED });
      expect(fetchImpl, location).toHaveBeenCalledOnce();
      expectNothingInstalled(refused);
    }
  });

  it("gives up on a download that stops or takes too long", async () => {
    for (const limits of [{ stallMs: 20 }, { timeoutMs: 20 }]) {
      const context = setup({ fetchImpl: silentDownload(), ...limits });
      await expect(context.installer.install()).rejects.toMatchObject({ problem: "download" });
      expect(context.installer.state()).toEqual({ phase: "failed", reason: "download", totalMb: 0 });
      expectNothingInstalled(context);
    }
  });

  it("calls an answer that is not a file, or no network, a failed download, and logs no address", async () => {
    for (const fetchImpl of [answer("no", { status: 404 }), vi.fn<typeof fetch>(async () => { throw new TypeError("fetch failed"); })]) {
      const context = setup({ fetchImpl });
      await expect(context.installer.install()).rejects.toMatchObject({ problem: "download" });
      expectNothingInstalled(context);
    }
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings.join("\n")).not.toMatch(/https?:|seira-wa-install/u);
  });

  it("runs once for calls that overlap, and refuses a file meanwhile", async () => {
    const { fetchImpl, installer } = setup();
    const both = [installer.install(), installer.install()];
    await expect(installer.installFromFile(inChunks(GOOD))).rejects.toMatchObject({ problem: "busy" });
    expect(installer.state()).toMatchObject({ phase: "installing" });
    await Promise.all(both);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("downloads nothing when the pinned program is there, and replaces one that was changed", async () => {
    const { fetchImpl, installer, program } = setup({ fetchImpl: vi.fn<typeof fetch>(async () => new Response(GOOD)) });
    await installer.install();
    await installer.install();
    expect(fetchImpl).toHaveBeenCalledOnce();
    writeFileSync(program, "something else");
    expect(installer.verifiedExecutable()).toBeNull();
    await installer.install();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(installer.verifiedExecutable()).toBe(program);
  });
});

describe("install from a file", () => {
  it("takes the pinned build and makes no request", async () => {
    const { fetchImpl, installer, program, root } = setup();
    await installer.installFromFile(inChunks(GOOD));
    expect(installer.verifiedExecutable()).toBe(program);
    expect(readdirSync(root)).toEqual(["1.2.0"]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["other bytes", "not the program at all, just a file"],
    ["an earlier pinned build", OLD],
    ["a build for another system", "the program for macOS"],
    ["an empty file", ""],
  ])("refuses %s", async (_name, bytes) => {
    const release = releaseOf(GOOD, { previous: [{ version: "1.1.0", bytes: OLD }] });
    release.builds["darwin-arm64"] = releaseOf("the program for macOS", { target: "darwin-arm64" }).builds["darwin-arm64"]!;
    const context = setup({ release });
    await expect(context.installer.installFromFile(inChunks(bytes))).rejects.toMatchObject({ problem: "check", message: WHATSAPP_INSTALL_FAILED });
    expect(context.installer.state()).toEqual({ phase: "failed", reason: "check", totalMb: 0 });
    expectNothingInstalled(context);
  });

  it.runIf(posix)("keeps the copy private and without an exec bit while it is not checked", async () => {
    const context = setup();
    const modes: number[] = [];
    await context.installer.installFromFile((async function* () {
      yield Buffer.from(GOOD.slice(0, 5));
      for (const name of readdirSync(context.root)) modes.push(statSync(join(context.root, name)).mode & 0o777);
      yield Buffer.from(GOOD.slice(5));
    })());
    expect(modes).toEqual([0o600]);
  });

  it("stops reading a file that is too large, and one that stops coming", async () => {
    let read = 0;
    const endless = (async function* () { for (;;) { read += 10; yield Buffer.alloc(10); } })();
    const large = setup();
    await expect(large.installer.installFromFile(endless)).rejects.toMatchObject({ problem: "check" });
    expect(read).toBeLessThan(GOOD.length + 20);
    expectNothingInstalled(large);

    const silent = setup({ stallMs: 20 });
    await expect(silent.installer.installFromFile({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) })).rejects.toMatchObject({ problem: "check" });
    expectNothingInstalled(silent);
  });

  it("keeps a program that works when a bad file comes later", async () => {
    const { installer, program } = setup();
    await installer.install();
    await expect(installer.installFromFile(inChunks("bad"))).rejects.toMatchObject({ problem: "check" });
    expect(installer.state()).toEqual({ phase: "installed" });
    expect(installer.verifiedExecutable()).toBe(program);
  });
});

describe.runIf(posix)("links in the data folder", () => {
  it("never installs through a linked folder", async () => {
    for (const at of [["tools"], ["tools", "whatsapp"], ["tools", "whatsapp", "1.2.0"]]) {
      const outside = folder();
      writeFileSync(join(outside, "keep.txt"), "mine");
      const context = setup();
      mkdirSync(join(context.dataDir, ...at.slice(0, -1)), { recursive: true });
      symlinkSync(outside, join(context.dataDir, ...at));
      await expect(context.installer.install(), at.join("/")).rejects.toMatchObject({ problem: "check" });
      expect(readdirSync(outside), at.join("/")).toEqual(["keep.txt"]);
      expect(context.installer.verifiedExecutable()).toBeNull();
    }
  });

  it("does not hand out a linked program, even with the right bytes, and replaces the link itself", async () => {
    const outside = join(folder(), "seira-wa");
    writeFileSync(outside, GOOD);
    const { installer, root, program } = setup();
    mkdirSync(join(root, "1.2.0"), { recursive: true });
    symlinkSync(outside, program);
    expect(installer.verifiedExecutable()).toBeNull();
    await installer.install();
    expect(lstatSync(program).isFile()).toBe(true);
    expect(statSync(outside).mode & 0o111).toBe(0);
  });

  it("does not hand out a program below a linked folder", async () => {
    const real = setup();
    await real.installer.install();
    const { dataDir, installer, root } = setup();
    mkdirSync(join(dataDir, "tools"));
    symlinkSync(real.root, root);
    expect(installer.verifiedExecutable()).toBeNull();

    const version = setup();
    mkdirSync(version.root, { recursive: true });
    symlinkSync(join(real.root, "1.2.0"), join(version.root, "1.2.0"));
    expect(version.installer.verifiedExecutable()).toBeNull();
  });
});

describe("uninstall", () => {
  async function withData(options: Partial<WhatsAppInstallerOptions> = {}) {
    const context = setup(options);
    await context.installer.install();
    mkdirSync(join(context.dataDir, "wa", "media"), { recursive: true });
    writeFileSync(join(context.dataDir, "wa", "chats.db"), "chats");
    writeFileSync(join(context.dataDir, "messages.db"), "messages");
    mkdirSync(join(context.dataDir, "tools", "standalone"));
    return context;
  }

  it("removes the program and wa/ and keeps messages.db and the other tools", async () => {
    const { dataDir, installer } = await withData();
    await installer.uninstall();
    expect(readdirSync(dataDir).sort()).toEqual(["messages.db", "tools"]);
    expect(readdirSync(join(dataDir, "tools"))).toEqual(["standalone"]);
    expect(readFileSync(join(dataDir, "messages.db"), "utf8")).toBe("messages");
    expect(installer.state()).toMatchObject({ phase: "idle" });
    expect(installer.verifiedExecutable()).toBeNull();
  });

  it("stops the program first, does not let it start again, and keeps the files when it cannot be stopped", async () => {
    const seen: unknown[] = [];
    const good = await withData({ stopEngine: async () => { seen.push(existsSync(good.program), good.installer.verifiedExecutable()); } });
    await good.installer.uninstall();
    expect(seen).toEqual([true, null]);

    const stuck = await withData({ stopEngine: async () => { throw new Error("still running"); } });
    await expect(stuck.installer.uninstall()).rejects.toMatchObject({ problem: "uninstall", message: "Couldn't remove WhatsApp. Try again." });
    expect(existsSync(join(stuck.dataDir, "wa", "chats.db"))).toBe(true);
    expect(stuck.installer.state()).toEqual({ phase: "installed" });
    expect(stuck.installer.verifiedExecutable()).toBe(stuck.program);
  });

  it("cancels a download that runs", async () => {
    const context = setup({ fetchImpl: silentDownload() });
    const install = context.installer.install().catch((error: unknown) => error);
    await expect.poll(() => vi.mocked(context.fetchImpl).mock.calls.length).toBe(1);
    await context.installer.uninstall();
    expect(await install).toMatchObject({ problem: "cancelled" });
    expect(context.installer.state()).toMatchObject({ phase: "idle" });
    expect(existsSync(context.root)).toBe(false);
  });

  it.runIf(posix)("removes a link and never what it points to", async () => {
    const outside = folder();
    writeFileSync(join(outside, "keep.txt"), "mine");
    const { dataDir, installer } = setup();
    mkdirSync(join(dataDir, "tools"));
    symlinkSync(outside, join(dataDir, "tools", "whatsapp"));
    symlinkSync(outside, join(dataDir, "wa"));
    await installer.uninstall();
    expect(readdirSync(dataDir)).toEqual(["tools"]);
    expect(readdirSync(outside)).toEqual(["keep.txt"]);

    const linked = setup();
    mkdirSync(join(outside, "whatsapp"));
    symlinkSync(outside, join(linked.dataDir, "tools"));
    await expect(linked.installer.uninstall()).rejects.toMatchObject({ problem: "uninstall" });
    expect(readdirSync(outside).sort()).toEqual(["keep.txt", "whatsapp"]);
  });
});

describe("a newer pinned build", () => {
  it("keeps an earlier pinned build running until the new one is there, then removes it", async () => {
    const dataDir = folder();
    const before = setup({ dataDir, release: releaseOf(OLD, { version: "1.1.0" }), fetchImpl: answer(OLD) });
    await before.installer.install();
    expect(before.installer.verifiedExecutable()).not.toBeNull();
    expect(before.installer.newerThanStarted()).toBe(false);

    const { installer, root, program } = setup({ dataDir, release: releaseOf(GOOD, { previous: [{ version: "1.1.0", bytes: OLD }] }) });
    expect(installer.state()).toEqual({ phase: "installed" });
    expect(installer.newerThanStarted()).toBe(false);
    expect(installer.verifiedExecutable()).toBe(join(root, "1.1.0", "seira-wa"));
    expect(installer.newerThanStarted()).toBe(true);
    await installer.removeOldBuilds();
    expect(readdirSync(root)).toEqual(["1.1.0"]);

    await installer.install();
    expect(readdirSync(root).sort()).toEqual(["1.1.0", "1.2.0"]);
    expect(installer.verifiedExecutable()).toBe(program);
    expect(installer.newerThanStarted()).toBe(false);
    await installer.removeOldBuilds();
    expect(readdirSync(root)).toEqual(["1.2.0"]);
  });

  it("is not an update any more once an uninstall begins", async () => {
    const dataDir = folder();
    await setup({ dataDir, release: releaseOf(OLD, { version: "1.1.0" }), fetchImpl: answer(OLD) }).installer.install();
    const newer: boolean[] = [];
    const { installer } = setup({
      dataDir, release: releaseOf(GOOD, { previous: [{ version: "1.1.0", bytes: OLD }] }), stopEngine: async () => { newer.push(installer.newerThanStarted()); },
    });
    installer.verifiedExecutable();
    newer.push(installer.newerThanStarted());
    await installer.uninstall();
    expect(newer).toEqual([true, false]);
  });

  it("clears what an interrupted install left", async () => {
    const { installer, root } = setup();
    mkdirSync(join(root, "0.9.0"), { recursive: true });
    writeFileSync(join(root, ".part-old"), "half");
    await installer.install();
    expect(readdirSync(root)).toEqual(["1.2.0"]);
  });
});
