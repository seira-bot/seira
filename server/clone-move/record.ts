import { readFileSync } from "node:fs";
import { dirname } from "node:path";

import { z } from "zod";

import { syncFolder, writeFileDurably } from "../atomic.ts";
import { installationIdentity, keyPairMatches, operationId } from "./messages.ts";

export const CLONE_MOVE_FILE = "clone-move.json";

const parties = { operation: operationId, source: installationIdentity, target: installationIdentity };
const automationKeys = z.array(z.string().min(1));

/** Where the source reaches the target; it never says who answers there. */
const fromSource = { ...parties, address: z.string().min(1).max(300).optional() };

const sourceRecord = z.discriminatedUnion("state", [
  z.strictObject({ ...fromSource, state: z.literal("reserved") }),
  z.strictObject({ ...fromSource, state: z.literal("cancelled") }),
  z.strictObject({ ...fromSource, state: z.literal("frozen"), freeze: operationId, automations: automationKeys,
    /** The owner asked for the undo. The copy doesn't go on by itself any more, not even after a restart. */
    undoing: z.literal(true).optional(),
    /** The new server said that it works. It may be silent later, and an undo then still leaves its work behind. */
    committed: z.literal(true).optional(),
    /** The owner goes on without the files that can't be exported. */
    leaveOut: z.literal(true).optional() }),
  z.strictObject({ ...fromSource, state: z.literal("resuming"), freeze: operationId, automations: automationKeys }),
  z.strictObject({ ...fromSource, state: z.literal("resumed"), freeze: operationId }),
]);
export type SourceRecord = z.infer<typeof sourceRecord>;

const targetRecord = z.discriminatedUnion("state", [
  z.strictObject({ ...parties, state: z.literal("staged"), expiresAt: z.number().int().positive(),
    /** The restore that puts the source's data here, made after this freeze. It says nothing about whether it ran. */
    copy: z.strictObject({ restore: operationId, freeze: operationId }).optional() }),
  /** `cleaned`: what the attempt brought is gone (clean-up.ts). Until then no other clone is staged. */
  z.strictObject({ ...parties, state: z.literal("expired"), cleaned: z.literal(true).optional() }),
  z.strictObject({ ...parties, state: z.literal("committed"), freeze: operationId }),
  z.strictObject({ ...parties, state: z.literal("revoking"), freeze: operationId }),
  z.strictObject({ ...parties, state: z.literal("revoked"), freeze: operationId }),
]);
export type TargetRecord = z.infer<typeof targetRecord>;

const cloneRecord = z.strictObject({
  v: z.literal(1),
  self: installationIdentity.extend({ secret: z.string().min(1).max(300) }),
  source: sourceRecord.nullable(),
  target: targetRecord.nullable(),
  /** Clones that ended here before a later one was staged. Their source may still ask for the proof that they never ran. */
  ended: z.array(z.strictObject(parties)),
  /** Every operation this installation took part in, so an id is never taken twice. */
  used: z.array(operationId),
}).refine(({ self, source, target, ended, used }) => keyPairMatches(self.key, self.secret)
  && (!source || (source.source.installation === self.installation && source.source.key === self.key && used.includes(source.operation)))
  && (!target || (target.target.installation === self.installation && target.target.key === self.key && used.includes(target.operation)))
  && ended.every((past) => past.target.installation === self.installation && past.target.key === self.key && used.includes(past.operation)));
export type CloneRecord = z.infer<typeof cloneRecord>;

/** null when this installation never took part in a clone; "unreadable" when that can't be told. */
export function readCloneRecord(path: string, installation: string): CloneRecord | null | "unreadable" {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
  }
  try {
    const read = cloneRecord.safeParse(JSON.parse(text));
    if (!read.success || read.data.self.installation !== installation) return "unreadable";
    // A crash can leave a renamed file that a power loss still takes back. Nothing may be signed on such a record.
    syncFolder(dirname(path));
    return read.data;
  } catch {
    return "unreadable";
  }
}

export function writeCloneRecord(path: string, record: CloneRecord): void {
  writeFileDurably(path, JSON.stringify(cloneRecord.parse(record)), { mode: 0o600 });
}
