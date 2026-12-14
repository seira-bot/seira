import { lstatSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";

const CACHE_NAMES = new Set([
  ".cache", ".pnpm-store", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".turbo", ".parcel-cache",
]);
const PROJECT = /^(?:workspaces\/[^/]+|task-workspaces\/[^/]+\/[^/]+)\//;
const PROTECTED = /(?:^|\/)(?:\.git|\.pruned)(?:\/|$)/;

function folderRule(path: string): "skip" | "check-python" | "keep" {
  if (PROTECTED.test(path)) return "keep";
  const name = path.slice(path.lastIndexOf("/") + 1);
  const base = PROJECT.exec(path);
  if (!base) {
    if (/^(?:attachments|workspaces|task-workspaces)\//.test(path)) return "keep";
    return name === "node_modules" ? "skip" : "keep";
  }
  if (name === "node_modules") return "skip";
  const projectPath = path.slice(base[0].length);
  if (CACHE_NAMES.has(name) || /(?:^|\/)(?:\.next\/cache|\.npm\/_cacache)$/.test(projectPath)) return "skip";
  return name === "venv" || name === ".venv" ? "check-python" : "keep";
}

export function generatedBackupFolder(path: string, full: string): boolean {
  const rule = folderRule(path);
  if (rule !== "check-python") return rule === "skip";
  return lstatSync(join(full, "pyvenv.cfg"), { throwIfNoEntry: false })?.isFile() === true;
}

export async function generatedBackupFolderAsync(path: string, full: string): Promise<boolean> {
  const rule = folderRule(path);
  if (rule !== "check-python") return rule === "skip";
  try { return (await lstat(join(full, "pyvenv.cfg"))).isFile(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// A link can point at one file deep inside a folder the export would never enter.
export function generatedLinkTarget(root: string, path: string, directory: boolean): boolean {
  const parts = path.split("/");
  if (!directory) parts.pop();
  let prefix = "";
  for (const part of parts) {
    prefix = prefix ? `${prefix}/${part}` : part;
    if (generatedBackupFolder(prefix, join(root, prefix))) return true;
  }
  return false;
}
