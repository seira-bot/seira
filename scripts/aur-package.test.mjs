import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { debUrl, main, PACKAGE_NAME, pkgbuild, shaFromSums, srcinfo } from "./aur-package.mjs";

const SHA = "262c2bb022ecfdd226bfda072da732be2eeb01e341f291118d8fcc2e75d49643";
const OTHER = "10490fac5d3f694e267770fca57e70be5e6d7b3eb62d72e15decdbc22d076ef9";
const SUMS = [
  `${OTHER}  Seira-0.1.220-x86_64.AppImage`,
  `${SHA}  Seira-0.1.220-amd64.deb`,
  `${OTHER}  Seira.AppImage`,
  `${SHA}  Seira-amd64.deb`,
  "",
].join("\n");

const folders = [];
afterEach(() => {
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

describe("aur package", () => {
  it("reads the versioned DEB's checksum, not the unversioned alias", () => {
    expect(shaFromSums(SUMS, "0.1.220")).toBe(SHA);
    expect(shaFromSums(SUMS.replace("  Seira-0.1.220-amd64.deb", " *Seira-0.1.220-amd64.deb"), "0.1.220")).toBe(SHA);
  });

  it("refuses a checksum list without exactly one entry for the version", () => {
    expect(() => shaFromSums(SUMS, "0.1.221")).toThrow(/0 entries/);
    expect(() => shaFromSums(`${SUMS}${OTHER}  Seira-0.1.220-amd64.deb\n`, "0.1.220")).toThrow(/2 entries/);
  });

  it("refuses a version or checksum that could break out of the PKGBUILD", () => {
    for (const version of ["0.1", "v0.1.220", "0.1.220-rc.1", "0.1.220'; rm -rf /; '"]) {
      expect(() => pkgbuild({ version, sha256: SHA }), version).toThrow(/version/);
    }
    for (const sha256 of ["", SHA.toUpperCase(), `${SHA}0`, "x".repeat(64)]) {
      expect(() => srcinfo({ version: "0.1.220", sha256 }), sha256).toThrow(/sha256/);
    }
    expect(() => pkgbuild({ version: "0.1.220", sha256: SHA, pkgrel: 0 })).toThrow(/pkgrel/);
  });

  it("downloads the release DEB, pins its checksum, and keeps the sandbox helper setuid", () => {
    const text = pkgbuild({ version: "0.1.220", sha256: SHA });
    expect(text).toContain(`pkgname=${PACKAGE_NAME}\npkgver=0.1.220\npkgrel=1\n`);
    expect(text).toContain(`sha256sums=('${SHA}')`);
    expect(text).toContain('source=("Seira-${pkgver}-amd64.deb::https://github.com/seira-bot/seira/releases/download/v${pkgver}/Seira-${pkgver}-amd64.deb")');
    expect(text).toContain('chmod 4755 "${pkgdir}/opt/Seira/chrome-sandbox"');
    expect(text).toContain('ln -s /opt/Seira/seira "${pkgdir}/usr/bin/seira"');
    expect(text).toContain("printf 'aur\\n' > \"${pkgdir}/opt/Seira/resources/package-type\"");
    expect(text).not.toContain("--no-sandbox");
  });

  it("writes a .SRCINFO that matches the PKGBUILD", () => {
    const text = srcinfo({ version: "0.1.220", sha256: SHA, pkgrel: 2 });
    expect(text.startsWith(`pkgbase = ${PACKAGE_NAME}\n`)).toBe(true);
    expect(text).toContain("\tpkgver = 0.1.220\n\tpkgrel = 2\n");
    expect(text).toContain(`\tsource = Seira-0.1.220-amd64.deb::${debUrl("0.1.220")}\n`);
    expect(text).toContain(`\tsha256sums = ${SHA}\n`);
    expect(text.endsWith(`\npkgname = ${PACKAGE_NAME}\n`)).toBe(true);
    const depends = (body, pattern) => [...body.matchAll(pattern)].map((match) => match[1]);
    const fromPkgbuild = depends(/^depends=\((.*)\)$/m.exec(pkgbuild({ version: "0.1.220", sha256: SHA }))[1], /'([^']+)'/g);
    expect(depends(text, /^\tdepends = (.+)$/gm)).toEqual(fromPkgbuild);
  });

  it("writes both files from the command line and parses as bash", () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "seira-aur-"));
    folders.push(out);
    const sums = path.join(out, "sums.txt");
    fs.writeFileSync(sums, SUMS);
    main(["--version", "0.1.220", "--sums", sums, "--out", out]);
    expect(fs.readFileSync(path.join(out, ".SRCINFO"), "utf8")).toBe(srcinfo({ version: "0.1.220", sha256: SHA }));
    const result = spawnSync("bash", ["-n", path.join(out, "PKGBUILD")], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
  });

  it("refuses a command line without a checksum", () => {
    expect(() => main(["--version", "0.1.220", "--out", os.tmpdir()])).toThrow(/usage/);
  });
});
