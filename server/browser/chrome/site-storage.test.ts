import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";

import { removeTempDir } from "../../testing/cleanup.ts";
import { eraseSiteStorage, eraseTabStorage, forgetParkedTabs, parkTabs, unparkTabs, visitedUrls } from "./site-storage.ts";

const folders: string[] = [];
afterAll(async () => { for (const folder of folders) await removeTempDir(folder); });

function profile(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "seira-site-storage-"));
  folders.push(dir);
  mkdirSync(join(dir, "Default"));
  write(dir, files);
  return dir;
}
function write(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, "Default", path, ".."), { recursive: true });
    writeFileSync(join(dir, "Default", path), text);
  }
}
const read = (dir: string, path: string) => readFileSync(join(dir, "Default", path), "utf8");
const names = (dir: string) => readdirSync(join(dir, "Default")).sort();

const TABS = { "Sessions/Session_1": "tabs", "Sessions_Encrypted/Session_1": "tabs", SessionStorage: "kept", "Session Storage/LOG": "kept" };

describe("the tabs of a closed profile", () => {
  it("come back in place of what a visit wrote, with no log of the visit's beside them", () => {
    const dir = profile({ ...TABS, Cookies: "jar" });
    parkTabs(dir);
    expect(names(dir)).toEqual(["Cookies"]);
    write(dir, { "Sessions/Session_2": "blank", SessionStorage: "blank", "SessionStorage-wal": "blank", Cookies: "newer" });
    unparkTabs(dir);
    expect(names(dir)).toEqual(["Cookies", "Session Storage", "SessionStorage", "Sessions", "Sessions_Encrypted"]);
    expect(readdirSync(join(dir, "Default", "Sessions"))).toEqual(["Session_1"]);
    expect([read(dir, "SessionStorage"), read(dir, "Cookies")]).toEqual(["kept", "newer"]);
    expect(readdirSync(dir)).toEqual(["Default"]);
  });

  it("are all there after a stop halfway through setting them aside or giving them back", () => {
    const dir = profile(TABS);
    const parking = join(dir, "seira-parking");
    mkdirSync(parking);
    renameSync(join(dir, "Default", "Sessions"), join(parking, "Sessions"));
    unparkTabs(dir);
    expect(names(dir)).toEqual(["Session Storage", "SessionStorage", "Sessions", "Sessions_Encrypted"]);
    expect(existsSync(parking)).toBe(false);
  });

  it("are gone once forgotten", () => {
    const dir = profile(TABS);
    parkTabs(dir);
    forgetParkedTabs(dir);
    unparkTabs(dir);
    expect(names(dir)).toEqual([]);
  });

  it("opens a profile that has none", () => {
    const dir = mkdtempSync(join(tmpdir(), "seira-site-storage-"));
    folders.push(dir);
    parkTabs(dir);
    unparkTabs(dir);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("what sites stored", () => {
  it("is erased apart from the profile's own files", () => {
    const own = { Cookies: "jar", History: "h", Preferences: "p", "Sessions/Session_1": "tabs" };
    const dir = profile({ ...own, ...TABS, LocalStorage: "x", "LocalStorage-wal": "x", "Local Storage/leveldb/1": "x", "IndexedDB/a/1": "x", "WebStorage/QuotaManager": "x", "Service Worker/Database/1": "x" });
    eraseTabStorage(dir);
    expect(names(dir)).not.toContain("SessionStorage");
    expect(names(dir)).not.toContain("Session Storage");
    expect(names(dir)).toContain("LocalStorage");
    eraseSiteStorage(dir);
    expect(names(dir)).toEqual(["Cookies", "History", "Preferences", "Sessions", "Sessions_Encrypted"]);
  });

  it("names the web addresses in the history, and none when it cannot be read", () => {
    const dir = profile({});
    expect(visitedUrls(dir)).toEqual([]);
    const db = new DatabaseSync(join(dir, "Default", "History"));
    db.exec("CREATE TABLE urls (url TEXT); INSERT INTO urls VALUES ('https://shop.example/a'), ('chrome://settings/'), ('http://forum.example/')");
    db.close();
    expect(visitedUrls(dir)).toEqual(["https://shop.example/a", "http://forum.example/"]);
    writeFileSync(join(dir, "Default", "History"), "not a database");
    expect(visitedUrls(dir)).toEqual([]);
  });
});
