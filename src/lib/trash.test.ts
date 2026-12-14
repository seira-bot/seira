import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearToast, getPowerToast } from "@/lib/power";
import { api } from "@/state/store";
import { deleteTrashedThread, listTrashedThreads, offerTrashUndo, restoreTrashedThread, trashDaysLeft, TRASH_DAY_MS } from "./trash";

vi.mock("@/state/store", () => ({ api: vi.fn() }));

const post = vi.mocked(api);

beforeEach(() => { post.mockReset(); });
afterEach(() => { clearToast(); });

describe("trashDaysLeft", () => {
  it("rounds up to whole days and never shows less than one", () => {
    expect(trashDaysLeft(30 * TRASH_DAY_MS, 0)).toBe(30);
    expect(trashDaysLeft(29.2 * TRASH_DAY_MS, 0)).toBe(30);
    expect(trashDaysLeft(1000, 0)).toBe(1);
    expect(trashDaysLeft(0, 5 * TRASH_DAY_MS)).toBe(1);
  });
});

describe("the Trash routes", () => {
  it("restores a bot thread and a room thread by their own routes and patches the owner", async () => {
    const dispatch = vi.fn();
    post.mockResolvedValueOnce({ bot: { id: "atlas" }, task: {} });
    post.mockResolvedValueOnce({ group: { id: "room" }, task: {} });
    await restoreTrashedThread({ kind: "bot", ownerId: "atlas" }, "t1", dispatch);
    await restoreTrashedThread({ kind: "room", ownerId: "room" }, "t2", dispatch);
    expect(post.mock.calls).toEqual([
      ["/api/bots/atlas/tasks/t1/restore", { method: "POST" }],
      ["/api/groups/room/tasks/t2/restore", { method: "POST" }],
    ]);
    expect(dispatch.mock.calls.map(([action]) => action.type)).toEqual(["botPatched", "groupPatched"]);
  });

  it("deletes a trashed thread for good by its own route", async () => {
    const dispatch = vi.fn();
    post.mockResolvedValueOnce({ bot: { id: "atlas" } });
    await deleteTrashedThread({ kind: "bot", ownerId: "atlas" }, "t1", dispatch);
    expect(post).toHaveBeenCalledWith("/api/bots/atlas/tasks/t1/permanent", { method: "DELETE" });
    expect(dispatch).toHaveBeenCalledWith({ type: "botPatched", bot: { id: "atlas" } });
  });

  it("lists what the server holds", async () => {
    post.mockResolvedValueOnce({ threads: [{ kind: "bot", ownerId: "atlas", ownerName: "Atlas", task: { threadId: "t1" }, purgeAt: 5 }] });
    expect(await listTrashedThreads()).toHaveLength(1);
    expect(post).toHaveBeenCalledWith("/api/trash");
  });
});

describe("the Undo toast", () => {
  it("says the threads moved and restores every one of them on Undo", async () => {
    const dispatch = vi.fn();
    post.mockResolvedValue({ bot: { id: "atlas" }, task: {} });
    offerTrashUndo({ kind: "bot", ownerId: "atlas" }, ["a", "b"], dispatch);
    const toast = getPowerToast()!;
    expect(toast.text).toBe("Moved to Trash.");
    expect(toast.actions.map((action) => action.label)).toEqual(["Undo"]);
    toast.actions[0]!.run();
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls.map(([path]) => path)).toEqual(["/api/bots/atlas/tasks/a/restore", "/api/bots/atlas/tasks/b/restore"]);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("stays quiet when nothing moved", () => {
    offerTrashUndo({ kind: "bot", ownerId: "atlas" }, [], vi.fn());
    expect(getPowerToast()).toBeNull();
  });

  it("points to the Trash when Undo fails", async () => {
    post.mockImplementation(async () => { throw new Error("offline"); });
    offerTrashUndo({ kind: "room", ownerId: "room" }, ["a"], vi.fn());
    getPowerToast()!.actions[0]!.run();
    await vi.waitFor(() => expect(getPowerToast()?.text).toBe("Couldn't undo. Restore it from the Trash."));
  });

  it("restores the other threads when one restore fails, and says so", async () => {
    const dispatch = vi.fn();
    post.mockRejectedValueOnce(new Error("offline"));
    post.mockResolvedValueOnce({ bot: { id: "atlas" }, task: {} });
    offerTrashUndo({ kind: "bot", ownerId: "atlas" }, ["a", "b"], dispatch);
    getPowerToast()!.actions[0]!.run();
    await vi.waitFor(() => expect(getPowerToast()?.text).toBe("Couldn't undo. Restore it from the Trash."));
    expect(post.mock.calls.map(([path]) => path)).toEqual(["/api/bots/atlas/tasks/a/restore", "/api/bots/atlas/tasks/b/restore"]);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});
