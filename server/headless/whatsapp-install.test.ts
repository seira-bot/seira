import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EXIT } from "./args.ts";
import { readPlainFile } from "./whatsapp-install.ts";

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "seira-wa-file-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the file that the person names", () => {
  it("is read whole when it is a plain file", async () => {
    writeFileSync(join(dir, "good"), "bytes");
    expect((await readPlainFile(join(dir, "good"), 5)).toString()).toBe("bytes");
  });

  it("is refused when it is missing, empty, too large or a folder", async () => {
    writeFileSync(join(dir, "empty"), "");
    writeFileSync(join(dir, "large"), "123456");
    for (const [path, why] of [[join(dir, "missing"), "could not be read"], [join(dir, "empty"), "is empty"], [join(dir, "large"), "is too large"], [dir, ""]] as const) {
      await expect(readPlainFile(path, 5), path).rejects.toMatchObject({ exitCode: EXIT.usage, message: expect.stringContaining(why) });
    }
  });

  it.runIf(process.platform !== "win32")("is refused when it is a link or a pipe, without waiting", async () => {
    writeFileSync(join(dir, "good"), "bytes");
    symlinkSync(join(dir, "good"), join(dir, "link"));
    execFileSync("mkfifo", [join(dir, "pipe")]);
    await expect(readPlainFile(join(dir, "link"), 5)).rejects.toThrow("is a link");
    await expect(readPlainFile(join(dir, "pipe"), 5)).rejects.toThrow("is not a file");
  });
});
