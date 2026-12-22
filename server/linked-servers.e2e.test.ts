// Two real servers on this machine that belong to different owners. One makes an invite, the other uses it, and bots hand
// work across the guest link. Only each provider's planning is scripted. Nothing outside this machine is asked.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, runControlSeira } from "../scripts/control-seira.ts";
import { decodeInvite, encodeInvite } from "./host/linked-servers-store.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";
import { readJsonLines } from "./testing/json-lines.ts";
import { ownTurnText } from "./testing/room-handoff-agent.ts";

type Fixture = Awaited<ReturnType<typeof launchVerificationServer>>;
type Json = Record<string, unknown>;
type Message = { kind?: string; role?: string; text?: string; card?: { requestId?: string; answered?: unknown; dismissed?: unknown; expired?: unknown };
  roomRequest?: { phase?: string }; tool?: { name?: string; output?: string } };
type Entry = { action: string; at: string; target?: { id?: string; name?: string }; after?: Json };
type LinkRow = { id: string; name: string; role: string; state: string; exposed: string[]; cap: string; bots: Array<{ id: string; name: string }> };
type Bot = { id: string; name: string; activeTaskId: string };

function place(fixture: Fixture) {
  const { url, dataDir } = fixture.info;
  const planPath = join(dataDir, "room-plan.json");
  const plans: Record<string, { turns: unknown[] }> = {};
  const call = async (method: string, path: string, body?: unknown, options: { token?: string } = {}) => {
    const response = await fetch(`${url}${path}`, { method, headers: { "content-type": "application/json", origin: url, ...(options.token ? { authorization: `Bearer ${options.token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) });
    return { status: response.status, body: await response.json() as Json };
  };
  const api = async (method: string, path: string, body?: unknown, status = 200) => {
    const answer = await call(method, path, body);
    expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBe(status);
    return answer.body;
  };
  return {
    url, dataDir, api, call,
    cli: (...args: string[]) => runControlSeira([...args, "--url", url]) as Promise<Json>,
    plan(botId: string, ...turns: unknown[]) { (plans[botId] ??= { turns: [] }).turns.push(...turns); writeFileSync(planPath, JSON.stringify(plans)); },
    providerTurns: (): Array<{ botId: string; permissionMode?: string; approval?: { behavior: string }; prompt?: unknown }> => readJsonLines(`${planPath}.evidence.jsonl`),
    messages: async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as Message[],
    links: async () => (await api("GET", "/api/linked-servers")).servers as LinkRow[],
    /** The saved server name of each thread of this bot that a linked server's work opened. */
    async savedNames(botId: string) {
      const bots = (await api("GET", "/api/bots?messages=0")).bots as Array<{ id: string; tasks?: Array<{ openedBy?: { serverName?: string } }> }>;
      return bots.find((bot) => bot.id === botId)!.tasks!.flatMap((task) => task.openedBy?.serverName ?? []);
    },
    /** Approval cards that wait for an answer in any conversation of this bot. */
    async openApprovals(botId: string) {
      const bots = (await api("GET", "/api/bots?messages=0")).bots as Array<{ id: string; tasks?: Array<{ threadId: string }> }>;
      const found: Array<{ threadId: string; requestId: string }> = [];
      for (const task of bots.find((bot) => bot.id === botId)?.tasks ?? []) {
        for (const message of await this.messages(task.threadId)) {
          const card = message.card;
          if (message.kind === "options" && card?.requestId && !card.answered && !card.dismissed && !card.expired) found.push({ threadId: task.threadId, requestId: card.requestId });
        }
      }
      return found;
    },
  };
}

/** The credential the joining server keeps in its own folder for the link. */
function joinerToken(dataDir: string): string | undefined {
  const root = join(dataDir, "linked-servers");
  for (const entry of existsSync(root) ? readdirSync(root, { recursive: true, withFileTypes: true }) : []) {
    if (!entry.isFile()) continue;
    const found = /lsk_[A-Za-z0-9_-]{43}/u.exec(readFileSync(join(entry.parentPath, entry.name), "utf8"));
    if (found) return found[0];
  }
  return undefined;
}

describe("a guest link between two servers", () => {
  let fixtures: Fixture[] = [];
  let head: ReturnType<typeof place>, branch: ReturnType<typeof place>;
  let atlas: Bot, writer: Bot;
  let token = "";
  let atlasAddress = "";
  const started = Date.now();

  beforeAll(async () => {
    fixtures = [await launchVerificationServer({ SEIRA_PUBLIC_URL: "https://head.example", SEIRA_TEST_LINKED_LOOPBACK: "1" }, undefined, undefined, undefined, undefined, { scripted: true }),
      await launchVerificationServer({ SEIRA_TEST_LINKED_LOOPBACK: "1" }, undefined, undefined, undefined, undefined, { scripted: true })];
    head = place(fixtures[0]!);
    branch = place(fixtures[1]!);
    await head.api("PATCH", "/api/config", { computerName: "Head office" });
    await branch.api("PATCH", "/api/config", { computerName: "Branch office" });
    atlas = (await head.cli("new-bot", "--name", "Atlas")).bot as Bot;
    writer = (await branch.cli("new-bot", "--name", "Writer")).bot as Bot;
    // Above the link's cap, so that work from the link runs at a lower level than the bot's own.
    await head.api("PATCH", `/api/bots/${atlas.id}`, { approvalMode: "full", applyToAllThreads: true });
  }, hostTimeout(120_000));

  afterAll(async () => { await Promise.all(fixtures.map((fixture) => fixture.close())); }, hostTimeout(60_000));

  it("joins with an invite, and each server lists the other by name", async () => {
    const made = await head.api("POST", "/api/linked-servers/invites");
    const invite = decodeInvite(String(made.invite));
    expect(invite, String(made.invite)).toMatchObject({ name: "Head office" });
    // The fixture has no secure public address, so the invite is pointed at the server's own loopback address.
    const joined = (await branch.api("POST", "/api/linked-servers/join", { invite: encodeInvite({ ...invite!, origin: head.url }) })).server as LinkRow;
    expect(joined).toMatchObject({ name: "Head office", role: "joiner" });
    await expect.poll(async () => (await head.links())[0], { timeout: 20_000 }).toMatchObject({ name: "Branch office", role: "inviter", state: "online" });
    await expect.poll(async () => (await branch.links())[0], { timeout: 20_000 }).toMatchObject({ name: "Head office", role: "joiner", state: "online" });
    expect(await head.links()).toHaveLength(1);
    expect(await branch.links()).toHaveLength(1);
  }, hostTimeout(60_000));

  it("shows no bot of a server before an admin exposes one", async () => {
    const [seen] = await branch.links();
    expect(seen!.bots).toEqual([]);
    expect((await head.links())[0]!.exposed).toEqual([]);
    await branch.api("GET", `/api/bots/link-00000000-${atlas.id}`, undefined, 404);
  });

  it("shows an exposed bot on the other server at once, with no restart", async () => {
    const [mine] = await head.links();
    const changed = (await head.api("PATCH", `/api/linked-servers/${mine!.id}`, { exposed: [atlas.id] })).server as LinkRow;
    expect(changed.exposed).toEqual([atlas.id]);
    await expect.poll(async () => (await branch.links())[0]!.bots, { timeout: 20_000 }).toEqual([{ id: expect.stringMatching(new RegExp(`^link-[0-9a-f]{8}-${atlas.id}$`, "u")), name: "Atlas" }]);
    atlasAddress = (await branch.links())[0]!.bots[0]!.id;
  }, hostTimeout(60_000));

  it("hands work to the exposed bot as outside work and returns its result to the asking thread", async () => {
    head.plan(atlas.id, { reply: "Atlas counted 42 orders." });
    branch.plan(writer.id,
      { steps: [{ tool: "list_bots", arguments: {} }, { tool: "coordinate_bots", arguments: { bot_ids: [atlasAddress], request_key: "count", message: "Count this week's orders." } }], reply: "Asked Atlas." },
      { reply: "Atlas says 42." });
    await branch.cli("send", "--bot", writer.id, "--task", writer.activeTaskId, "--text", "Ask Atlas for this week's order count.");
    await expect.poll(() => head.providerTurns().find((turn) => turn.botId === atlas.id), { timeout: 30_000 }).toBeTruthy();
    expect((await branch.cli("wait", "--bot", writer.id, "--task", writer.activeTaskId, "--timeout", "30")).status).toBe("settled");
    await expect.poll(async () => (await branch.messages(writer.activeTaskId)).some((message) => message.roomRequest?.phase === "result" && /42 orders/u.test(message.tool?.output ?? "")), { timeout: 20_000 }).toBe(true);
    const shown = await branch.messages(writer.activeTaskId);
    expect(shown.find((message) => message.roomRequest?.phase === "result")!.tool!.name).toContain("Atlas");
    expect(shown.filter((message) => message.kind === "text").at(-1)).toMatchObject({ role: "bot", text: "Atlas says 42." });

    const received = readHandoffs(head.dataDir).filter((node) => node.botId === atlas.id);
    expect(received).toHaveLength(1);
    expect(received[0]!.origin?.kind).toBe("outside");
    expect(received[0]!.text).toContain("Count this week's orders.");
  }, hostTimeout(90_000));

  it("asks for approval on the working server, at the link's level and not the bot's own", async () => {
    head.plan(atlas.id, { approve: { tool_name: "Bash", input: { command: "git push origin export" } }, reply: "Atlas pushed.", replyIfDenied: "Atlas did not push." });
    branch.plan(writer.id,
      { steps: [{ tool: "coordinate_bots", arguments: { bot_ids: [atlasAddress], request_key: "push", message: "Push the export branch." } }], reply: "Asked Atlas to push." },
      { reply: "Atlas pushed it." });
    await branch.cli("send", "--bot", writer.id, "--task", writer.activeTaskId, "--text", "Ask Atlas to push the export branch.");
    await expect.poll(async () => (await head.openApprovals(atlas.id)).length, { timeout: 30_000 }).toBe(1);
    expect(await branch.openApprovals(writer.id)).toEqual([]);
    const [card] = await head.openApprovals(atlas.id);
    const answered = await head.call("POST", `/api/threads/${card!.threadId}/respond`, { requestId: card!.requestId, behavior: "allow" });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    await expect.poll(async () => (await branch.messages(writer.activeTaskId)).some((message) => message.roomRequest?.phase === "result" && /Atlas pushed\./u.test(message.tool?.output ?? "")), { timeout: 30_000 }).toBe(true);
    expect((await branch.cli("wait", "--bot", writer.id, "--task", writer.activeTaskId, "--timeout", "30")).status).toBe("settled");
    expect(head.providerTurns().filter((turn) => turn.botId === atlas.id).at(-1)?.approval?.behavior).toBe("allow");
    expect(await branch.openApprovals(writer.id)).toEqual([]);
  }, hostTimeout(120_000));

  it("keeps the link's credential to the link's own paths", async () => {
    const found = joinerToken(branch.dataDir);
    expect(found, "the joining server keeps the credential in its own link folder").toMatch(/^lsk_/u);
    token = found!;
    expect((await head.call("GET", "/api/bots", undefined, { token })).status).toBe(403);
    expect((await head.call("GET", "/api/linked-servers", undefined, { token })).status).toBe(403);
    const wrong = `lsk_${"A".repeat(43)}`;
    expect((await head.call("POST", "/api/linked-servers/sync", { ack: 0, frames: [], wait: 0 }, { token: wrong })).status).toBe(401);
    expect((await head.call("POST", "/api/linked-servers/sync", { ack: 0, frames: [], wait: 0 })).status).toBe(401);
    expect((await head.call("POST", "/api/linked-servers/sync", { ack: 0, frames: [], wait: 0 }, { token: "not-a-link-credential" })).status).toBe(401);
  });

  it("lists each hand-off by peer for an admin, with both bots, the time and the result and none of its words", async () => {
    const [mine] = await head.links();
    const seen = await head.api("GET", `/api/admin-activity?what=linked-server&peer=${mine!.id}`);
    expect(seen.peers).toEqual([{ id: mine!.id, name: "Branch office" }]);
    const crossings = (seen.entries as Entry[]).filter((entry) => entry.action === "linked-server.handoff");
    expect(crossings.map((entry) => entry.after?.state).sort()).toEqual(["done", "done", "started", "started"]);
    for (const entry of crossings) {
      expect(entry).toMatchObject({ target: { id: mine!.id, name: "Branch office" }, after: { bot: atlas.id, botName: "Atlas", farBot: writer.id, farBotName: "Writer" } });
      expect(Date.parse(entry.at)).not.toBeNaN();
    }
    expect(JSON.stringify(seen)).not.toMatch(/orders|export branch|pushed/u);
    expect((await head.api("GET", "/api/admin-activity?peer=0000000000000000")).entries).toEqual([]);
    await head.api("GET", "/api/admin-activity?peer=not-a-link", undefined, 400);
    expect((await head.call("GET", `/api/admin-activity?peer=${mine!.id}`, undefined, { token })).status).toBe(403);
  });

  it("runs a full-access bot's work at the link's cap, and only a person on the working server can answer its approval card", async () => {
    const [mine] = await head.links();
    // Not the default cap, so that this level can come only from the link.
    await head.api("PATCH", `/api/linked-servers/${mine!.id}`, { cap: "edits" });
    const own = ((await head.api("GET", "/api/bots?messages=0")).bots as Array<{ id: string; approvalMode?: string }>).find((bot) => bot.id === atlas.id);
    expect(own?.approvalMode).toBe("full");
    head.plan(atlas.id, { approve: { tool_name: "Bash", input: { command: "git push origin stock" } }, reply: "Atlas sent the stock.", replyIfDenied: "Atlas kept the stock." });
    branch.plan(writer.id,
      { steps: [{ tool: "coordinate_bots", arguments: { bot_ids: [atlasAddress], request_key: "stock", message: "Push the stock branch." } }], reply: "Asked Atlas for the stock." },
      { reply: "Atlas kept it." });
    const before = head.providerTurns().length;
    await branch.cli("send", "--bot", writer.id, "--task", writer.activeTaskId, "--text", "Ask Atlas to push the stock branch.");
    await expect.poll(async () => (await head.openApprovals(atlas.id)).length, { timeout: 30_000 }).toBe(1);
    const waiting = await head.openApprovals(atlas.id), { threadId, requestId } = waiting[0]!;
    const answer = { requestId, behavior: "allow" };

    for (const path of [`/api/threads/${threadId}/respond`, `/api/bots/${atlas.id}/respond`]) {
      expect((await head.call("POST", path, answer, { token })).status, path).toBe(403);
    }
    for (const [path, status] of [[`/api/threads/${threadId}/respond`, 404], [`/api/bots/${atlasAddress}/respond`, 404], [`/api/threads/${writer.activeTaskId}/respond`, 200]] as const) {
      const tried = await branch.call("POST", path, answer);
      expect([tried.status, tried.body.outcome], path).toEqual([status, status === 200 ? "unavailable" : undefined]);
    }
    const handoff = readHandoffs(head.dataDir).find((node) => node.text.includes("Push the stock branch."))!;
    const frames = [{ t: "approve", ...answer }, { t: "result", id: handoff.id, ok: true, text: "Approved." }, { t: "result", id: requestId, ok: true, text: "allow" }];
    expect((await head.call("POST", "/api/linked-servers/sync", { ack: 0, frames, wait: 0 }, { token })).status).toBe(200);
    expect(await head.openApprovals(atlas.id)).toEqual(waiting);
    expect(head.providerTurns()).toHaveLength(before);

    // A denial, so that an approval the peer slipped in cannot pass for the local answer.
    const answered = await head.call("POST", `/api/threads/${threadId}/respond`, { requestId, behavior: "deny" });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    await expect.poll(async () => (await branch.messages(writer.activeTaskId)).some((message) => message.roomRequest?.phase === "result" && /Atlas kept the stock\./u.test(message.tool?.output ?? "")), { timeout: 30_000 }).toBe(true);
    expect((await branch.cli("wait", "--bot", writer.id, "--task", writer.activeTaskId, "--timeout", "30")).status).toBe("settled");
    expect(head.providerTurns().slice(before)).toMatchObject([{ botId: atlas.id, permissionMode: "acceptEdits", approval: { behavior: "deny" } }]);
    expect(await head.openApprovals(atlas.id)).toEqual([]);
    await head.api("PATCH", `/api/linked-servers/${mine!.id}`, { cap: "ask" });
  }, hostTimeout(120_000));

  it("keeps a hand-off that starts with a slash as literal text and starts no command or skill", async () => {
    await head.api("PATCH", "/api/config", { features: { skillsLibrary: true } });
    const clerk = (await head.cli("new-bot", "--name", "Clerk")).bot as Bot;
    const skill = "---\nname: standup\ndescription: Writes the weekly standup note.\n---\n\n# Standup\n\nSummarize {input} as three bullets.\n";
    expect((await head.call("POST", "/api/skills-library", { text: skill })).status).toBeLessThan(300);
    await head.api("PATCH", "/api/skills-library/standup", { enabled: true });
    await head.api("PUT", `/api/bots/${clerk.id}/skills-library`, { skills: ["standup"] });
    const [mine] = await head.links();
    await head.api("PATCH", `/api/linked-servers/${mine!.id}`, { exposed: [atlas.id, clerk.id] });
    await expect.poll(async () => (await branch.links())[0]!.bots.length, { timeout: 20_000 }).toBe(2);
    const address = (await branch.links())[0]!.bots.find((bot) => bot.name === "Clerk")!.id;
    const clerkTurns = () => head.providerTurns().filter((turn) => turn.botId === clerk.id);
    const rewritten = /The user ran your|Set yourself up|The person used \/burst|wants you to learn/u;

    const commands = ["/standup the stock count", "/setup the stock count", "/burst the stock count", "/learn the stock count"];
    // The same words from a person here do start each one.
    for (const [index, text] of commands.entries()) {
      head.plan(clerk.id, { reply: "Clerk ran it." });
      await head.cli("send", "--bot", clerk.id, "--task", clerk.activeTaskId, "--text", text);
      await expect.poll(() => clerkTurns().length, { timeout: 30_000 }).toBe(index + 1);
      expect((await head.cli("wait", "--bot", clerk.id, "--task", clerk.activeTaskId, "--timeout", "30")).status).toBe("settled");
      expect(ownTurnText(clerkTurns().at(-1)!.prompt), text).toMatch(rewritten);
    }

    for (const [index, text] of commands.entries()) {
      head.plan(clerk.id, { reply: `Clerk read words ${index}.` });
      branch.plan(writer.id,
        { steps: [{ tool: "coordinate_bots", arguments: { bot_ids: [address], request_key: `slash-${index}`, message: text } }], reply: "Asked Clerk." },
        { reply: "Clerk answered." });
      await branch.cli("send", "--bot", writer.id, "--task", writer.activeTaskId, "--text", `Pass words ${index} on to Clerk.`);
      await expect.poll(async () => (await branch.messages(writer.activeTaskId)).some((message) => message.roomRequest?.phase === "result" && message.tool?.output?.includes(`Clerk read words ${index}.`)), { timeout: 30_000 }).toBe(true);
      expect((await branch.cli("wait", "--bot", writer.id, "--task", writer.activeTaskId, "--timeout", "30")).status).toBe("settled");
      const given = ownTurnText(clerkTurns().at(-1)!.prompt);
      expect(given.split("\n")).toContain(text);
      expect(given, text).not.toMatch(rewritten);
    }
    expect(clerkTurns()).toHaveLength(commands.length * 2);
    expect(readHandoffs(head.dataDir).filter((node) => node.botId === clerk.id && node.origin?.kind === "outside").map((node) => node.text)).toEqual(commands);
  }, hostTimeout(180_000));

  it("writes a request row and a result row on both servers for each hand-off, with the peer, both bots, the time and the result", async () => {
    head.plan(atlas.id, { failWith: "The stock file is broken." });
    branch.plan(writer.id,
      { steps: [{ tool: "coordinate_bots", arguments: { bot_ids: [atlasAddress], request_key: "broken", message: "Read the stock file." } }], reply: "Asked Atlas to read." },
      { reply: "Atlas could not." });
    const from = Date.now();
    await branch.cli("send", "--bot", writer.id, "--task", writer.activeTaskId, "--text", "Ask Atlas to read the stock file.");
    const log = async (at: typeof head) => {
      const link = (await at.links())[0]!;
      const { entries } = await at.api("GET", `/api/admin-activity?what=linked-server&peer=${link.id}&limit=200`);
      return { link, rows: (entries as Entry[]).filter((entry) => entry.action === "linked-server.handoff").reverse() };
    };
    await expect.poll(async () => (await log(branch)).rows.filter((row) => row.after?.state === "failed").length, { timeout: 30_000 }).toBe(1);
    expect((await branch.cli("wait", "--bot", writer.id, "--task", writer.activeTaskId, "--timeout", "30")).status).toBe("settled");

    const here = await log(head), there = await log(branch);
    const ids = [...new Set(here.rows.map((row) => String(row.after?.handoff)))];
    expect(ids.length).toBeGreaterThan(1);
    expect([...new Set(there.rows.map((row) => String(row.after?.handoff)))].sort()).toEqual([...ids].sort());
    const failed = String(there.rows.find((row) => row.after?.state === "failed")!.after!.handoff);
    for (const id of ids) {
      const state = id === failed ? "failed" : "done";
      const taken = here.rows.filter((row) => row.after?.handoff === id), sent = there.rows.filter((row) => row.after?.handoff === id);
      const worker = String(taken[0]!.after!.bot), workerName = worker === atlas.id ? "Atlas" : "Clerk";
      expect(taken).toMatchObject([["received", "started"], ["result-sent", state]].map(([direction, shown]) => ({
        target: { id: here.link.id, name: "Branch office" }, after: { direction, state: shown, bot: worker, botName: workerName, farBot: writer.id, farBotName: "Writer" } })));
      expect(sent).toMatchObject([["sent", "started"], ["result-received", state]].map(([direction, shown]) => ({
        target: { id: there.link.id, name: "Head office" }, after: { direction, state: shown, bot: writer.id, botName: "Writer", farBot: worker, farBotName: workerName } })));
      for (const [request, result] of [taken, sent]) {
        expect(Date.parse(request!.at)).toBeGreaterThanOrEqual(id === failed ? from : started);
        expect(Date.parse(result!.at)).toBeGreaterThanOrEqual(Date.parse(request!.at));
        expect(Date.parse(result!.at)).toBeLessThanOrEqual(Date.now());
      }
    }
  }, hostTimeout(90_000));

  it("ends on both sides when the inviting server removes the link, and its work threads and rows keep the server's name", async () => {
    const saved = await head.savedNames(atlas.id);
    const [mine] = await head.links();
    await head.api("DELETE", `/api/linked-servers/${mine!.id}`);
    expect(await head.links()).toEqual([]);
    await head.api("DELETE", `/api/linked-servers/${mine!.id}`, undefined, 404);
    await expect.poll(async () => (await branch.links())[0]?.state, { timeout: 30_000 }).toMatch(/^(ended|offline)$/u);
    expect((await head.call("POST", "/api/linked-servers/sync", { ack: 0, frames: [], wait: 0 }, { token })).status).toBe(401);
    expect((await branch.links())[0]!.bots).toEqual([]);
    expect(saved).toContain("Branch office");
    expect(await head.savedNames(atlas.id)).toEqual(saved);
    expect((await head.api("GET", "/api/admin-activity?what=linked-server")).peers).toMatchObject([{ id: mine!.id }]);
  }, hostTimeout(60_000));
});
