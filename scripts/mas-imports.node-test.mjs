import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkStoreImports } from "./mas-imports.mjs";

async function bundle(t) {
  const app = await mkdtemp(join(tmpdir(), "mas-imports-"));
  t.after(() => rm(app, { recursive: true, force: true }));
  const helpers = join(app, "Contents", "Helpers");
  await mkdir(helpers, { recursive: true });
  const helper = join(helpers, "client");
  await writeFile(helper, Buffer.from("cafebabe", "hex"));
  await writeFile(join(app, "notice.txt"), "_ubrk_clone");
  return { app, helper };
}

const architectures = () => ["arm64", "x86_64"];

test("the Store checks all Mach-O slices and ignores text, symlinks and versioned symbols", async t => {
  const { app, helper } = await bundle(t);
  const library = join(app, "library");
  await writeFile(library, Buffer.from("cffaedfe", "hex"));
  if (process.platform !== "win32") await symlink(library, join(app, "alias"));
  const seen = [];
  await checkStoreImports(app, {
    architectures: file => file === library ? ["arm64"] : architectures(),
    symbols(file, arch) {
      seen.push([file, arch]);
      return "_ucal_clone_78\n_ubrk_open\n_ures_openDirect\n";
    },
  });
  assert.deepEqual(seen.sort(), [[helper, "arm64"], [helper, "x86_64"], [library, "arm64"]].sort());
});

test("the Store reports restricted imports on either architecture", async t => {
  const { app } = await bundle(t);
  for (const cpu of architectures()) {
    await assert.rejects(checkStoreImports(app, {
      architectures,
      symbols: (_, arch) => arch === cpu ? "_ubrk_clone\n_ucal_getHostTimeZone\n_ures_open\n" : "_close\n",
    }), error => {
      assert.ok(error.message.includes(`client (${cpu})`));
      assert.match(error.message, /_ubrk_clone, _ucal_getHostTimeZone, _ures_open/);
      return true;
    });
  }
});

test("the Store fails if an architecture is missing or the import tool fails", async t => {
  const { app } = await bundle(t);
  await assert.rejects(checkStoreImports(app, {
    architectures: () => ["x86_64"], symbols: () => "_close\n",
  }), /Missing Mac App Store architecture: arm64/);
  await assert.rejects(checkStoreImports(app, {
    architectures, symbols: async () => { throw new Error("cannot read imports"); },
  }), /cannot read imports/);
});
