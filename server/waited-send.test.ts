import { expect, it, vi } from "vitest";
import type { RequestAuth } from "./request-auth.ts";
import { createChannelRoutes, type ChannelRouteDeps } from "./routes/channels.ts";
import { waitedSendRefusal } from "./waited-send.ts";

const owner = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
const session = (id: string) => ({ kind: "session", session: { id } }) as RequestAuth;

it("takes a message that waited only on the server and for the session it was typed for", () => {
  expect(waitedSendRefusal(undefined, "one", owner)).toBeNull();
  expect(waitedSendRefusal({ environmentId: "one", sessionId: null }, "one", owner)).toBeNull();
  expect(waitedSendRefusal({ environmentId: "one", sessionId: "anna" }, "one", session("anna"))).toBeNull();
  for (const [waitedFor, auth] of [
    [{ environmentId: "two", sessionId: null }, owner], [{ environmentId: "one", sessionId: "anna" }, session("ben")],
    [{ environmentId: "one", sessionId: null }, session("anna")], [{ environmentId: "one", sessionId: "anna" }, owner],
    [{ environmentId: "one" }, owner], [null, owner], ["one", owner],
  ] as const) expect(waitedSendRefusal(waitedFor, "one", auth), JSON.stringify(waitedFor)).toMatchObject({ code: "waited_elsewhere" });
});

it("a room refuses one for another server before it looks at the room", async () => {
  const group = vi.fn(() => undefined);
  const route = createChannelRoutes({ environmentId: "one", routines: () => null, store: { group } } as unknown as ChannelRouteDeps);
  const ask = async (environmentId: string) => {
    let answer: unknown;
    const json = (_res: unknown, status: number, body: unknown) => { answer = { status, body }; return true; };
    await route({ req: { headers: {} }, res: {}, path: "/api/groups/room/messages", method: "POST", auth: owner, json, readBody: async () => ({ text: "hi", waitedFor: { environmentId, sessionId: null } }) } as never);
    return answer;
  };
  expect(await ask("two")).toMatchObject({ status: 409, body: { code: "waited_elsewhere" } });
  expect(group).not.toHaveBeenCalled();
  expect(await ask("one")).toMatchObject({ status: 404 });
});
