import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { IMPORTED_SKILLS_DIR, readImportedSkills, syncImportedSkillLinks, type ImportedSkillView } from "./imported-skills.ts";
import type { HarnessSkillLinks } from "./lending-memory.ts";
import type { BundledSkill } from "./skill-library.ts";
import { directoryEntryState, readRegularFile } from "./skill-storage.ts";
import { ownSkillLinks, syncSkillLinks } from "./skills.ts";
import { ensureTaskWorkspace, supportsWorkspaceFiles } from "./workspace.ts";

const BRAND = "cb1e64f44c4597a1a081488c92ab44111c5b606d85b7bcb50d948c80235ffc26";
const SERVE = "64f738ad5c5f455d274d967e1860f174559cd49ecd03c2b3a5c4797f892b64e3";
export const REVIEWED_ASSETS = new Map<string, Record<string, string>>([
  ["presentations", {
    "brand.example.json": BRAND,
    "deck.example.json": "5c64e24df63b00a5c8d8481e673d708149f4deecf293f6b39a5f9baf64629da7",
    "deck.mjs": "793967ec826d0eb9934cca5285d0f347fad2124eb844403c1418f54ca1c593a9",
  }],
  ["whiteboard", {
    "brand.example.json": BRAND, "serve.mjs": SERVE,
    "board.html": "354db0210284f227ca808065c43a53aa39923e8fb0bc6f23e9d2432d19b655b8",
  }],
  ["app-mockups", {
    "brand.example.json": BRAND, "serve.mjs": SERVE,
    "screens.html": "9af8295143da5cd065c46432ea75d0f7213ac24b34d783def443231e84342fa0",
  }],
  ["motion-video", {
    "brand.example.json": BRAND,
    "film.mjs": "912efc8297d81364105d2ce92728804e2f2833f1215b32b7d65fae764221d60f",
    "scenes.example.mjs": "c6e71b1066a81c5e8c761084df604f08f7ca054f036ce13003ed6e347589e508",
  }],
  ["data-dashboards", { "dashboard.html": "9ef6706cd47e34cf57982860eaa530df68dc67485f9db38c01428e3baf601b4c" }],
  ["social-posts", { "posts.html": "d169bf187658f16a87d8fc5c28fcd8c5a5d6637416345e7fe74212b62ea7bbbb" }],
  ["publish-to-netlify", {
    "deploy.mjs": "b4623f8481c93b2ba65727bb76fc144cc4473b408838d4bf4a9c2fec94dccd8f",
    "site-record.md": "2efade0f784abdc9d7ffa33942905f46bb2db9cb52ba06c2de57cb5616cede77",
  }],
]);

export function skillWorkspaceAvailable(instance: { driverKind: string }, confined = false): boolean {
  return !confined && supportsWorkspaceFiles(instance.driverKind);
}

export function bundledAssetRevision(skill: Pick<BundledSkill, "manifest">) {
  const assets = REVIEWED_ASSETS.get(skill.manifest.id);
  return assets && createHash("sha256").update(JSON.stringify(assets)).digest("hex").slice(0, 24);
}

export function bundledSkillNeedsWorkspace(skill: Pick<BundledSkill, "manifest">): boolean {
  return REVIEWED_ASSETS.has(skill.manifest.id);
}

/** Only reviewed bytes enter the task. Never copy a folder, run a helper or reuse a modified stage. */
export function reviewedBundledSkill(skill: BundledSkill, workspace?: string): BundledSkill | null {
  const assets = REVIEWED_ASSETS.get(skill.manifest.id);
  if (!assets) return skill;
  if (!workspace || directoryEntryState(workspace) !== "directory" || directoryEntryState(skill.directory) !== "directory") return null;
  const revision = bundledAssetRevision(skill);
  const directory = join(workspace, `.seira-${skill.manifest.id}-${revision}`);
  const state = directoryEntryState(directory);
  if (state === "unsafe") return null;
  let temporary: string | undefined;
  try {
    const entries = Object.entries(assets);
    if (state === "directory" && readdirSync(directory).length !== entries.length) return null;
    const files = new Map<string, string>();
    for (const [name, digest] of entries) {
      const content = readRegularFile(join(skill.directory, name), 128 * 1024);
      if (content === null || createHash("sha256").update(content).digest("hex") !== digest) return null;
      if (state === "directory") {
        if (readRegularFile(join(directory, name), 128 * 1024) !== content) return null;
      } else files.set(name, content);
    }
    if (state === "missing") {
      temporary = mkdtempSync(join(workspace, ".seira-templates-"));
      for (const [name, content] of files) writeFileSync(join(temporary, name), content, { flag: "wx", mode: 0o600 });
      renameSync(temporary, directory);
      temporary = undefined;
    }
    return { ...skill, directory };
  } catch {
    return null;
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}

/** Every link this file's two syncs may put in a bot's folders. */
export function harnessSkillLinks(botId: string): HarnessSkillLinks {
  return { own: ownSkillLinks(botId), imported: new Map(Object.keys(readImportedSkills()).map((name) => [name, join(IMPORTED_SKILLS_DIR, name)])) };
}

export function syncTaskSkillLinks(
  botId: string,
  threadId: string,
  options: { beforeRemove?: (link: string) => void } = {},
): void {
  syncSkillLinks(botId, { ...options, task: { threadId, folder: ensureTaskWorkspace(botId, threadId) } });
}

/** The turn's task folder, with the bot's enabled skills and this turn's skills from this computer (`imported`)
 * linked in. A failed link only loses native discovery; the prompt index still lists them. */
export function ensureTaskWorkspaceWithSkills(botId: string, threadId: string, imported: readonly ImportedSkillView[] = [], allowed = true): string {
  const folder = ensureTaskWorkspace(botId, threadId);
  if (!allowed) {
    syncImportedSkillLinks(botId, folder, []);
    syncSkillLinks(botId, { task: { threadId, folder, allowed: false } });
    return folder;
  }
  const linkImported = () => {
    try {
      syncImportedSkillLinks(botId, folder, imported);
    } catch (error) {
      console.warn(`[skills] linking this computer's skills into the task folder failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  // Before the bot's own, so a name it now holds itself is free; after, so a name it gave up is linked this turn.
  linkImported();
  try {
    syncTaskSkillLinks(botId, threadId);
  } catch (error) {
    console.warn(`[skills] linking skills into the task folder failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  linkImported();
  return folder;
}
