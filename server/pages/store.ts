import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { readEstateAccess, type EstateAccess, type OwnEstateAudience } from "../../shared/estate-access.ts";
import { PAGE_ID } from "../../shared/published-page.ts";
import type { CopyOrigin } from "../../shared/shared-copy.ts";
import { writeFileAtomic } from "../atomic.ts";

/** One page this server published: its link, the bot that owns it, the file or folder it came from, and the chat cards
 * that show it (patched when it is unpublished). */
export interface PublishedPageRecord {
  pageId: string;
  url: string;
  title: string;
  botId: string;
  source: string;
  /** The document or sheet the page is a read-only copy of, its conversation, and the change of it that the page shows. */
  copyOf?: CopyOrigin & { threadId: string; seq: number };
  cards: Array<{ threadId: string; messageId: string }>;
  createdAt: number;
  updatedAt: number;
  /** Published again by itself whenever its folder changes (publish_page `live`). */
  live?: true;
  /** The folder's fingerprint when it was last published, for a live page. */
  signature?: string;
  /** The upload's answer was lost: the page may be public, and stays listed so it can be unpublished. */
  uncertain?: boolean;
  /** Set on a page this server serves itself: who could open it at the address it was published for. */
  audience?: OwnEstateAudience;
  /** Who could open a Seira link when it was last published; absent, anyone with the link. */
  access?: Exclude<EstateAccess, "link">;
}

const MAX_RECORDS = 5_000, MAX_CARDS = 50;

/** The pages this server published, kept in one small JSON file in the data dir. Unpublished pages are dropped. */
export class PublishedPagesStore {
  private records: PublishedPageRecord[];
  private readonly file: string;
  /** False when the file is there but some of it could not be read, so a page may be missing from the list. */
  readonly whole: boolean;

  constructor(file: string) {
    this.file = file;
    ({ records: this.records, whole: this.whole } = PublishedPagesStore.read(file));
  }

  private static read(file: string): { records: PublishedPageRecord[]; whole: boolean } {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; pages?: unknown };
      if (parsed.version !== 1 || !Array.isArray(parsed.pages)) return { records: [], whole: false };
      const records = parsed.pages.filter((page): page is PublishedPageRecord => typeof page?.pageId === "string" && PAGE_ID.test(page.pageId) && typeof page.url === "string" && typeof page.botId === "string");
      for (const record of records) {
        const access = readEstateAccess(record.access);
        if (!access || access === "link") delete record.access;
      }
      return { records, whole: records.length === parsed.pages.length };
    } catch (error) {
      return { records: [], whole: (error as NodeJS.ErrnoException).code === "ENOENT" };
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileAtomic(this.file, JSON.stringify({ version: 1, pages: this.records }), { mode: 0o600 });
  }

  get(pageId: string): PublishedPageRecord | null {
    return this.records.find((record) => record.pageId === pageId) ?? null;
  }

  /** The bot's own page from this file or folder, so publishing it again keeps its link. */
  fromSource(botId: string, source: string): PublishedPageRecord | null {
    return this.records.find((record) => record.botId === botId && record.source === source) ?? null;
  }

  list(): readonly PublishedPageRecord[] {
    return this.records;
  }

  /** Records a publish (a new page or an update) and the card that shows it. */
  published(input: { pageId: string; url: string; title: string; botId: string; source: string; card: { threadId: string; messageId: string } | null;
    live?: boolean; signature?: string | null; uncertain?: boolean; audience?: OwnEstateAudience; access?: EstateAccess; copyOf?: PublishedPageRecord["copyOf"] }, now = Date.now()): PublishedPageRecord {
    const existing = this.get(input.pageId);
    const cards = [...(existing?.cards ?? []), ...(input.card ? [input.card] : [])].slice(-MAX_CARDS);
    const record: PublishedPageRecord = { pageId: input.pageId, url: input.url, title: input.title, botId: input.botId, source: input.source, cards,
      createdAt: existing?.createdAt ?? now, updatedAt: now,
      ...(input.copyOf ? { copyOf: input.copyOf } : {}),
      ...(input.live ? { live: true as const, ...(input.signature ? { signature: input.signature } : {}) } : {}), ...(input.uncertain ? { uncertain: true } : {}),
      ...(input.audience ? { audience: input.audience } : {}), ...(!input.audience && input.access && input.access !== "link" ? { access: input.access } : {}) };
    this.records = [...this.records.filter((each) => each.pageId !== input.pageId), record].slice(-MAX_RECORDS);
    this.save();
    return record;
  }

  forget(pageId: string): PublishedPageRecord | null {
    const existing = this.get(pageId);
    if (!existing) return null;
    this.records = this.records.filter((record) => record.pageId !== pageId);
    this.save();
    return existing;
  }
}
