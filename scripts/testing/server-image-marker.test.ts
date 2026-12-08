// The marker SEIRA_IMAGE=server in a Seira image says: "this image runs the bots' sandbox when it starts with
// deploy/box/compose.box.yaml". deploy/install.sh turns the sandbox on only for an image that has it. These tests keep the
// marker, the file and the host preparation together (seira#1107).
//
// Set SEIRA_TEST_SERVER_IMAGE to the name of an image built from the `server` target (docker build --target server) to
// also read the marker from that real image. The test is skipped when it is not set; the server-image workflow sets it.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");
const MARKER = "SEIRA_IMAGE=server";
const dockerfile = readFileSync(join(ROOT, "Dockerfile"), "utf8");
const composeText = readFileSync(join(ROOT, "deploy", "box", "compose.box.yaml"), "utf8");
const compose = parse(composeText) as { services: Record<string, Record<string, unknown>> } & Record<string, unknown>;

/** Dockerfile text per build target: the lines from `FROM … AS <name>` to the next FROM. */
function stages(): Record<string, string> {
  const result: Record<string, string> = {};
  let name = "";
  for (const line of dockerfile.split("\n")) {
    const from = /^FROM\s+.*\s+AS\s+(\S+)/i.exec(line);
    if (from) {
      name = from[1];
      result[name] = "";
    }
    if (name) result[name] += `${line}\n`;
  }
  return result;
}

describe("the sandbox marker and the files it promises", () => {
  it("is set in the server target and in no other target", () => {
    const withMarker = Object.entries(stages())
      .filter(([, text]) => /^\s*(ENV\s+)?(.*\s)?SEIRA_IMAGE=server\b/m.test(text.replace(/^\s*#.*$/gm, "")))
      .map(([name]) => name);
    expect(withMarker).toEqual(["server"]);
  });

  it("has the files the installer fetches for an image that has the marker", () => {
    for (const file of ["deploy/box/compose.box.yaml", "deploy/box/prepare-host.sh", "connector/profiles/seccomp-seira-home.json", "connector/profiles/seira-home-narrow.apparmor"]) {
      expect(existsSync(join(ROOT, file)), file).toBe(true);
    }
    const installer = readFileSync(join(ROOT, "deploy", "install.sh"), "utf8");
    for (const file of ["deploy/box/prepare-host.sh", "deploy/box/compose.box.yaml"]) expect(installer, file).toContain(file);
  });

  it("keeps the boundary: the two profiles, no privilege, no socket, no host namespace, no mount", () => {
    expect(Object.keys(compose.services)).toEqual(["seira"]);
    const service = compose.services.seira;
    expect(service.security_opt).toEqual(expect.arrayContaining(["apparmor=seira-home-narrow", "seccomp=/etc/seira/seccomp-seira-home.json", "no-new-privileges=true"]));
    expect(service.cap_drop).toEqual(["ALL"]);
    expect(service.cap_add).toBeUndefined();
    expect(service.privileged).toBeUndefined();
    expect(service.volumes).toBeUndefined();
    expect(service.network_mode).toBeUndefined();
    expect(service.pid).toBeUndefined();
    expect(service.ipc).toBeUndefined();
    expect(service.devices).toBeUndefined();
    expect(service.environment).toEqual({ SEIRA_BOT_BOX: "1" });
    expect(composeText.replace(/^\s*#.*$/gm, "")).not.toMatch(/docker\.sock|privileged|network_mode|pid:|cap_add/);
  });

  it("installs bubblewrap and socat in the server target, which the box needs", () => {
    const server = stages().server;
    expect(server).toMatch(/apt-get install[^\n]*\bbubblewrap\b[^\n]*\bsocat\b/);
    expect(server).toContain("bwrap --version");
  });

  it("names the same profile files as the installer, the connector and prepare-host.sh", () => {
    const installer = readFileSync(join(ROOT, "deploy", "install.sh"), "utf8");
    const prepare = readFileSync(join(ROOT, "deploy", "box", "prepare-host.sh"), "utf8");
    for (const text of [installer, prepare]) {
      expect(text).toContain("seccomp-seira-home.json");
      expect(text).toContain("seira-home-narrow");
    }
    expect(prepare).toMatch(/^set -eu$/m);
    // It may remove its own temporary file (rm -f), but never a folder or a tree.
    expect(prepare).not.toMatch(/\brm\s+-\w*[rR]/);
    expect(prepare).not.toMatch(/\brm\s+[^-\s]/);
  });

  const image = process.env.SEIRA_TEST_SERVER_IMAGE;
  it.skipIf(!image)("reads the marker from a real build of the server target", () => {
    const inspect = spawnSync("docker", ["image", "inspect", "-f", "{{json .Config.Env}}", image as string], { encoding: "utf8" });
    expect(inspect.status, inspect.stderr).toBe(0);
    expect(JSON.parse(inspect.stdout) as string[]).toContain(MARKER);
  });
});
