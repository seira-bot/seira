// Each conversation a member opened or used while the owner shared this computer (server-private, 0600, never on the wire).
import { readFileSync, unlinkSync } from "node:fs";

import { writeFileAtomic } from "./atomic.ts";

const THREAD = /^[\w-]{1,128}$/;
const MAX_ENTRIES = 50_000;

type SaveFile = (file: string, text: string) => void;
const saveOwnerOnly: SaveFile = (file, text) => writeFileAtomic(file, text, { mode: 0o600 });
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/** Security invariant: this record fails closed. A file it cannot read or parse, or one over its limit, lists every
 * conversation. A save that fails removes the file, so the next start lists every conversation a person without the
 * admin scope opened again (`seedSharedMemberThreads`). It never drops a conversation to make room. */
export class SharedMemberThreads {
  private readonly threads = new Set<string>();
  private readonly file: string;
  private readonly max: number;
  private readonly saveFile: SaveFile;
  private found = false;
  private everyThread = false;

  constructor(file: string, max = MAX_ENTRIES, saveFile: SaveFile = saveOwnerOnly) {
    this.file = file;
    this.max = max;
    this.saveFile = saveFile;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if (missing(error)) return;
      console.warn(`shared member threads: could not read ${file}, so every member conversation stays confined: ${errorText(error)}`);
      this.found = true;
      this.everyThread = true;
      return;
    }
    this.found = true;
    const saved = readSaved(text);
    if (saved === "every" || saved.length > max) {
      this.everyThread = true;
      return;
    }
    for (const threadId of saved) if (THREAD.test(threadId)) this.threads.add(threadId);
  }

  get loaded(): boolean {
    return this.found;
  }

  has(threadId: string): boolean {
    return this.everyThread || this.threads.has(threadId);
  }

  add(threadId: string): void {
    if (this.everyThread || !THREAD.test(threadId) || this.threads.has(threadId)) return;
    if (this.threads.size >= this.max) this.listEveryThread();
    else this.threads.add(threadId);
    this.save();
  }

  seed(threadIds: Iterable<string>): void {
    for (const threadId of threadIds) if (THREAD.test(threadId)) this.threads.add(threadId);
    if (this.threads.size > this.max) this.listEveryThread();
    this.found = true;
    this.save();
  }

  private listEveryThread(): void {
    this.everyThread = true;
    this.threads.clear();
  }

  private save(): void {
    try {
      this.saveFile(this.file, JSON.stringify(this.everyThread ? { every: true } : [...this.threads]) + "\n");
    } catch (error) {
      console.warn(`shared member threads: could not save ${this.file}: ${errorText(error)}`);
      try {
        unlinkSync(this.file);
      } catch (removeError) {
        if (!missing(removeError)) console.warn(`shared member threads: could not remove ${this.file}: ${errorText(removeError)}`);
      }
    }
  }
}

function readSaved(text: string): string[] | "every" {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return "every";
  }
  if (Array.isArray(raw) && raw.every((threadId) => typeof threadId === "string")) return raw;
  return "every";
}
