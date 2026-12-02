import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createPasskeyStore, MAX_PASSKEYS_PER_PERSON, PASSKEYS_FILE, type Passkey } from "./passkeys.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await removeTempDir(dir);
});
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "seira-passkeys-"));
  dirs.push(dir);
  return dir;
};
const key = (id: string, over: Partial<Passkey> = {}): Passkey => ({
  id, publicKey: "AAAA", alg: -7, rpId: "seira.example.com", signCount: 0, backupEligible: false, backedUp: false,
  transports: ["internal"], name: "Laptop", userId: "email:her@example.test", createdAt: 1, lastUsedAt: null, ...over,
});

describe("passkey store", () => {
  it("AC-01 keeps only public data in passkeys.json, with mode 0600", () => {
    const dir = folder();
    const store = createPasskeyStore({ dataDir: dir });
    expect(store.add("Her@Example.test", key("c1"))).toEqual({ ok: true });
    const file = join(dir, PASSKEYS_FILE);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(Object.keys(saved.people["her@example.test"].credentials[0]).sort()).toEqual(
      ["alg", "backedUp", "backupEligible", "createdAt", "id", "lastUsedAt", "name", "publicKey", "rpId", "signCount", "transports", "userId"],
    );
    expect(readdirSync(dir).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("keeps one handle per person and a different one for another person", () => {
    const store = createPasskeyStore({ dataDir: folder() });
    const handle = store.handleFor("her@example.test");
    expect(handle).toMatch(/^[\w-]{43}$/);
    expect(store.handleFor("HER@example.test")).toBe(handle);
    store.add("her@example.test", key("c1"));
    expect(store.handleFor("her@example.test")).toBe(handle);
    expect(store.handleFor("him@example.test")).not.toBe(handle);
    expect(store.handleFor("not an address")).toBeNull();
  });

  it("reloads from the file, finds a credential and lists the ids", () => {
    const dir = folder();
    const first = createPasskeyStore({ dataDir: dir });
    const handle = first.handleFor("her@example.test");
    first.add("her@example.test", key("c1"));
    const again = createPasskeyStore({ dataDir: dir });
    expect(again.find("c1")).toMatchObject({ email: "her@example.test", handle });
    expect(again.allIds("her@example.test")).toEqual(["c1"]);
    expect(again.find("zzz")).toBeUndefined();
  });

  it("refuses an 11th passkey and a credential id that exists anywhere", () => {
    const store = createPasskeyStore({ dataDir: folder() });
    for (let index = 0; index < MAX_PASSKEYS_PER_PERSON; index += 1) expect(store.add("her@example.test", key(`c${index}`))).toEqual({ ok: true });
    expect(store.add("her@example.test", key("extra"))).toEqual({ ok: false, reason: "limit" });
    expect(store.count("her@example.test")).toBe(10);
    expect(store.add("him@example.test", key("c3"))).toEqual({ ok: false, reason: "duplicate" });
  });

  it("touch saves the counter and the dates; remove deletes one passkey of that person only", () => {
    const store = createPasskeyStore({ dataDir: folder() });
    store.add("her@example.test", key("c1"));
    store.touch("c1", { signCount: 7, backedUp: true, at: 99 });
    expect(store.find("c1")?.credential).toMatchObject({ signCount: 7, backedUp: true, lastUsedAt: 99 });
    expect(store.remove("him@example.test", "c1")).toBe(false);
    expect(store.remove("her@example.test", "c1")).toBe(true);
    expect(store.find("c1")).toBeUndefined();
  });

  it("AC-09 forget deletes the passkeys of the people named", () => {
    const dir = folder();
    const store = createPasskeyStore({ dataDir: dir });
    store.add("her@example.test", key("c1"));
    store.add("him@example.test", key("c2"));
    store.forget(["Her@example.test"]);
    expect(store.find("c1")).toBeUndefined();
    expect(store.find("c2")).toBeDefined();
    expect(createPasskeyStore({ dataDir: dir }).find("c1")).toBeUndefined();
  });

  it("AC-15 forget with an empty set deletes nothing and writes nothing", () => {
    const dir = folder();
    const store = createPasskeyStore({ dataDir: dir });
    store.add("her@example.test", key("c1"));
    const before = readFileSync(join(dir, PASSKEYS_FILE), "utf8");
    store.forget(new Set());
    store.forget(["nobody@example.test"]);
    expect(store.find("c1")).toBeDefined();
    expect(readFileSync(join(dir, PASSKEYS_FILE), "utf8")).toBe(before);
  });

  it("starts empty on a corrupt file, keeps it, and keeps a copy when the next passkey is added", () => {
    const dir = folder();
    writeFileSync(join(dir, PASSKEYS_FILE), "{ not json");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = createPasskeyStore({ dataDir: dir });
    expect(error).toHaveBeenCalled();
    expect(store.count("her@example.test")).toBe(0);
    expect(readFileSync(join(dir, PASSKEYS_FILE), "utf8")).toBe("{ not json");
    store.add("her@example.test", key("c1"));
    expect(readdirSync(dir).some((name) => name.startsWith(`${PASSKEYS_FILE}.damaged-`))).toBe(true);
    expect(existsSync(join(dir, PASSKEYS_FILE))).toBe(true);
    expect(createPasskeyStore({ dataDir: dir }).find("c1")).toBeDefined();
  });
});
