// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const order: string[] = [];
let wiped = () => {}, desktop = true;
vi.mock("./saved-copy-page", () => ({
  savedCopiesHere: () => desktop,
  endSavedCopies: () => { order.push("wipe"); return new Promise<void>((done) => { wiped = () => { order.push("wiped"); done(); }; }); },
}));
const post = vi.fn(async () => { order.push("logout"); throw new Error("Failed to fetch"); });
vi.mock("@/state/api", () => ({ api: post }));
const { signOutHere } = await import("./sign-out-here");
const { leaveSignIn } = await import("./leave-sign-in");

beforeEach(() => {
  order.length = 0;
  desktop = true;
  vi.stubGlobal("location", { reload: () => order.push("reload"), replace: (to: string) => order.push(to) });
});
afterEach(() => vi.unstubAllGlobals());

it("signs out here first, also when the server does not answer", async () => {
  const done = signOutHere();
  await Promise.resolve();
  expect(order).toEqual(["wipe"]);
  wiped();
  await done;
  expect(order).toEqual(["wipe", "wiped", "logout", "reload"]);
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
