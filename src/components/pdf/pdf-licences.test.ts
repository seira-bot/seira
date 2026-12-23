import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));

it("ships the licence notices of the installed PDF.js, and of the parts of it that the preview carries", () => {
  const upstream = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
  const from = { LICENSE: "LICENSE", LICENSE_CMAPS: "cmaps/LICENSE", LICENSE_JBIG2: "wasm/LICENSE_JBIG2", LICENSE_OPENJPEG: "wasm/LICENSE_OPENJPEG", LICENSE_PDFJS_JBIG2: "wasm/LICENSE_PDFJS_JBIG2", LICENSE_PDFJS_OPENJPEG: "wasm/LICENSE_PDFJS_OPENJPEG" };
  expect(readdirSync(join(root, "third_party/pdfjs")).sort()).toEqual(Object.keys(from).sort());
  for (const [name, path] of Object.entries(from)) {
    expect(readFileSync(join(root, "third_party/pdfjs", name), "utf8"), name).toBe(readFileSync(join(upstream, path), "utf8"));
  }
  expect(readFileSync(join(root, "electron-builder.yml"), "utf8")).toContain("- from: third_party/pdfjs\n    to: licenses/pdfjs\n");
});
