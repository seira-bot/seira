// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { draftWorkspace } from "./lib/drafts";

const app = vi.hoisted(() => ({ rendered: vi.fn() }));
vi.mock("./App", () => ({ default: () => { app.rendered(draftWorkspace()); return null; } }));

it("opens the drafts of the server behind the session before the app renders", async () => {
  const environmentId = "00000000-0000-4000-8000-00000000000a";
  vi.stubGlobal("fetch", (path: string) => Promise.resolve(new Response(JSON.stringify(path === "/api/auth/session" ? { kind: "loopback", environmentId } : {}))));
  document.body.innerHTML = '<div id="root"></div>';
  await import("./main");
  await vi.waitFor(() => expect(app.rendered).toHaveBeenCalled(), { timeout: 10_000 });
  expect(app.rendered.mock.calls[0]).toEqual([environmentId]);
  vi.unstubAllGlobals();
});
