import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import {
  antigravityRuntimeArgs,
  resolveAntigravityRuntime,
  retryOnWindowsFileLock,
  transientWindowsFileError,
  usesAntigravityCli,
} from "./antigravity-runtime.ts";

describe("Antigravity CLI selection", () => {
  const binary = process.platform === "win32" ? "agy.exe" : "agy";

  function fixture() {
    const directory = mkdtempSync(join(tmpdir(), "seira agy "));
    onTestFinished(() => removeTempDir(directory));
    return directory;
  }

  it("resolves the CLI on PATH or at an absolute path with only the acp argument", async () => {
    const directory = fixture();
    const executablePath = join(directory, binary);
    writeFileSync(executablePath, "", { mode: 0o755 });
    for (const [command, path] of [["agy acp", directory], [`${executablePath} acp`, ""]]) {
      expect(usesAntigravityCli(command)).toBe(true);
      const runtime = await resolveAntigravityRuntime(command, { PATH: path }, directory);
      expect(runtime).toEqual({ executablePath, source: "cli", harnessPath: null, version: null });
      expect(antigravityRuntimeArgs(runtime)).toEqual(["acp"]);
    }
  });

  it("keeps the server for legacy commands and selects only the CLI for agy acp", async () => {
    const directory = fixture();
    const server = process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par";
    const harness = process.platform === "win32" ? "localharness_external.exe" : "localharness_external";
    for (const name of [server, harness]) writeFileSync(join(directory, name), "", { mode: 0o755 });
    const env = { PATH: directory };
    await expect(resolveAntigravityRuntime("agy acp", env, directory))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Antigravity CLI.*config\.cli/u) });
    writeFileSync(join(directory, binary), "", { mode: 0o755 });
    await expect(resolveAntigravityRuntime("agy acp", env, directory)).resolves.toMatchObject({ source: "cli" });
    for (const legacy of ["agy", "agy --acp", "./agy acp", "agy.cmd acp", "agy.bat acp", "agy.ps1 acp"]) {
      const runtime = await resolveAntigravityRuntime(legacy, env, directory);
      expect(runtime.source, legacy).toBe("path");
      expect(antigravityRuntimeArgs(runtime)).toEqual(process.platform === "linux" ? ["--uid="] : []);
    }
  });

  it.skipIf(process.platform === "win32")("rejects a CLI file without execute permission", async () => {
    const directory = fixture();
    writeFileSync(join(directory, binary), "", { mode: 0o644 });
    await expect(resolveAntigravityRuntime("agy acp", { PATH: directory }, directory)).rejects.toThrow(/Antigravity CLI/u);
  });

  it("never substitutes a CLI from PATH for a missing absolute path", async () => {
    const directory = fixture();
    writeFileSync(join(directory, binary), "", { mode: 0o755 });
    const command = `${join(directory, "missing", binary)} acp`;
    await expect(resolveAntigravityRuntime(command, { PATH: directory }, directory)).rejects.toThrow(/Antigravity CLI/u);
  });

  it.each(["agy", "agy --acp", "./agy acp", "agy.cmd acp", "other acp", "agy acp --login", "agy acp; echo x"])(
    "does not select the CLI for %s",
    (command) => expect(usesAntigravityCli(command)).toBe(false),
  );
});

const withCode = (code: string) => Object.assign(new Error(code), { code });

describe("installing the Antigravity runtime on Windows", () => {
  it("knows the refusals Windows gives for a file something still holds open", () => {
    for (const code of ["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]) expect(transientWindowsFileError(withCode(code)), code).toBe(true);
    expect(transientWindowsFileError(withCode("ENOENT"))).toBe(false);
    expect(transientWindowsFileError(new Error("plain"))).toBe(false);
    expect(transientWindowsFileError(null)).toBe(false);
  });

  it("retries a rename that Windows refuses while the runtime is still exiting, with growing delays", async () => {
    const delays: number[] = [];
    let calls = 0;
    const result = await retryOnWindowsFileLock(
      async () => {
        calls += 1;
        if (calls < 3) throw withCode("EPERM");
        return "renamed";
      },
      { sleep: async (ms) => { delays.push(ms); } },
    );
    expect(result).toBe("renamed");
    expect(calls).toBe(3);
    expect(delays).toEqual([250, 500]);
  });

  it("gives up after the attempts with the original error, and never retries other errors", async () => {
    let calls = 0;
    await expect(retryOnWindowsFileLock(async () => {
      calls += 1;
      throw withCode("EBUSY");
    }, { attempts: 4, sleep: async () => {} })).rejects.toMatchObject({ code: "EBUSY" });
    expect(calls).toBe(4);

    calls = 0;
    await expect(retryOnWindowsFileLock(async () => {
      calls += 1;
      throw withCode("ENOENT");
    }, { sleep: async () => {} })).rejects.toMatchObject({ code: "ENOENT" });
    expect(calls).toBe(1);
  });

  it("caps the delay at two seconds so a long lock does not turn into a long wait per attempt", async () => {
    const delays: number[] = [];
    await expect(retryOnWindowsFileLock(async () => {
      throw withCode("EPERM");
    }, { attempts: 8, sleep: async (ms) => { delays.push(ms); } })).rejects.toMatchObject({ code: "EPERM" });
    expect(delays).toEqual([250, 500, 1000, 2000, 2000, 2000, 2000]);
  });

});
