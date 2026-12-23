import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { applyPendingWorkspaceRestore, commitPendingWorkspaceRestore, createWorkspaceBackup, createWorkspaceBackupSnapshot, stageWorkspaceBackup } from "./workspace-backup.ts";

const unreadable = new Set<string>();
vi.mock("./workspace-backup-stream.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./workspace-backup-stream.ts")>();
  return {
    ...actual,
    hashRegular: (...args: Parameters<typeof actual.hashRegular>) => {
      if (unreadable.has(args[3])) throw Object.assign(new Error(`EACCES: permission denied, open '${args[0]}'`), { code: "EACCES" });
      return actual.hashRegular(...args);
    },
  };
});

const PASSWORD = "correct horse battery staple";
const scratch: string[] = [];
function directory(): string {
  const path = mkdtempSync(join(tmpdir(), "seira-backup-skip-"));
  scratch.push(path);
  return path;
}
afterEach(() => {
  unreadable.clear();
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

function twoDanglingLinks(): string {
  const root = directory();
  writeFileSync(join(root, "notes.md"), "kept");
  mkdirSync(join(root, "workspaces", "bot"), { recursive: true });
  symlinkSync(join(root, "missing-one"), join(root, "gone"));
  symlinkSync(join(root, "workspaces", "bot", "missing-two"), join(root, "workspaces", "bot", "gone-too"));
  return root;
}
function withProtectedPath(root: string): string {
  mkdirSync(join(root, "vm-home", ".Browser-Profiles"), { recursive: true });
  writeFileSync(join(root, "vm-home", ".Browser-Profiles", "Cookies"), "source-login");
  return root;
}

it("fails and lists every problem when skipping is off", async () => {
  const root = withProtectedPath(twoDanglingLinks());
  const failure = createWorkspaceBackupSnapshot(root, { password: PASSWORD });
  await expect(failure).rejects.toThrow(/3 items cannot be backed up/);
  await expect(failure).rejects.toThrow(/dangling symbolic link: gone\n/);
  await expect(failure).rejects.toThrow(/dangling symbolic link: workspaces\/bot\/gone-too/);
  await expect(failure).rejects.toThrow(/protected authentication or runtime path: vm-home\/\.Browser-Profiles/);
  expect(readdirSync(join(root, ".backups"))).toEqual([]);
});

it("says, also from its worker, whether skipping would be enough", async () => {
  await expect(createWorkspaceBackup(twoDanglingLinks(), { password: PASSWORD })).rejects.toMatchObject({ onlySkippable: true });
  await expect(createWorkspaceBackup(withProtectedPath(twoDanglingLinks()), { password: PASSWORD })).rejects.toMatchObject({ onlySkippable: false });
});

it("never skips a protected path, even when skipping is on", async () => {
  const root = withProtectedPath(twoDanglingLinks());
  const failure = createWorkspaceBackupSnapshot(root, { password: PASSWORD, skipProblems: true });
  await expect(failure).rejects.toThrow(/^1 item cannot be backed up/);
  await expect(failure).rejects.toThrow(/protected authentication or runtime path: vm-home\/\.Browser-Profiles/);
  await expect(failure).rejects.not.toThrow(/dangling/);
  expect(readdirSync(join(root, ".backups"))).toEqual([]);
});

it("writes the archive without the skipped files, and the summary and the restore result list each one with its reason", async () => {
  const root = twoDanglingLinks();
  writeFileSync(join(root, "locked.txt"), "no access");
  unreadable.add("locked.txt");
  const exported = await createWorkspaceBackupSnapshot(root, { password: PASSWORD, skipProblems: true });
  expect(existsSync(exported.path)).toBe(true);
  const skipped = [
    { path: "gone", reason: "dangling-link" },
    { path: "locked.txt", reason: "unreadable" },
    { path: "workspaces/bot/gone-too", reason: "dangling-link" },
  ];
  expect(exported.summary.skipped).toEqual(skipped);
  expect(exported.summary.files).toBe(1);
  expect(exported.summary.warnings).toContain("3 file(s) that could not be backed up were skipped by choice. They are not in this backup, and restoring does not bring them back.");

  const target = directory();
  const staged = await stageWorkspaceBackup(target, exported.path, { password: PASSWORD });
  expect(staged.summary.skipped).toEqual(skipped);
  commitPendingWorkspaceRestore(target, staged.id);
  const restored = applyPendingWorkspaceRestore(target);
  expect(restored).toMatchObject({ restored: true, summary: { skipped } });
  expect(readFileSync(join(target, "notes.md"), "utf8")).toBe("kept");
  expect(existsSync(join(target, "locked.txt"))).toBe(false);
});

it("names an unreadable file as a problem when skipping is off", async () => {
  const root = directory();
  writeFileSync(join(root, "locked.txt"), "no access");
  unreadable.add("locked.txt");
  await expect(createWorkspaceBackupSnapshot(root, { password: PASSWORD })).rejects.toThrow(/1 item cannot be backed up[\s\S]*Cannot read file: locked\.txt/);
});

it("adds nothing to the summary when skipping is on and nothing needs to be skipped", async () => {
  const root = directory();
  writeFileSync(join(root, "notes.md"), "kept");
  const exported = await createWorkspaceBackupSnapshot(root, { password: PASSWORD, skipProblems: true });
  expect(exported.summary).not.toHaveProperty("skipped");
});
