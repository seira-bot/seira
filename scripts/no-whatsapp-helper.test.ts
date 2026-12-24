import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

import afterPack from "./after-pack.mjs";
import { checkArchive } from "./after-pack-mas.mjs";
import { asarLibrary, assertNoWhatsAppHelper } from "./no-whatsapp-helper.mjs";

const flatpakAfterPack = (createRequire(import.meta.url)("../packaging/flatpak/after-pack.cjs") as { default: (context: unknown) => Promise<void> }).default;
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "seira-package-"));
  mkdirSync(join(folder, "resources", "server"), { recursive: true });
  writeFileSync(join(folder, "resources", "server", "index.js"), "");
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe("a Seira package without the WhatsApp program", () => {
  it("accepts a package that does not hold it", async () => {
    expect(() => assertNoWhatsAppHelper(folder)).not.toThrow();
    await expect(flatpakAfterPack({ appOutDir: folder })).resolves.toBeUndefined();
  });

  it.each(["seira-wa", "seira-wa.exe", "seira-wa-linux-x64"])("fails the pack of every edition that holds %s", async (name) => {
    writeFileSync(join(folder, "resources", "server", name), "");
    const context = { electronPlatformName: "win32", arch: 1, appOutDir: folder };
    await expect(afterPack(context)).rejects.toThrow(/contains the WhatsApp program/);
    await expect(flatpakAfterPack(context)).rejects.toThrow(/contains the WhatsApp program/);
    expect(() => checkArchive([`resources/${name}`])).toThrow(/Unexpected Mac App Store archive entry/);
  });

  it("looks inside the archive of the app", async () => {
    const { createPackage } = asarLibrary() as { createPackage: (source: string, archive: string) => Promise<void> };
    const source = join(folder, "source");
    mkdirSync(join(source, "electron"), { recursive: true });
    writeFileSync(join(source, "electron", "boot.mjs"), "");
    const archive = join(folder, "resources", "app.asar");
    await createPackage(source, archive);
    expect(() => assertNoWhatsAppHelper(join(folder, "resources"))).not.toThrow();
    writeFileSync(join(source, "electron", "seira-wa-linux-x64"), "");
    // The library keeps the list of an archive that it has read, so the second one has its own name.
    await createPackage(source, join(folder, "resources", "changed.asar"));
    expect(() => assertNoWhatsAppHelper(join(folder, "resources"))).toThrow(/changed\.asar.*seira-wa-linux-x64/);
  });

  it("is what the package lists and the image ask for", () => {
    expect(read("electron-builder.yml")).not.toMatch(/seira-wa/);
    expect((parse(read("electron-builder.yml")) as { files: string[] }).files).not.toContain("**/*");
    const lines = (path: string) => read(path).split("\n").map((line) => line.trim());
    expect(lines(".github/workflows/npm-publish.yml")).toContain('node "$GITHUB_WORKSPACE/scripts/no-whatsapp-helper.mjs" "$RUNNER_TEMP/seira-pack"');
    expect(lines(".github/workflows/server-image-smoke.yml")).toEqual(expect.arrayContaining([
      "helper=$(docker run --rm -u root --entrypoint find seira-server:ci / -xdev -iname 'seira[-_]wa*')",
      '[ -z "$helper" ] || { echo "the image contains the WhatsApp program: $helper"; exit 1; }',
    ]));
    // The last stages copy from the build stage by name, so the source folder of the program stays behind.
    const copies = read("Dockerfile").split("\n").filter((line) => line.startsWith("COPY --from=build "));
    expect(copies.length).toBeGreaterThan(0);
    for (const line of copies) expect(line).not.toMatch(/ \/src\/? |seira-wa/);
  });
});
