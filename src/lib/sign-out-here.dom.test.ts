// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const order: string[] = [];
let wiped = () => {}, desktop = true;
vi.mock("./saved-copy-page", () => ({
  savedCopiesHere: () => desktop,
  savedCopyOwner: () => ({ environmentId: "e", person: "session:anna", access: "" }),
  endSavedCopies: () => { order.push("wipe"); return new Promise<void>((done) => { wiped = () => { order.push("wiped"); done(); }; }); },
}));
const post = vi.fn(async (_path: string, _init: object): Promise<void> => { order.push("logout"); throw new Error("Failed to fetch"); });
vi.mock("@/state/api", () => ({ api: post }));
const { finishSignOut } = await import("./pending-sign-out");
const { signOutHere } = await import("./sign-out-here");
const { leaveSignIn } = await import("./leave-sign-in");

beforeEach(() => {
  order.length = 0;
  desktop = true;
  vi.stubGlobal("location", { reload: () => order.push("reload"), replace: (to: string) => order.push(to) });
});
afterEach(() => { localStorage.clear(); vi.unstubAllGlobals(); });

it("signs out here first, also when the server does not answer", async () => {
  const done = signOutHere();
  await Promise.resolve();
  expect(order).toEqual(["wipe"]);
  expect(localStorage.getItem("seira.sign-out-pending"), "also when the app is closed now").toBe("session:anna");
  wiped();
  await done;
  expect(post).toHaveBeenCalledWith("/api/auth/logout", { method: "POST", timeoutMs: 10_000 });
  expect(order).toEqual(["wipe", "wiped", "logout", "reload"]);
  post.mockImplementationOnce(async () => { order.push("heard"); });
  const heard = signOutHere();
  wiped();
  await heard;
  expect([order.at(-2), localStorage.getItem("seira.sign-out-pending")]).toEqual(["heard", null]);
});

it("a new sign-in never finds what the last person's sign-in kept", async () => {
  leaveSignIn("/next");
  expect(order).toEqual(["wipe"]);
  wiped();
  await vi.waitFor(() => expect(order).toEqual(["wipe", "wiped", "/next"]));
  desktop = false;
  leaveSignIn("/browser");
  expect(order.at(-1)).toBe("/browser");
});

describe("a sign-out that the server did not hear", () => {
  const session = (id: string) => ({ kind: "session" as const, environmentId: "00000000-0000-4000-8000-000000000001", id, label: "", scopes: [], expiresAt: 0 });
  const away = { kind: "unreachable" as const, error: "" };
  let sent: string[], heard: boolean;
  beforeEach(async () => {
    sent = []; heard = true;
    vi.stubGlobal("fetch", async (path: string) => { sent.push(path); return new Response("{}", { status: heard ? 200 : 502 }); });
    const done = signOutHere();
    wiped();
    await done;
  });

  it("ends that session once the server is there, and never opens the app with it", async () => {
    expect([await finishSignOut(away), sent]).toEqual([away, []]);
    heard = false;
    expect((await finishSignOut(session("anna"))).kind).toBe("unauthenticated");
    heard = true;
    expect((await finishSignOut(session("anna"))).kind).toBe("unauthenticated");
    expect(sent).toEqual(["/api/auth/logout", "/api/auth/logout"]);
    expect(await finishSignOut(session("anna")), "nothing waits any more").toEqual(session("anna"));
  });

  it("leaves a later sign-in alone", async () => {
    expect(await finishSignOut(session("anna-2"))).toEqual(session("anna-2"));
    expect(await finishSignOut(session("anna"))).toEqual(session("anna"));
    expect(sent).toEqual([]);
  });
});
