// What sites keep in a profile folder, moved or deleted as files. Only while its Chrome is not running, but for reading
// the history. Chrome 159 keeps localStorage and sessionStorage in databases named LocalStorage and SessionStorage,
// earlier ones in folders named with a space.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

import { withPrivateCopy } from "../chrome-import/cookie-db.ts";

const TAB_STORAGE = /^Session ?Storage(?:-wal|-shm|-journal)?$/;
const TABS = /^Sessions(?:_Encrypted)?$/;
const SITE_STORAGE = /^(?:Local ?Storage(?:-wal|-shm|-journal)?|IndexedDB|WebStorage|Service Worker|File System|databases|Shared ?Storage(?:-wal|-shm|-journal)?)$/;

const OPEN_TABS = (name: string) => TABS.test(name) || TAB_STORAGE.test(name);
const PARKING = "seira-parking";
const PARKED = "seira-parked";

function inDefault(dir: string, matches: (name: string) => boolean): string[] {
  const folder = join(dir, "Default");
  return existsSync(folder) ? readdirSync(folder).filter(matches).map((name) => join(folder, name)) : [];
}

const remove = (path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

/** Moves the tabs Chrome would reopen, and what those tabs keep, aside until `unparkTabs`. */
export function parkTabs(dir: string): void {
  const parking = join(dir, PARKING);
  mkdirSync(parking, { recursive: true, mode: 0o700 });
  for (const path of inDefault(dir, OPEN_TABS)) renameSync(path, join(parking, path.slice(join(dir, "Default").length + 1)));
  renameSync(parking, join(dir, PARKED));
}

/** Puts parked tabs back in place of any Chrome opened since; also after a stop halfway through either move. */
export function unparkTabs(dir: string): void {
  const parking = join(dir, PARKING);
  const parked = join(dir, PARKED);
  if (existsSync(parked)) {
    inDefault(dir, OPEN_TABS).forEach(remove);
    renameSync(parked, parking);
  }
  if (!existsSync(parking)) return;
  for (const name of readdirSync(parking)) renameSync(join(parking, name), join(dir, "Default", name));
  remove(parking);
}

export const forgetParkedTabs = (dir: string): void => remove(join(dir, PARKED));

/** What each open tab keeps of the sites it showed (sessionStorage). */
export const eraseTabStorage = (dir: string): void => inDefault(dir, (name) => TAB_STORAGE.test(name)).forEach(remove);

/** What every site keeps but its cookies. */
export const eraseSiteStorage = (dir: string): void => inDefault(dir, (name) => SITE_STORAGE.test(name)).forEach(remove);

/** The addresses in the profile's history, for the sites that keep no cookie; none when it cannot be read. */
export function visitedUrls(dir: string): string[] {
  const history = join(dir, "Default", "History");
  if (!existsSync(history)) return [];
  try {
    return withPrivateCopy(history, {}, (db) => db.prepare("SELECT url FROM urls WHERE url LIKE 'http%'").all().map((row) => String(row.url)));
  } catch {
    return [];
  }
}
