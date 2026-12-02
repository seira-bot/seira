// A skill folder on its way out: one rename into server-owned state, with a record beside it, so a later run can
// finish the removal or put the folder back. Nothing is moved back or deleted unless the recorded identities still hold.
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { directoryIdentity, entryPresence, readRegularFile, sameDirectoryIdentity, type DirectoryIdentity } from "./skill-storage.ts";
import { isSkillName } from "../shared/skill-md.ts";

const identitySchema = z.object({ dev: z.number(), ino: z.number() });
// held: the skill records decide; removed: delete only; stranded: moved while something was swapped, so a person decides.
const heldRecordSchema = z.object({
  name: z.string().refine(isSkillName),
  root: identitySchema,
  folder: identitySchema,
  phase: z.enum(["held", "removed", "stranded"]),
});
type HeldRecord = z.infer<typeof heldRecordSchema>;

export type FolderAside =
  | { state: "missing" | "unsafe" }
  | { state: "failed"; error: string }
  | { state: "aside"; restore: () => boolean; discard: () => boolean };

/** Held folders that an operation in this process still owns; recovery leaves them alone. */
const inFlight = new Set<string>();
const reportedWaiting = new Set<string>();
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
const recordPath = (held: string) => `${held}.json`;

function writeRecord(held: string, record: HeldRecord): boolean {
  try {
    writeFileAtomic(recordPath(held), `${JSON.stringify(record)}\n`, { mode: 0o600 });
    return true;
  } catch (error) {
    console.warn(`[skills] could not save the removal record for ${held}: ${reason(error)}`);
    return false;
  }
}

function readRecord(held: string): HeldRecord | null {
  const text = readRegularFile(recordPath(held), 4096);
  try {
    const result = text === null ? null : heldRecordSchema.safeParse(JSON.parse(text));
    return result?.success ? result.data : null;
  } catch {
    return null;
  }
}

function dropRecord(held: string): void {
  try {
    rmSync(recordPath(held), { force: true });
  } catch {}
}

/** Only into the skills folder it left, under its old name, while that folder and the held folder are still the recorded ones. */
function putBack(root: string, held: string, record: HeldRecord): boolean {
  const target = join(root, record.name);
  if (!sameDirectoryIdentity(root, record.root) || !sameDirectoryIdentity(held, record.folder) || entryPresence(target) !== "missing") {
    return false;
  }
  try {
    renameSync(held, target);
  } catch {
    return false;
  }
  if (!sameDirectoryIdentity(root, record.root) || !sameDirectoryIdentity(target, record.folder)) {
    console.warn(`[skills] ${root} changed while ${record.name} was put back`);
    return false;
  }
  dropRecord(held);
  return true;
}

/** The record says "removed" before the delete starts, so a half-deleted folder is never put back. */
function deleteHeld(held: string, record: HeldRecord, quarantine: string, holding: DirectoryIdentity): boolean {
  if (!sameDirectoryIdentity(quarantine, holding) || !sameDirectoryIdentity(held, record.folder)) {
    console.warn(`[skills] ${held} is not the folder that was moved; it was not deleted`);
    return false;
  }
  if (record.phase !== "removed" && !writeRecord(held, { ...record, phase: "removed" })) return false;
  try {
    rmSync(held, { recursive: true, force: true });
  } catch (error) {
    console.warn(`[skills] could not delete ${held}: ${reason(error)}`);
  }
  if (entryPresence(held) !== "missing") return false;
  dropRecord(held);
  return true;
}

function folderState(path: string): FolderAside {
  const presence = entryPresence(path);
  if (presence === "unknown") return { state: "failed", error: "the skill folder can't be checked" };
  return { state: presence === "missing" ? "missing" : "unsafe" };
}

/** Security invariant: a folder leaves `root` only by one rename into `quarantine`, a server-owned folder the workspace
 * can't reach, and only after its record is saved there. */
export function setFolderAside(root: string, name: string, quarantine: string): FolderAside {
  const rootIdentity = directoryIdentity(root);
  if (!rootIdentity) return folderState(root);
  const target = join(root, name);
  const identity = directoryIdentity(target);
  if (!identity) return folderState(target);
  const failed = { state: "failed" as const, error: "the skill folder could not be moved" };
  try {
    mkdirSync(quarantine, { recursive: true, mode: 0o700 });
  } catch (error) {
    console.warn(`[skills] could not create ${quarantine}: ${reason(error)}`);
    return failed;
  }
  const holding = directoryIdentity(quarantine);
  if (!holding) return failed;
  const held = join(quarantine, randomUUID());
  const record: HeldRecord = { name, root: rootIdentity, folder: identity, phase: "held" };
  if (!writeRecord(held, record)) return failed;
  inFlight.add(held);
  const settle = () => inFlight.delete(held);
  try {
    renameSync(target, held);
  } catch (error) {
    console.warn(`[skills] could not move ${target} to ${held}: ${reason(error)}`);
    dropRecord(held);
    settle();
    return failed;
  }
  if (!sameDirectoryIdentity(root, rootIdentity) || !sameDirectoryIdentity(quarantine, holding) || !sameDirectoryIdentity(held, identity)) {
    // What was moved may have come through a swapped path, so it is never put back or deleted without a person.
    try {
      const moved = lstatSync(held);
      writeRecord(held, { ...record, folder: { dev: moved.dev, ino: moved.ino }, phase: "stranded" });
    } catch {}
    console.warn(`[skills] ${target} changed during removal; what was moved is kept at ${held}`);
    settle();
    return {
      state: "failed",
      error: "the skills folder changed while it was being removed. Nothing was deleted, and the server log names where the moved folder is kept.",
    };
  }
  const restore = () => {
    const back = putBack(root, held, record);
    settle();
    if (!back) console.warn(`[skills] could not put ${target} back; it is kept at ${held}`);
    return back;
  };
  const discard = () => {
    const gone = deleteHeld(held, record, quarantine, holding);
    settle();
    return gone;
  };
  return { state: "aside", restore, discard };
}

/** Finishes removals that an earlier run left: a folder goes back only while its skill is still recorded, and is deleted
 * only when it is not; a record that is unclear or does not match keeps its folder and is logged once. */
export function finishHeldFolders(root: string, quarantine: string, recorded: (name: string) => boolean): void {
  const holding = directoryIdentity(quarantine);
  if (!holding) return;
  let entries: string[];
  try {
    entries = readdirSync(quarantine);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const held = join(quarantine, entry.slice(0, -".json".length));
    if (inFlight.has(held)) continue;
    const presence = entryPresence(held);
    if (presence === "missing") {
      dropRecord(held);
      continue;
    }
    const record = readRecord(held);
    const finished = presence === "present" && record !== null && record.phase !== "stranded" && sameDirectoryIdentity(held, record.folder) && (
      record.phase === "held" && recorded(record.name) ? putBack(root, held, record) : deleteHeld(held, record, quarantine, holding)
    );
    if (!finished && !reportedWaiting.has(held)) {
      reportedWaiting.add(held);
      console.warn(`[skills] an earlier skill removal left ${held}; it is kept until it can be finished safely`);
    }
  }
}
