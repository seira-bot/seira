import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createEstateTarget, ESTATE_TARGET_FILE } from "./estate-target.ts";

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "seira-estate-target-")); });
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

const HERE = { origin: "https://seira.example.test", audience: "link" } as const;
const make = (server: boolean, links: boolean, publishesOverConnection = true) =>
  createEstateTarget({ dataDir, address: server ? HERE : null, connected: () => links, publishesOverConnection });

describe("where new Estates go", () => {
  it.each([
    [true, true, "server"], [true, false, "server"], [false, true, "link"], [false, false, null],
  ] as const)("with this server %s and Seira links %s, is %s until someone chooses", (server, links, target) => {
    expect(make(server, links).status()).toEqual({ server: server ? { address: HERE.origin, audience: "link" } : null, link: links, target, chosen: null, lost: false });
  });

  it("offers no Seira links while publishing over the connection is turned off", () => {
    const target = createEstateTarget({ dataDir, address: HERE, connected: () => true, publishesOverConnection: false });
    expect(target.status()).toMatchObject({ link: false, target: "server" });
    expect(target.choose("link")).toBe(false);
    expect(target.status().chosen).toBeNull();
  });

  it("keeps a choice over a restart, in a file for the owner alone", () => {
    expect(make(true, true).choose("link")).toBe(true);
    expect(make(true, true).current()).toBe("link");
    expect(JSON.parse(readFileSync(join(dataDir, ESTATE_TARGET_FILE), "utf8"))).toEqual({ version: 1, target: "link" });
    if (process.platform !== "win32") expect(statSync(join(dataDir, ESTATE_TARGET_FILE)).mode & 0o777).toBe(0o600);
  });

  it("refuses a way that doesn't work, and changes nothing", () => {
    const target = make(true, false);
    expect(target.choose("link")).toBe(false);
    expect(target.status()).toMatchObject({ target: "server", chosen: null });
  });

  it("puts nothing on the other way when the chosen one stops working", () => {
    make(true, true).choose("link");
    const down = make(true, false);
    expect(down.status()).toMatchObject({ link: false, target: null, chosen: "link" });
    expect(down.choose("server")).toBe(true);
    expect(down.current()).toBe("server");
    expect(make(false, true).status()).toMatchObject({ target: null, chosen: "server" });
  });

  it("puts nothing online after a damaged choice, until an admin chooses again", () => {
    writeFileSync(join(dataDir, ESTATE_TARGET_FILE), '{"version":1,"tar');
    const target = make(true, true);
    expect(target.status()).toMatchObject({ target: null, chosen: null, lost: true });
    expect(target.waits()).toBe(true);
    expect(target.choose("server")).toBe(true);
    expect(target.status()).toMatchObject({ target: "server", lost: false });
    expect(target.waits()).toBe(false);
  });
});
