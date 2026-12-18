import { describe, expect, it } from "vitest";

import { createCompactWindows } from "./compact-windows.ts";
import { autoCompactWindow } from "./drivers/claude.ts";
import type { TurnFolders } from "./folder-access.ts";

const granted: TurnFolders = { limited: true, grants: [{ path: "/work/project", write: true }] };
/** The window the Claude driver passes for a turn given these folders (claude.ts, --autocompact). */
const launched = (env: NodeJS.ProcessEnv, folders: TurnFolders | null) => Number(autoCompactWindow(env, (folders?.grants.length ?? 0) > 0));

describe("compaction windows", () => {
  it("plans around the window a confined turn of a bot with folders is launched with", () => {
    const windows = createCompactWindows({ forTurn: () => granted });
    const folders = windows.turnFolders("b1", "t1", true);
    expect(folders).toBeNull();
    expect(windows.nativeAt({}, "b1", "t1")).toBe(launched({}, folders));
    expect(windows.nativeAt({}, "b1", "t1")).toBe(150_000);
  });

  it("gives an unconfined turn of the same bot its folders and the larger window, thread by thread", () => {
    const windows = createCompactWindows({ forTurn: () => granted });
    windows.turnFolders("b1", "member", true);
    const folders = windows.turnFolders("b1", "owner");
    expect(folders).toBe(granted);
    expect(windows.nativeAt({}, "b1", "owner")).toBe(launched({}, folders));
    expect(windows.nativeAt({}, "b1", "owner")).toBe(200_000);
    expect(windows.nativeAt({}, "b1", "member")).toBe(150_000);
  });

  it("reads the bot's own folders before the thread's first turn, and keeps the configured window", () => {
    const windows = createCompactWindows({ forTurn: (botId) => (botId === "coder" ? granted : null) });
    expect(windows.nativeAt({}, "coder", "t1")).toBe(200_000);
    expect(windows.nativeAt({}, "chat", "t1")).toBe(150_000);
    expect(windows.nativeAt({ SEIRA_CLAUDE_AUTOCOMPACT: "120000" }, "coder", "t1")).toBe(120_000);
    expect(windows.nativeAt({ SEIRA_CLAUDE_AUTOCOMPACT: "off" }, "coder", "t1")).toBe(0);
  });

  it("forgets the oldest thread past its cap", () => {
    let folders: TurnFolders | null = null;
    const windows = createCompactWindows({ forTurn: () => folders, max: 2 });
    for (const thread of ["a", "b", "c"]) windows.turnFolders("b1", thread, true);
    folders = granted;
    expect(windows.nativeAt({}, "b1", "a")).toBe(200_000);
    expect(windows.nativeAt({}, "b1", "c")).toBe(150_000);
  });
});
