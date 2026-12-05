import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  transports: ["internal"], name: "Laptop", userId: "email:her@example.test", createdAt: 1, lastUsedAt: null, emailConfirmedAt: 1, ...over,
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
      ["alg", "backedUp", "backupEligible", "createdAt", "emailConfirmedAt", "id", "lastUsedAt", "name", "publicKey", "rpId", "signCount", "transports", "userId"],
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

describe("passkey store: invalid records", () => {
  const saved = (dir: string) => JSON.parse(readFileSync(join(dir, PASSKEYS_FILE), "utf8"));

  it("F1 refuses to add or touch a record that the file schema would drop, and writes nothing", () => {
    const dir = folder();
    const store = createPasskeyStore({ dataDir: dir });
    expect(store.add("her@example.test", key("c1", { userId: "x".repeat(400) }))).toEqual({ ok: false, reason: "invalid" });
    expect(existsSync(join(dir, PASSKEYS_FILE))).toBe(false);
    expect(store.add("her@example.test", key("c1"))).toEqual({ ok: true });
    const before = readFileSync(join(dir, PASSKEYS_FILE), "utf8");
    store.touch("c1", { signCount: -1, backedUp: false });
    expect(readFileSync(join(dir, PASSKEYS_FILE), "utf8")).toBe(before);
    expect(store.find("c1")?.credential.signCount).toBe(0);
  });

  it("F1 keeps a record with the longest address as the owner id", () => {
    const store = createPasskeyStore({ dataDir: folder() });
    expect(store.add("her@example.test", key("c1", { userId: `email:${"a".repeat(240)}@example.test` }))).toEqual({ ok: true });
  });

  it("F1 drops only the bad record at start, keeps the rest, and keeps a copy of the old file", () => {
    const dir = folder();
    const good = key("good");
    const bad = { ...key("bad"), userId: "x".repeat(900) };
    writeFileSync(join(dir, PASSKEYS_FILE), JSON.stringify({
      version: 1,
      people: { "her@example.test": { handle: "h1", credentials: [good, bad] }, "him@example.test": { handle: "h2", credentials: [key("other")] } },
    }));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = createPasskeyStore({ dataDir: dir });
    expect(store.find("good")).toBeDefined();
    expect(store.find("other")).toBeDefined();
    expect(store.find("bad")).toBeUndefined();
    expect(error.mock.calls.flat().join("\n")).toContain("1 passkey records");
    expect(error.mock.calls.flat().join("\n")).not.toContain("example.test");
    store.touch("good", { signCount: 1, backedUp: false });
    expect(readdirSync(dir).some((name) => name.startsWith(`${PASSKEYS_FILE}.damaged-`))).toBe(true);
    expect(saved(dir).people["her@example.test"].credentials.map((entry: Passkey) => entry.id)).toEqual(["good"]);
  });

  it("F1 still counts a wrong top-level shape as a damaged file", () => {
    const dir = folder();
    writeFileSync(join(dir, PASSKEYS_FILE), JSON.stringify({ version: 2, people: {} }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const store = createPasskeyStore({ dataDir: dir });
    store.add("her@example.test", key("c1"));
    expect(readdirSync(dir).some((name) => name.startsWith(`${PASSKEYS_FILE}.damaged-`))).toBe(true);
  });
});

describe("passkey store: email sign-in time", () => {
  const HOUR = 3_600_000;

  it("F2 uses createdAt for a record saved before the field existed", () => {
    const dir = folder();
    const { emailConfirmedAt: _unused, ...old } = key("c1", { createdAt: 77 });
    writeFileSync(join(dir, PASSKEYS_FILE), JSON.stringify({ version: 1, people: { "her@example.test": { handle: "h1", credentials: [old] } } }));
    expect(createPasskeyStore({ dataDir: dir }).find("c1")?.credential.emailConfirmedAt).toBe(77);
  });

  it("F2 confirmEmail moves every passkey of the address forward, and writes only for a move of more than one hour", () => {
    const dir = folder();
    const store = createPasskeyStore({ dataDir: dir });
    store.add("her@example.test", key("c1", { emailConfirmedAt: 1000 }));
    store.add("her@example.test", key("c2", { emailConfirmedAt: 2000 }));
    store.add("him@example.test", key("c3", { emailConfirmedAt: 1000 }));
    const before = readFileSync(join(dir, PASSKEYS_FILE), "utf8");
    store.confirmEmail("Her@example.test", 1000 + HOUR);
    expect(readFileSync(join(dir, PASSKEYS_FILE), "utf8")).toBe(before);
    store.confirmEmail("her@example.test", 5000 + HOUR);
    expect(store.find("c1")?.credential.emailConfirmedAt).toBe(5000 + HOUR);
    expect(store.find("c2")?.credential.emailConfirmedAt).toBe(5000 + HOUR);
    expect(store.find("c3")?.credential.emailConfirmedAt).toBe(1000);
    expect(createPasskeyStore({ dataDir: dir }).find("c1")?.credential.emailConfirmedAt).toBe(5000 + HOUR);
    store.confirmEmail("nobody@example.test", 9 * HOUR);
  });
});

describe("passkey store: user id after an email sign-in", () => {
  const HOUR = 3_600_000;
  const ids = (store: ReturnType<typeof createPasskeyStore>, email: string) => store.list(email).map((passkey) => passkey.id);

  it("confirmEmail with another user id removes the passkeys of the old identity, returns their ids and saves", () => {
    const dir = folder();
    const store = createPasskeyStore({ dataDir: dir });
    store.add("her@example.test", key("c1", { emailConfirmedAt: 1000 }));
    store.add("her@example.test", key("c2", { emailConfirmedAt: 1000 }));
    store.add("him@example.test", key("c3", { emailConfirmedAt: 1000, userId: "email:him@example.test" }));
    const result = store.confirmEmail("her@example.test", 1000 + 60_000, "acct-9");
    expect(result.saved).toBe(true);
    expect(result.removed.sort()).toEqual(["c1", "c2"]);
    expect(store.find("c1")).toBeUndefined();
    expect(store.find("c3")?.credential.userId).toBe("email:him@example.test");
    const again = createPasskeyStore({ dataDir: dir });
    expect(again.find("c1")).toBeUndefined();
    expect(again.find("c2")).toBeUndefined();
    expect(again.find("c3")).toBeDefined();
  });

  it("confirmEmail with the same user id keeps the passkeys, never changes their user id and moves the date", () => {
    const dir = folder();
    const store = createPasskeyStore({ dataDir: dir });
    store.add("her@example.test", key("c1", { emailConfirmedAt: 1000, userId: "acct-9" }));
    expect(store.confirmEmail("her@example.test", 1000 + 2 * HOUR, "acct-9")).toEqual({ removed: [], saved: true });
    expect(store.find("c1")?.credential).toMatchObject({ userId: "acct-9", emailConfirmedAt: 1000 + 2 * HOUR });
    const saved = readFileSync(join(dir, PASSKEYS_FILE), "utf8");
    expect(store.confirmEmail("her@example.test", 1000 + 2 * HOUR + 60_000, "acct-9")).toEqual({ removed: [], saved: true });
    expect(readFileSync(join(dir, PASSKEYS_FILE), "utf8")).toBe(saved);
  });

  it("confirmEmail removes only the passkeys of other user ids in a mixed address", () => {
    const dir = folder();
    const store = createPasskeyStore({ dataDir: dir });
    store.add("her@example.test", key("c1", { emailConfirmedAt: 1000, userId: "acct-9" }));
    store.add("her@example.test", key("c2", { emailConfirmedAt: 1000, userId: "acct-1" }));
    const handle = store.handleFor("her@example.test");
    expect(store.confirmEmail("her@example.test", 5000, "acct-9")).toEqual({ removed: ["c2"], saved: true });
    expect(ids(store, "her@example.test")).toEqual(["c1"]);
    expect(store.find("c1")?.credential).toMatchObject({ userId: "acct-9", emailConfirmedAt: 5000 });
    expect(store.handleFor("her@example.test")).toBe(handle);
  });

  it("confirmEmail removes the person entry when the last passkey goes, so a new handle is made", () => {
    const dir = folder();
    const store = createPasskeyStore({ dataDir: dir });
    store.add("her@example.test", key("c1"));
    const handle = store.handleFor("her@example.test");
    store.confirmEmail("her@example.test", 5000, "acct-9");
    expect(store.owners()).not.toContain("her@example.test");
    expect(store.handleFor("her@example.test")).not.toBe(handle);
  });

  it("confirmEmail without a valid user id only moves dates and returns nothing", () => {
    const store = createPasskeyStore({ dataDir: folder() });
    store.add("her@example.test", key("c1", { emailConfirmedAt: 1000 }));
    expect(store.confirmEmail("her@example.test", 1000 + 2 * HOUR)).toEqual({ removed: [], saved: true });
    expect(store.confirmEmail("her@example.test", 1000 + 4 * HOUR, "")).toEqual({ removed: [], saved: true });
    expect(store.confirmEmail("her@example.test", 1000 + 6 * HOUR, "x".repeat(321))).toEqual({ removed: [], saved: true });
    expect(store.find("c1")?.credential.userId).toBe("email:her@example.test");
  });

  it("confirmEmail still removes the passkeys in memory when the save fails", () => {
    const dir = folder();
    const store = createPasskeyStore({ dataDir: dir });
    store.add("her@example.test", key("c1"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, "a file where the folder was");
    expect(store.confirmEmail("her@example.test", 5000, "acct-9")).toEqual({ removed: ["c1"], saved: false });
    expect(store.find("c1")).toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("confirmEmail keeps saying not saved for that address until the removal is on disk", () => {
    const dir = folder();
    const store = createPasskeyStore({ dataDir: dir });
    store.add("her@example.test", key("c1"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, "a file where the folder was");
    expect(store.confirmEmail("her@example.test", 5000, "acct-9")).toEqual({ removed: ["c1"], saved: false });
    expect(store.confirmEmail("Her@Example.test", 6000, "acct-9")).toEqual({ removed: [], saved: false });
    expect(store.confirmEmail("other@example.test", 6000, "acct-2")).toEqual({ removed: [], saved: true });
    rmSync(dir, { force: true });
    expect(store.confirmEmail("her@example.test", 7000, "acct-9")).toEqual({ removed: [], saved: true });
    expect(createPasskeyStore({ dataDir: dir }).find("c1")).toBeUndefined();
    expect(store.confirmEmail("her@example.test", 8000, "acct-9")).toEqual({ removed: [], saved: true });
  });

  it("touch says false when the counter cannot be saved, and keeps the old counter", () => {
    const dir = folder();
    const store = createPasskeyStore({ dataDir: dir });
    store.add("her@example.test", key("c1"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, "a file where the folder was");
    expect(store.touch("c1", { signCount: 4, backedUp: false })).toBe(false);
    expect(store.find("c1")?.credential.signCount).toBe(0);
  });
});

describe("passkey store: failed writes and owners", () => {
  it("F3 forget keeps memory and disk the same when the write fails", () => {
    const dir = folder();
    const store = createPasskeyStore({ dataDir: dir });
    store.add("her@example.test", key("c1"));
    const before = readFileSync(join(dir, PASSKEYS_FILE), "utf8");
    vi.spyOn(console, "error").mockImplementation(() => {});
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, "a file where the folder was");
    store.forget(["her@example.test"]);
    expect(store.find("c1")).toBeDefined();
    expect(before).toContain("c1");
  });

  it("F3 lists the owners", () => {
    const store = createPasskeyStore({ dataDir: folder() });
    store.add("her@example.test", key("c1"));
    store.add("him@example.test", key("c2"));
    expect(store.owners().sort()).toEqual(["her@example.test", "him@example.test"]);
  });
});
