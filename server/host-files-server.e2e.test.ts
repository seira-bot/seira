import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { mountChatTools, type ChatToolSession } from "./drivers/chat-mcp-tools.ts";
import { FOLDER_NOT_OPEN, FOLDER_READ_ONLY } from "./host-file-gate.ts";
import { hostFileRoots, hostFilesIntegration, parseHostFileRoots } from "./host-files-roots.ts";

describe("file tools for a chat bot on a server with no desktop app", () => {
  it("opens no tool for a bot with no folder setting, and only the chosen folders for one with a setting", () => {
    expect(hostFilesIntegration(hostFileRoots(undefined, ["/srv/own"]))).toBeNull();
    expect(hostFileRoots({ limited: false, grants: [{ path: "/srv/project", write: true }, { path: "/srv/docs", write: false }] }, ["/srv/own"]))
      .toEqual([{ path: "/srv/own", write: true }, { path: "/srv/project", write: true }, { path: "/srv/docs", write: false }]);
    expect(parseHostFileRoots("[]")).toBeNull();
    expect(parseHostFileRoots(JSON.stringify([{ path: "relative", write: true }]))).toBeNull();
    expect(parseHostFileRoots(JSON.stringify([{ path: "/srv/project", write: false }]))).toEqual([{ path: "/srv/project", write: false }]);
  });

  it("lists file tools to the chat runtime and holds every call to the folders open to the bot", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "seira-host-files-server-")));
    const project = join(base, "project");
    const notes = join(base, "notes");
    const secret = join(base, "secret");
    for (const folder of [project, notes, secret]) mkdirSync(folder);
    writeFileSync(join(notes, "readme.txt"), "read me");
    writeFileSync(join(secret, "key.txt"), "secret");
    symlinkSync(secret, join(project, "escape"));
    const controller = new AbortController();
    let session: ChatToolSession | undefined;
    try {
      const files = hostFilesIntegration([{ path: project, write: true }, { path: notes, write: false }]);
      session = await mountChatTools({ files: files! }, controller.signal, false);
      expect(session.definitions.map((definition) => definition.function.name)).toEqual(["files_list_files", "files_read_file", "files_write_file", "files_make_folder"]);
      const call = (name: string, args: Record<string, unknown>) => session!.execute(`files_${name}`, args, controller.signal);

      const saved = await call("write_file", { path: join(project, "out", "report.txt"), content: "done" });
      expect(saved).toMatchObject({ ok: true });
      expect(readFileSync(join(project, "out", "report.txt"), "utf8")).toBe("done");

      expect(await call("read_file", { path: join(notes, "readme.txt") })).toMatchObject({ ok: true });
      expect(await call("write_file", { path: join(notes, "new.txt"), content: "x" })).toMatchObject({ ok: false, text: FOLDER_READ_ONLY });
      expect(existsSync(join(notes, "new.txt"))).toBe(false);

      expect(await call("read_file", { path: join(secret, "key.txt") })).toMatchObject({ ok: false, text: FOLDER_NOT_OPEN });
      expect(await call("write_file", { path: join(base, "elsewhere.txt"), content: "x" })).toMatchObject({ ok: false, text: FOLDER_NOT_OPEN });
      expect(await call("write_file", { path: join(project, "escape", "planted.txt"), content: "x" })).toMatchObject({ ok: false, text: FOLDER_NOT_OPEN });
      expect(existsSync(join(secret, "planted.txt"))).toBe(false);
      expect(await call("list_files", {})).toMatchObject({ ok: false, text: FOLDER_NOT_OPEN });
      expect(await call("make_folder", { path: "relative/folder" })).toMatchObject({ ok: false });
    } finally {
      controller.abort();
      await session?.close().catch(() => {});
      rmSync(base, { recursive: true, force: true });
    }
  }, 60_000);
});
