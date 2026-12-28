import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import type { SkillDraft } from "../../shared/skill-workshop.ts";
import { writeFileAtomic } from "../atomic.ts";

import { directoryEntryState, entryPresence, readRegularFile } from "../skill-storage.ts";

const limit = 8 * 1024 * 1024;
const text = z.string();
const file = z.object({ path: text, content: text });
const proposal = z.object({
  id: text, name: text, at: z.number(), before: text, after: text, reason: text,
  recipients: z.array(text), scope: z.enum(["bot", "project", "team"]), project: text.optional(),
  warnings: z.array(text), references: z.array(text).optional(),
  threadId: text, projectId: text.optional(), evidenceId: text.optional(), evidenceReplyId: text.optional(),
  other: z.object({ name: text, base: text }).optional(),
  base: text, audience: text, automatic: z.boolean(), tested: z.boolean().optional(),
  files: z.array(file).optional(), fingerprint: text,
});
const state = z.object({
  drafts: z.array(proposal),
  rejected: z.array(text),
  projects: z.array(z.object({ id: text, projectId: text, name: text, skillMd: text })),
  // A deleted source must still prevent sharing of the learned revision.
  origins: z.array(z.union([
    z.object({
      name: text, sha256: text, threadId: text, requestId: text, audience: text, revision: text.optional(),
      manual: z.boolean().optional(), confirmed: z.boolean().optional(),
    }),
    z.strictObject({ name: text, sha256: text }),
  ])),
  calls: z.array(z.object({
    name: text, sha256: text, threadId: text, id: text, rated: z.boolean(), revision: text.optional(), context: text.optional(),
  })),
});
export type Pending = z.infer<typeof proposal>;
export type Book = z.infer<typeof state>;
export type Proposal = Omit<Pending, "id" | "at" | "fingerprint" | "tested">;

export const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function publicDraft(draft: Pending): SkillDraft {
  const { id, name, at, before, after, reason, recipients, scope, project, warnings, references } = draft;
  return { id, name, at, before, after, reason, recipients, scope, project, warnings, references };
}

export function createBook(root: string) {
  const location = (botId: string) => join(root, digest(botId) + ".json");
  const read = (botId: string): Book => {
    const file = location(botId);
    if (directoryEntryState(root) === "unsafe") throw new Error("Cannot open skill proposals.");
    if (entryPresence(file) === "missing") return { drafts: [], rejected: [], projects: [], origins: [], calls: [] };
    const data = readRegularFile(file, limit);
    if (!data) throw new Error("Cannot read skill proposals.");
    return state.parse(JSON.parse(data));
  };
  function save(botId: string, book: Book) {
    const json = JSON.stringify(book);
    if (Buffer.byteLength(json) > limit) throw new Error("Remove an old draft or project rule first.");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (directoryEntryState(root) !== "directory") throw new Error("Cannot save skill proposals.");
    writeFileAtomic(location(botId), json, { mode: 0o600 });
  }
  const fingerprint = (item: Proposal) => digest(JSON.stringify([
    item.threadId, item.evidenceId, item.projectId, item.scope, item.name, item.after, item.files,
  ]));
  function offer(botId: string, item: Proposal): { ok: true; draft: true } | { error: string } {
    const book = read(botId);
    const key = fingerprint(item);
    if (book.rejected.includes(key)) return { error: "You already declined this change." };
    const prior = book.drafts.find((draft) => draft.fingerprint === key);
    if (prior && prior.audience === item.audience && prior.base === item.base && prior.evidenceReplyId === item.evidenceReplyId
        && prior.other?.base === item.other?.base) return { ok: true, draft: true } as const;
    book.drafts = book.drafts.filter((d) => d !== prior);
    if (book.drafts.length >= 24) return { error: "Review a pending skill first." };
    book.drafts.unshift({ ...item, id: randomUUID(), at: Date.now(), fingerprint: key });
    save(botId, book);
    return { ok: true, draft: true } as const;
  }
  function settle(botId: string, id: string, reject: boolean) {
    const book = read(botId);
    const draft = book.drafts.find((row) => row.id === id);
    if (!draft) return;
    book.drafts = book.drafts.filter((row) => row.id !== id);
    if (reject && draft.automatic) book.rejected = [draft.fingerprint, ...book.rejected].slice(0, 128);
    save(botId, book);
  }
  function dropThread(botId: string, threadId: string) {
    const book = read(botId);
    const drafts = book.drafts.filter((row) => row.threadId !== threadId);
    const origins = book.origins.map((row) =>
      "threadId" in row && row.threadId === threadId ? { name: row.name, sha256: row.sha256 } : row);
    const calls = book.calls.filter((row) => row.threadId !== threadId);
    if (origins.some((row, i) => row !== book.origins[i]) || drafts.length !== book.drafts.length || calls.length !== book.calls.length) {
      save(botId, { ...book, drafts, calls, origins });
    }
  }
  return {
    read, save, offer, settle, dropThread, fingerprint,
    dropBot(botId: string) {
      if (directoryEntryState(root) === "unsafe") throw new Error("Cannot remove skill proposals.");
      rmSync(location(botId), { force: true });
    },
  };
}
