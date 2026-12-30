// Per-bot skill copies move into the shared library; originals are archived write-once, and a manifest entry is dropped only after its archive and assignment are durable.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import { directoryIdentity, entryPresence, sameDirectoryIdentity } from "./skill-storage.ts";
import { LEARN_SOURCE_PREFIX } from "./skill-learn.ts";
import {
  installLibrarySkill,
  libraryArchiveDirectory,
  readLibrarySkillFile,
  readSkillLibraryIndex,
  skillsLibraryRoot,
} from "./skill-library.ts";
import { listMigratableSkills, removeManifestEntry } from "./skills.ts";

export interface SkillMigrationOutcome {
  botId: string;
  name: string;
  outcome: "migrated" | "deduplicated" | "skipped";
  detail?: string;
}

export interface SkillsMigrationReport {
  ranAt: string;
  outcomes: SkillMigrationOutcome[];
  assignments: Record<string, string[]>;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function archiveSkillDirectory(source: string, archive: string, expectSha256: string): void {
  // The source leaves, comes back, or is deleted only while it and its parent are still the directories checked here.
  const parent = dirname(source);
  const parentIdentity = directoryIdentity(parent), sourceIdentity = directoryIdentity(source);
  if (!parentIdentity || !sourceIdentity) throw new Error("the skill folder is not a real directory");
  const unchanged = (path: string) => sameDirectoryIdentity(parent, parentIdentity) && sameDirectoryIdentity(path, sourceIdentity);
  mkdirSync(dirname(archive), { recursive: true, mode: 0o700 });
  let destination = archive;
  if (existsSync(destination)) {
    const stem = `${archive}.${expectSha256}`;
    destination = stem;
    let suffix = 1;
    while (existsSync(destination)) destination = `${stem}.${suffix++}`;
  }
  let copied = false;
  try {
    renameSync(source, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    copied = true;
    try {
      cpSync(source, destination, { recursive: true, force: false, errorOnExist: true });
    } catch (copyError) {
      rmSync(destination, { recursive: true, force: true });
      throw copyError;
    }
  }
  let archived: string | null = null;
  try {
    archived = readFileSync(join(destination, "SKILL.md"), "utf8");
  } catch {}
  // Across devices the source goes only once the copy verifies, so the manifest entry never outlives or loses its folder.
  const moved = copied || unchanged(destination);
  if (!moved || archived === null || sha256Hex(archived) !== expectSha256) {
    try {
      if (copied) rmSync(destination, { recursive: true, force: true });
      else if (unchanged(destination) && entryPresence(source) === "missing") {
        renameSync(destination, source);
        if (!unchanged(source)) console.warn(`[skills] ${parent} changed while ${source} was put back`);
      } else console.warn(`[skills] ${source} was not put back; what was moved is kept at ${destination}`);
    } catch {}
    throw new Error(moved ? "the archived copy does not match the reviewed sha256" : "the skill folder changed while it was archived");
  }
  if (!copied) return;
  if (!unchanged(source)) {
    console.warn(`[skills] ${source} changed while it was archived; it was not removed`);
    return;
  }
  try {
    rmSync(source, { recursive: true, force: true });
  } catch (error) {
    // The archive holds the reviewed copy; a leftover folder can be deleted later like any orphan.
    console.warn(`[skills] could not remove ${source} after archiving it: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function migrateBotSkillsToLibrary(botId: string, root: string = skillsLibraryRoot()): SkillsMigrationReport {
  const outcomes: SkillMigrationOutcome[] = [];
  const assigned: string[] = [];
  for (const copy of listMigratableSkills(botId)) {
    if (copy.source.startsWith(LEARN_SOURCE_PREFIX)) {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: "a learned skill stays private until shared from its receipt" });
      continue;
    }
    if (!copy.intact || !copy.directory) {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: "stored SKILL.md is missing or changed after review" });
      continue;
    }
    try {
      if (readdirSync(copy.directory).some((name) => name !== "SKILL.md")) {
        outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: "skill has auxiliary files — keeping its complete private directory" });
        continue;
      }
    } catch {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: "could not inspect the private skill directory" });
      continue;
    }
    let instructions: string;
    try {
      instructions = readFileSync(join(copy.directory, "SKILL.md"), "utf8");
    } catch (error) {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: `could not read the stored SKILL.md: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    if (sha256Hex(instructions) !== copy.sha256) {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: "stored SKILL.md changed after review" });
      continue;
    }
    const existing = readSkillLibraryIndex(root)[copy.name];
    if (existing && (existing.sha256 !== copy.sha256 || existing.filesSha256 || existing.files?.length ||
        readLibrarySkillFile(copy.name, root) !== instructions)) {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: `the library already has a different "${copy.name}" — rename one of them` });
      continue;
    }
    // The entry's review state is shared: deduplicating a copy whose on/off differs would flip that bot's switch.
    if (existing && (existing.reviewState === "approved") !== copy.enabled) {
      outcomes.push({
        botId,
        name: copy.name,
        outcome: "skipped",
        detail: `the library "${copy.name}" is ${existing.reviewState === "approved" ? "enabled" : "disabled"} while this bot had it ${copy.enabled ? "enabled" : "disabled"} — align them before migrating`,
      });
      continue;
    }
    if (!existing) {
      const installed = installLibrarySkill({
        name: copy.name,
        description: copy.description,
        instructions,
        source: copy.source,
        license: copy.license,
        compatibility: copy.compatibility,
        reviewState: copy.enabled ? "approved" : "disabled",
        package: copy.package,
        root,
      });
      if ("error" in installed) {
        outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: installed.error });
        continue;
      }
      outcomes.push({ botId, name: copy.name, outcome: "migrated" });
    } else {
      outcomes.push({ botId, name: copy.name, outcome: "deduplicated", detail: "identical sha256 already in the library" });
    }
    // The manifest entry is the only re-readable record: the assignment must be durable (pending file) before it goes.
    try {
      const pendingAssignments = readPendingAssignments(root);
      if (copy.enabled) writePendingAssignments({
        ...pendingAssignments,
        [botId]: [...new Set([...(pendingAssignments[botId] ?? []), ...assigned, copy.name])].sort(),
      }, root);
    } catch (error) {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: `could not record the assignment durably: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    try {
      archiveSkillDirectory(copy.directory, libraryArchiveDirectory(root, botId, copy.name), copy.sha256);
    } catch (error) {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: `archiving failed: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    const removed = removeManifestEntry(botId, copy.name, copy.sha256);
    if ("error" in removed) {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: removed.error });
      continue;
    }
    // A disabled copy assigns nothing: nobody gains a skill they never turned on.
    if (copy.enabled) assigned.push(copy.name);
  }
  return { ranAt: new Date().toISOString(), outcomes, assignments: assigned.length ? { [botId]: assigned } : {} };
}

export function pendingAssignmentsPath(root: string = skillsLibraryRoot()): string {
  return join(root, "pending-assignments.json");
}

export function readPendingAssignments(root: string = skillsLibraryRoot()): Record<string, string[]> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(pendingAssignmentsPath(root), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, string[]> = {};
    for (const [botId, names] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(names) && names.every((name) => typeof name === "string")) result[botId] = [...names];
    }
    return result;
  } catch {
    return {};
  }
}

export function writePendingAssignments(assignments: Record<string, string[]>, root: string = skillsLibraryRoot()): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileAtomic(pendingAssignmentsPath(root), `${JSON.stringify(assignments, null, 2)}\n`, { mode: 0o600 });
}

export function runSkillsLibraryBootSweep(options: {
  bots: readonly { id: string; assignedSkills?: string[] }[];
  patch?: (botId: string, assignedSkills: string[]) => void;
  root?: string;
}): SkillsMigrationReport {
  const root = options.root ?? skillsLibraryRoot();
  const outcomes: SkillMigrationOutcome[] = [];
  const assignments: Record<string, string[]> = {};
  const pending = options.patch ? readPendingAssignments(root) : {};
  for (const bot of options.bots) {
    const report = migrateBotSkillsToLibrary(bot.id, root);
    outcomes.push(...report.outcomes);
    const current = bot.assignedSkills ?? [];
    const merged = [...new Set([...(pending[bot.id] ?? []), ...(report.assignments[bot.id] ?? []), ...current])].sort();
    const changed = merged.length !== current.length || merged.some((name, index) => name !== current[index]);
    if (!changed) continue;
    if (options.patch) options.patch(bot.id, merged);
    assignments[bot.id] = merged;
  }
  if (options.patch && (Object.keys(pending).length || Object.keys(readPendingAssignments(root)).length)) {
    writePendingAssignments({}, root);
  }
  return { ranAt: new Date().toISOString(), outcomes, assignments };
}

export function botIdsWithSkillState(dataDir: string): string[] {
  try {
    return readdirSync(join(dataDir, "skill-state"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}
