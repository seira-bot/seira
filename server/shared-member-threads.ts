// Each conversation a member opened or used while the owner shared this computer (server-private, 0600, never on the wire).
import { readFileSync } from "node:fs";

import { writeFileAtomic } from "./atomic.ts";

const THREAD = /^[\w-]{1,128}$/;
const MAX_ENTRIES = 50_000;

export class SharedMemberThreads {
  private readonly threads = new Set<string>();
  private readonly file: string;
  private readonly max: number;

  constructor(file: string, max = MAX_ENTRIES) {
    this.file = file;
    this.max = max;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return;
    }
    if (!Array.isArray(raw)) return;
    for (const threadId of raw) {
      if (typeof threadId === "string" && THREAD.test(threadId)) this.threads.add(threadId);
    }
    this.trim();
  }

  has(threadId: string): boolean {
    return this.threads.has(threadId);
  }

  add(threadId: string): void {
    if (!THREAD.test(threadId) || this.threads.has(threadId)) return;
    this.threads.add(threadId);
    this.trim();
    try {
      writeFileAtomic(this.file, JSON.stringify([...this.threads]) + "\n", { mode: 0o600 });
    } catch (error) {
      console.warn(`shared member threads: could not save ${this.file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private trim(): void {
    while (this.threads.size > this.max) this.threads.delete(this.threads.values().next().value!);
  }
}
