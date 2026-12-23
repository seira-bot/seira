import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openChatStore, type ChatStore } from "./whatsapp/chat-store.ts";
import { openNumbersConfig, type WaNumber } from "./whatsapp/numbers-config.ts";
import { excludedWorkspaceAuthPath, omittedFromWorkspaceBackup } from "./workspace-backup-policy.ts";
import { TEAM_WHATSAPP_NOTE } from "./workspace-backup-team-private.ts";
import { applyPendingWorkspaceRestore, commitPendingWorkspaceRestore, createWorkspaceBackupSnapshot, stagedWorkspaceData, stageWorkspaceBackup } from "./workspace-backup.ts";

const PASSWORD = "correct horse battery staple";
const chat = "1555010001@s.whatsapp.net";
const KEPT = ["chats.db", "numbers.json", "removals.json"];
const LEFT_OUT = ["session.db", "session.db-wal", "session.db-shm", "session.db-journal", "chats.db-wal", "chats.db-shm", "content.key", "content.key.new", "numbers.json.1.0a-b.tmp"];

const scratch: string[] = [];
const stores: ChatStore[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const store of stores.splice(0)) store.close();
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), "seira-wa-backup-"));
  scratch.push(path);
  return path;
}

const holder: WaNumber["holders"][number] = { id: "bot-a", kind: "bot", role: "answers", scope: "all" };

/** A server with one linked number. Its store stays open, so the newest message is only in the write-ahead log. */
function server(): string {
  const root = directory();
  const wa = join(root, "wa");
  const store = openChatStore({ dir: wa });
  stores.push(store);
  store.store("n1", { chat, id: "M1", sender: chat, from_me: false, at: 1_000, kind: "text", text: "pineapple", media: { mime: "image/png", size: 3, sha256: "a".repeat(64), ref: "handle" } }, "live");
  openNumbersConfig(wa).write({ numbers: [{ id: "n1", holders: [holder], rules: [], groups: "mentioned", privateChats: [chat], dailyLimit: 10 }] });
  writeFileSync(join(wa, "removals.json"), '{"numbers":["n9"]}');
  for (const name of LEFT_OUT) if (!name.startsWith("chats.db")) writeFileSync(join(wa, name), "device-key-canary");
  writeFileSync(join(wa, "media", "a".repeat(64)), "png");
  mkdirSync(join(root, "tools", "whatsapp", "1.0.0"), { recursive: true });
  writeFileSync(join(root, "tools", "whatsapp", "1.0.0", "seira-wa"), "program");
  return root;
}

async function staged(root: string, target = directory()) {
  const exported = await createWorkspaceBackupSnapshot(root, { password: PASSWORD, appVersion: "test" });
  const { id } = await stageWorkspaceBackup(target, exported.path, { password: PASSWORD });
  return { target, id, data: stagedWorkspaceData(target, id).data, warnings: exported.summary.warnings };
}

describe("WhatsApp in a backup (AC-41)", () => {
  it("names what stays out, also for a restore, and leaves out a file that nobody listed", () => {
    for (const name of [...LEFT_OUT, "media", `media/${"a".repeat(64)}`, "future.key"]) {
      expect(omittedFromWorkspaceBackup(`wa/${name}`), name).toBe(true);
      expect(excludedWorkspaceAuthPath(`wa/${name}`), name).toBe(true);
    }
    for (const path of ["wa", ...KEPT.map((name) => `wa/${name}`), "team-files/wa/session.db", "warnings/media"]) expect(omittedFromWorkspaceBackup(path), path).toBe(false);
    expect(omittedFromWorkspaceBackup("tools/whatsapp/1.0.0/seira-wa")).toBe(true);
  });

  it("carries the chats with their newest message and the numbers, and nothing that opens a linked device", async () => {
    const root = server();
    expect(statSync(join(root, "wa", "chats.db-wal")).size).toBeGreaterThan(0);
    const { data, warnings } = await staged(root);
    expect(readdirSync(join(data, "wa")).sort()).toEqual(KEPT);
    expect(existsSync(join(data, "tools"))).toBe(false);
    expect(warnings.some((line) => line.startsWith("WhatsApp chats and who handles each number are included."))).toBe(true);
    expect(warnings).not.toContain(TEAM_WHATSAPP_NOTE);
  }, 60_000);

  it("brings the chats and the holders back, and leaves the number without a link", async () => {
    const { target, id } = await staged(server());
    mkdirSync(join(target, "wa"));
    writeFileSync(join(target, "wa", "session.db"), "the link of this computer");
    writeFileSync(join(target, "wa", "chats.db-wal"), "the log of another database");
    commitPendingWorkspaceRestore(target, id);
    const result = applyPendingWorkspaceRestore(target);
    expect(result.restored).toBe(true);
    expect(readdirSync(join(target, "wa")).sort()).toEqual(KEPT);
    expect(readFileSync(join(result.safetyCopyPath!, "data", "wa", "session.db"), "utf8")).toBe("the link of this computer");

    const numbers = openNumbersConfig(join(target, "wa"));
    expect(numbers.number("n1")?.holders).toEqual([holder]);
    expect(numbers.keepPrivate("n1", chat)).toBe(true);
    const store = openChatStore({ dir: join(target, "wa") });
    stores.push(store);
    expect(store.search("n1", "pineapple").map((message) => message.id)).toEqual(["M1"]);
    if (process.platform !== "win32") expect(statSync(store.file).mode & 0o777).toBe(0o600);
  }, 60_000);

  it.skipIf(process.platform === "win32")("refuses a chat database that is a link", async () => {
    const root = directory();
    mkdirSync(join(root, "wa"));
    writeFileSync(join(root, "elsewhere.db"), "");
    symlinkSync(join(root, "elsewhere.db"), join(root, "wa", "chats.db"));
    await expect(createWorkspaceBackupSnapshot(root, { password: PASSWORD })).rejects.toThrow("The WhatsApp database must not be a symbolic link.");
  });

  it("leaves everything of WhatsApp out of a Team Cloud's export, and says so", async () => {
    vi.stubEnv("SEIRA_CLOUD_ROLE", "team");
    const { data, warnings } = await staged(server());
    expect(existsSync(join(data, "wa"))).toBe(false);
    expect(warnings).toContain(TEAM_WHATSAPP_NOTE);
    const empty = await staged(directory());
    expect(empty.warnings).not.toContain(TEAM_WHATSAPP_NOTE);
  }, 60_000);

  it("never copies the chats of a Team Cloud, not even for a moment", async () => {
    vi.stubEnv("SEIRA_CLOUD_ROLE", "team");
    const root = server();
    let copied: string[] = [];
    await createWorkspaceBackupSnapshot(root, { password: PASSWORD }, undefined, { betweenReads: () => {
      const jobs = join(root, ".backups");
      copied = readdirSync(join(jobs, readdirSync(jobs)[0]!, "snapshot"));
    } });
    expect(copied).toContain("manifest.json");
    expect(copied).not.toContain("whatsapp-snapshot.db");
  }, 60_000);
});
