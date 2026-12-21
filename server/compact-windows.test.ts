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

  it("plans a thread with no turn since start at the smaller window, even for a bot with folders", () => {
    const windows = createCompactWindows({ forTurn: (botId) => (botId === "coder" ? granted : null) });
    // The thread's next turn may be member-confined, which launches with no folders.
    expect(windows.nativeAt({}, "coder", "t1")).toBe(launched({}, null));
    expect(windows.nativeAt({}, "coder", "t1")).toBe(150_000);
    expect(windows.nativeAt({}, "chat", "t1")).toBe(150_000);
    windows.turnFolders("coder", "t1");
    expect(windows.nativeAt({}, "coder", "t1")).toBe(200_000);
  });

  it("keeps the configured window", () => {
    const windows = createCompactWindows({ forTurn: () => granted });
    windows.turnFolders("coder", "t1");
    expect(windows.nativeAt({ SEIRA_CLAUDE_AUTOCOMPACT: "120000" }, "coder", "t1")).toBe(120_000);
    expect(windows.nativeAt({ SEIRA_CLAUDE_AUTOCOMPACT: "120000" }, "coder", "t2")).toBe(120_000);
    expect(windows.nativeAt({ SEIRA_CLAUDE_AUTOCOMPACT: "off" }, "coder", "t1")).toBe(0);
  });

  it("drops to the smaller window as soon as the bot's folders are taken away, before the next turn", () => {
    let folders: TurnFolders | null = granted;
    const windows = createCompactWindows({ forTurn: () => folders });
    windows.turnFolders("b1", "t1");
    folders = null;
    expect(windows.nativeAt({}, "b1", "t1")).toBe(launched({}, windows.turnFolders("b1", "probe")));
    expect(windows.nativeAt({}, "b1", "t1")).toBe(150_000);
  });

  it("forgets the oldest thread past its cap, which then plans like a thread with no turn yet", () => {
    const windows = createCompactWindows({ forTurn: () => granted, max: 2 });
    windows.turnFolders("b1", "a");
    windows.turnFolders("b1", "b");
    expect(windows.nativeAt({}, "b1", "a")).toBe(200_000);
    windows.turnFolders("b1", "c", true);
    expect(windows.nativeAt({}, "b1", "a")).toBe(150_000);
    expect(windows.nativeAt({}, "b1", "b")).toBe(200_000);
    expect(windows.nativeAt({}, "b1", "c")).toBe(150_000);
  });
});
