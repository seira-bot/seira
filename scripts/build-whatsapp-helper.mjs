// Builds the program `seira-wa` for one target, for a release or to check a release (docs/releasing.md).
// The result does not hold a path of this computer, so a second build of the same commit gives the same bytes on Linux.
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { TARGETS, fileFor } from "./whatsapp-helper-release.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

/** What the build takes from the crate. The SBOM reads the same. */
export const BUILD_OPTIONS = Object.freeze(["--locked", "--features", "client"]);

/** The environment of the build. It drops the general compiler flags of this computer. Other Cargo and compiler settings still count. */
export function buildEnv(target, { env = process.env, repo = root, home = homedir() } = {}) {
  const { triple } = TARGETS[target];
  const cargoHome = resolve(env.CARGO_HOME ?? join(home, ".cargo"));
  const crate = join(resolve(repo), "seira-wa");
  const maps = [[cargoHome, "/cargo"], [crate, "/seira-wa"]];
  const rust = maps.map(([from, to]) => `--remap-path-prefix=${from}=${to}`);
  const windows = target.startsWith("win32-");
  // Without this the program needs the Visual C++ runtime, which a new Windows does not have.
  if (windows) rust.push("-Ctarget-feature=+crt-static");
  const { RUSTFLAGS: _rustflags, CFLAGS: _cflags, ...rest } = env;
  return {
    ...rest,
    CARGO_HOME: cargoHome,
    CARGO_INCREMENTAL: "0",
    CARGO_ENCODED_RUSTFLAGS: rust.join("\x1f"),
    SOURCE_DATE_EPOCH: "0",
    ...(windows ? {} : { [`CFLAGS_${triple.replaceAll("-", "_")}`]: maps.map(([from, to]) => `-ffile-prefix-map=${from}=${to}`).join(" ") }),
    ...(target.startsWith("darwin-") ? { MACOSX_DEPLOYMENT_TARGET: "12.0" } : {}),
    // Rust brings its own musl to link. An older `musl-gcc` does not know `-static-pie`, and a program that it links crashes at its start.
    ...(target.endsWith("-musl") ? { [`CC_${triple.replaceAll("-", "_")}`]: "musl-gcc", [`CARGO_TARGET_${triple.replaceAll("-", "_").toUpperCase()}_LINKER`]: "cc" } : {}),
  };
}

/** Whether a 64-bit ELF program names a loader (PT_INTERP). A static program names none, so it starts on every Linux. */
export function namesLoader(elf) {
  const [start, size, count] = [Number(elf.readBigUInt64LE(32)), elf.readUInt16LE(54), elf.readUInt16LE(56)];
  return Array.from({ length: count }, (_, index) => elf.readUInt32LE(start + index * size)).includes(3);
}

export function build(target, out) {
  const { triple } = TARGETS[target];
  const crate = join(root, "seira-wa");
  const env = buildEnv(target);
  execFileSync("cargo", ["build", "--release", ...BUILD_OPTIONS, "--target", triple], { cwd: crate, env, stdio: "inherit" });
  const program = join(env.CARGO_TARGET_DIR ? resolve(crate, env.CARGO_TARGET_DIR) : join(crate, "target"), triple, "release", target.startsWith("win32-") ? "seira-wa.exe" : "seira-wa");
  if (target.endsWith("-musl") && namesLoader(readFileSync(program))) throw new Error(`${program} is not a static program`);
  mkdirSync(out, { recursive: true });
  const file = join(out, fileFor(target));
  copyFileSync(program, file);
  chmodSync(file, 0o755);
  return file;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [target, out, ...more] = process.argv.slice(2);
  if (!Object.hasOwn(TARGETS, target ?? "") || !out || more.length) {
    console.error(`Usage: node scripts/build-whatsapp-helper.mjs <${Object.keys(TARGETS).join("|")}> <folder>`);
    process.exitCode = 2;
  } else console.log(build(target, resolve(out)));
}
