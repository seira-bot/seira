// A paired phone moves Board cards: it starts a todo, sees it done, puts it back in the queue, and adds one of its own. The server's answers to
// the calls that the companion sidecar forwards; the sidecar's route list is tested in companion/test/routes.test.ts.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../scripts/control-seira.ts";

it("lets a paired phone start a todo, send it back to To do and add one", async () => {
  const owner = randomBytes(32).toString("base64url");
  const companion = randomBytes(32).toString("base64url");
  const realFetch = globalThis.fetch;
  const setupFetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => realFetch(input, {
    ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), "x-seira-desktop-owner": owner },
  }));
  let desktop: VerificationServer;
  try {
    desktop = await launchVerificationServer({ SEIRA_TEST_DESKTOP_OWNER_TOKEN: owner, SEIRA_TEST_DESKTOP_COMPANION_TOKEN: companion },
      undefined, undefined, undefined, undefined, { scripted: true });
  } finally { setupFetch.mockRestore(); }
  const { url, dataDir } = desktop.info;
  const call = async (headers: Record<string, string>, method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", ...headers }, signal: AbortSignal.timeout(30_000),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const host = (method: string, path: string, body?: unknown) => call({ origin: url, "x-seira-desktop-owner": owner }, method, path, body);
  const phone = (method: string, path: string, body?: unknown) =>
    call({ "x-seira-companion": "1", "x-seira-companion-device": "phone-test", "x-seira-companion-auth": companion }, method, path, body);
  try {
    const bot = (await host("POST", "/api/bots", { name: "Scout" })).body.bot.id as string;
    writeFileSync(join(dataDir, "room-plan.json"), JSON.stringify({ [bot]: { reply: "The plan is written" } }));
    // Waits for tomorrow, so that only the move starts it.
    const added = await host("POST", "/api/todos", { todos: [{ title: "Write the plan", botId: bot, start: { kind: "at", at: Date.now() + 86_400_000 } }] });
    const cardId = `todo:${added.body.todos[0].id}`;
    const card = async () => (await phone("GET", "/api/board")).body.cards.find((one: { id: string }) => one.id === cardId);
    const move = (column: string) => phone("POST", "/api/board/move", { cardId, column });

    expect((await card()).column).toBe("todo");
    expect((await move("done")).status).toBe(409);
    expect(await move("working")).toEqual({ status: 200, body: { ok: true } });
    await expect.poll(async () => (await card()).column, { timeout: 60_000 }).toBe("done");
    expect((await card()).result).toContain("The plan is written");
    expect((await move("working")).status).toBe(409);
    expect((await move("todo")).status).toBe(200);
    expect(await card()).toMatchObject({ column: "todo", state: "scheduled" });
    expect((await phone("POST", "/api/board/move", { cardId: "todo:gone", column: "working" })).status).toBe(404);
    expect((await phone("POST", `/api/todos/${added.body.todos[0].id}/start`)).status).toBe(403);

    const plain = { title: "Buy stamps", botId: bot };
    expect((await phone("POST", "/api/todos", { todos: [{ ...plain, repeat: { time: "09:00", weekdays: [] } }] })).status).toBe(400);
    const own = await phone("POST", "/api/todos", { todos: [plain] });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    const mine = (await phone("GET", "/api/board")).body.cards.filter((one: { title: string }) => one.title === "Buy stamps");
    expect(mine).toMatchObject([{ id: `todo:${own.body.todos[0].id}`, botId: bot }]);
  } finally { await desktop.close(); }
}, 120_000);
