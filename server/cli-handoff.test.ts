import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { parseHandoffArgs, runHandoffCli } from "./cli-handoff.ts";
import { OWNER_HANDOFF_FILE, OWNER_HANDOFF_KEY_FILE } from "./owner-handoff.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const undo: Array<() => unknown> = [];
afterEach(async () => { for (const step of undo.splice(0).reverse()) await step(); });

const newKey = () => randomBytes(32).toString("base64url");
const ada = { id: "acct_1234", email: "ada@example.test" }, bob = { id: "acct_5678", email: "bob@example.test" };
const record = (owner = ada, key = newKey()) => ({ version: 1, key, owner, address: "https://studio.example.test" });

function world({ running = true, tunnel = null as string | null, env = {} as NodeJS.ProcessEnv, sessions = [] as Array<{ id: string; owner?: string }>, trusted = true, other = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "seira-handoff-cli-"));
  undo.push(() => removeTempDir(dir));
  const lines: string[] = [], keyFile = join(dir, OWNER_HANDOFF_KEY_FILE), choiceFile = join(dir, OWNER_HANDOFF_FILE);
  const onLook = vi.fn(), logout = vi.fn(async () => 0), ended: string[] = [];
  const run = (argv: string[], input: unknown = null) => runHandoffCli([...argv, "--data-dir", dir], {
    io: { log: (line) => lines.push(line), error: (line) => lines.push(line) }, env, stdin: async () => (typeof input === "string" ? input : JSON.stringify(input)), logout, running: async () => running && !other, tunnelAccount: () => (tunnel === "?" ? { unreadable: "tunnel.json" } : { email: tunnel }),
    api: async (_port, path, init) => {
      if (!running) throw new Error("nobody answers");
      if (path === "/api/cloud/pairing") { onLook(); return { status: 405, body: {} }; }
      if (!trusted) return { status: 403, body: {} };
      if (init?.method === "DELETE") { ended.push(path.split("/").at(-1)!); return { status: 200, body: {} }; }
      return { status: 200, body: { sessions } };
    },
  });
  const owned = (id: string, off = false) => writeFileSync(choiceFile, JSON.stringify({ version: 1, ...(off ? { off } : {}), owner: { id, print: "p".repeat(43) } }), { mode: 0o600 });
  return { dir, lines, keyFile, run, onLook, logout, ended, owned, read: () => JSON.parse(readFileSync(keyFile, "utf8")), said: () => lines.join("\n") };
}

it("reads the command and never a key from an argument", () => {
  expect(parseHandoffArgs(["place", "--new-owner", "--port", "9"], {})).toMatchObject({ command: "place", newOwner: true, port: 9 });
  for (const argv of [[], ["place", newKey()], ["remove", "--new-owner"], ["status", "--end-sessions"], ["place", "--port", "x"], ["place", "--data-dir"]]) expect(parseHandoffArgs(argv, {}), argv.join(" ")).toHaveProperty("error");
});

describe("placing a key", () => {
  it("writes it for the server's user only, tells the server, and never prints it", async () => {
    const { run, read, keyFile, onLook, said } = world(), first = record();
    expect(await run(["place"], first)).toBe(0);
    expect(read()).toEqual(first);
    if (process.platform !== "win32") expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(onLook).toHaveBeenCalled();
    expect(said()).toContain("ada@example.test");
    expect(await run(["status"])).toBe(0);
    expect(said()).not.toContain(first.key);
  });

  it("refuses what is not a key record, and a server that is managed", async () => {
    const { run, keyFile } = world();
    for (const input of ["", "{", "{}", { ...record(), key: "short" }, { ...record(), address: "http://studio.example.test" }]) expect(await run(["place"], input)).toBe(1);
    expect(existsSync(keyFile)).toBe(false);
    expect(await world({ env: { SEIRA_CLOUD_ROLE: "home" } }).run(["place"], record())).toBe(1);
  });

  it("offers to end what the old key opened, and ends only that when asked", async () => {
    const { run, said, ended } = world({ sessions: [{ id: "one", owner: "ada@example.test" }, { id: "phone" }] });
    await run(["place"], record());
    expect(said()).not.toContain("--end-sessions");
    expect(await run(["place"], record())).toBe(0);
    expect(said()).toContain("--end-sessions");
    expect(ended).toEqual([]);
    expect(await run(["place", "--end-sessions"], record())).toBe(0);
    expect(ended).toEqual(["one"]);
  });

  it("ends the sign-ins also when the key is already here", async () => {
    const { run, ended } = world({ sessions: [{ id: "one", owner: "ada@example.test" }] }), same = record();
    await run(["place"], same);
    expect(await run(["place", "--end-sessions"], same)).toBe(0);
    expect(ended).toEqual(["one"]);
  });
});

describe("removing the key", () => {
  it("deletes the file and offers to end the sign-ins", async () => {
    const { run, keyFile, said, onLook } = world({ sessions: [{ id: "one", owner: "ada@example.test" }] });
    await run(["place"], record()); onLook.mockClear();
    expect(await run(["remove"])).toBe(0);
    expect(existsSync(keyFile)).toBe(false);
    expect(onLook).toHaveBeenCalled();
    expect(said()).toContain("--end-sessions");
  });

  it("fails when the sign-ins cannot be ended as asked, with the key gone", async () => {
    for (const how of [{ running: false }, { trusted: false }, { other: true }]) {
      const { run, keyFile, ended, onLook } = world({ ...how, sessions: [{ id: "one", owner: "ada@example.test" }] });
      await run(["place"], record());
      expect(await run(["remove", "--end-sessions"])).toBe(1);
      expect(existsSync(keyFile)).toBe(false);
      expect(ended).toEqual([]);
      if ("other" in how) expect(onLook).not.toHaveBeenCalled();
    }
  });
});

describe("a new owner", () => {
  it("needs --new-owner and a new key, and only a new owner takes it", async () => {
    const { run, read, owned, said } = world(), first = record();
    expect(await run(["place", "--new-owner"], first)).toBe(1);
    await run(["place"], first); owned(ada.id);
    expect(await run(["place"], record(bob))).toBe(1);
    expect(said()).toContain("--new-owner");
    expect(await run(["place", "--new-owner"], record(bob, first.key))).toBe(1);
    expect(await run(["place", "--new-owner"], record(ada))).toBe(1);
    expect(read()).toEqual(first);
  });

  it("names the owner before it, also when that key is gone, and ignores one in the input", async () => {
    const { run, read, owned, onLook, said } = world(), seen: unknown[] = [];
    owned(ada.id);
    onLook.mockImplementation(() => { seen.push(read()); owned(bob.id); });
    expect(await run(["place", "--new-owner"], { ...record(bob), replacesOwner: "acct_9999" })).toBe(0);
    expect(seen).toEqual([expect.objectContaining({ owner: bob, replacesOwner: ada.id })]);
    expect(read()).not.toHaveProperty("replacesOwner");
    expect(said()).toContain("every sign-in of the previous owner has ended");
  });

  it("says so when the server has not ended the sign-ins, and can run again", async () => {
    const up = world(), next = record(bob);
    await up.run(["place"], record());
    expect(await up.run(["place", "--new-owner"], next)).toBe(1);
    expect(up.said()).toContain("NOT ended yet");
    expect(await up.run(["place", "--new-owner"], next)).toBe(1);
    expect(up.said()).not.toContain("needs a new key");
    const down = world({ running: false });
    down.owned(ada.id);
    expect(await down.run(["place", "--new-owner"], record(bob))).toBe(0);
    expect(down.said()).toContain("when it next starts");
  });

  it("leaves the previous owner's tunnel account first, and keeps the new owner's", async () => {
    const old = world({ tunnel: "ada@example.test" });
    old.owned(ada.id);
    old.logout.mockResolvedValueOnce(1);
    expect(await old.run(["place", "--new-owner"], record(bob))).toBe(1);
    expect(existsSync(old.keyFile)).toBe(false);
    await old.run(["place", "--new-owner"], record(bob));
    expect(old.logout).toHaveBeenCalledTimes(2);
    const unread = world({ tunnel: "?" });
    unread.owned(ada.id);
    expect(await unread.run(["place", "--new-owner"], record(bob))).toBe(1);
    expect(existsSync(unread.keyFile)).toBe(false);
    const own = world({ tunnel: "Bob@example.test" });
    own.owned(ada.id);
    await own.run(["place", "--new-owner"], record(bob));
    expect(own.logout).not.toHaveBeenCalled();
  });
});
