import assert from "node:assert/strict";
import { isBuiltin } from "node:module";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build } from "esbuild";

const output = "dist-native/mas-opencode";
const { metafile } = await build({
  entryPoints: ["scripts/mas-sdk/worker.mjs"],
  outfile: join(output, "opencode.mjs"),
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  mainFields: ["module", "main"],
  legalComments: "inline",
  metafile: true,
  banner: { js: 'import { createRequire as createNodeRequire } from "node:module"; const require = createNodeRequire(import.meta.url);' },
  plugins: [{
    name: "store-optional-modules",
    setup(builder) {
      // The SDK has optional native, terminal and telemetry modules. This edition has no access to them.
      builder.onResolve({ filter: /^(supports-color|@aws-sdk\/signature-v4-crt|ffi-rs|@anthropic-ai\/claude-agent-sdk|bufferutil|utf-8-validate|@node-rs\/xxhash|@opentelemetry\/api)$/ },
        ({ path }) => ({ path, namespace: "disabled" }));
      builder.onLoad({ filter: /.*/, namespace: "disabled" }, () => ({
        contents: 'throw new Error("This module is unavailable in the Mac App Store edition.");',
        loader: "js",
      }));
    },
  }],
});
assert.equal(Object.keys(metafile.outputs).length, 1);
const [worker] = Object.values(metafile.outputs);
for (const item of worker.imports) assert(isBuiltin(item.path), "Unexpected external module " + item.path);

const packages = new Set();
for (const [file, input] of Object.entries(worker.inputs)) {
  if (!input.bytesInOutput) continue;
  const folder = file.match(/^(.+\/node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1];
  if (folder) packages.add(folder);
}
const notices = [];
for (const folder of [...packages].sort()) {
  const pkg = JSON.parse(await readFile(join(folder, "package.json"), "utf8"));
  notices.push(pkg.name + " " + pkg.version + " (" + pkg.license + ")");
  for (const name of (await readdir(folder)).sort()) {
    if (/^(licen[cs]e|notice|copyright)([.-].+)?$/i.test(name)) notices.push(await readFile(join(folder, name), "utf8"));
  }
}
await writeFile(join(output, "NOTICES.txt"), notices.join("\n\n"));
