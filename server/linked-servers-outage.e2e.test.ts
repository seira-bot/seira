// Two real servers linked over plain HTTP on this machine, with a proxy between them that can cut the connection or lose
// one message, and process kills on either side while a hand-off is in flight. Each case checks that the work ran the
// expected number of times, that the asking conversation got one result, and that both activity records stayed whole.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runControlSeira } from "../scripts/control-seira.ts";
import { decodeInvite, encodeInvite } from "./host/linked-servers-store.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { readJsonLines } from "./testing/json-lines.ts";
import { launchRestartableServer, type RestartableServer } from "./testing/restartable-server.ts";

type Json = Record<string, unknown>;
type Bot = { id: string; name: string; activeTaskId: string };
type Message = { kind?: string; role?: string; text?: string; roomRequest?: { phase?: string }; tool?: { output?: string } };
type LinkRow = { id: string; state: string; bots: Array<{ id: string }> };
type Entry = { action: string; after?: { direction?: string; state?: string } };
type Turn = { botId: string; system?: string; prompt?: unknown };
type Lose = "result-response" | "done-request";
type FrameBody = { frames?: Array<{ t?: string; frame?: { t?: string } }> };

/** The routes a server calls on its peer in these tests. The proxy asks for nothing else. */
const PEER_ROUTES = ["/api/linked-servers/accept", "/api/linked-servers/sync"];

/** Requests pass to `target` unchanged, except while `cut` holds or for the one message `loseOnce` names. */
async function faultProxy(target: string) {
  let down = false;
  let lose: Lose | undefined;
  const seen = { lost: 0, resultsDelivered: 0, doneForwarded: 0, unknown: [] as string[] };
  const parse = (text: string): FrameBody => { try { return JSON.parse(text) as FrameBody; } catch { return {}; } };
  const server: Server = createServer((req, res) => {
    void (async () => {
      if (down) return void req.socket.destroy();
      const route = PEER_ROUTES.find((known) => known === req.url);
      if (!route) throw new Error(`the proxy has no route ${req.url}`);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      const done = (parse(body.toString()).frames ?? []).filter((frame) => frame.t === "done").length;
      if (done && lose === "done-request") {
        lose = undefined;
        seen.lost += 1;
        return void req.socket.destroy();
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === "string" && !["host", "connection", "content-length", "accept-encoding"].includes(name)) headers.set(name, value);
      }
      headers.set("origin", target);
      const gone = new AbortController();
      res.on("close", () => gone.abort());
      const upstream = await fetch(`${target}${route}`, { method: req.method ?? "GET", headers, redirect: "manual", signal: gone.signal,
        ...(body.length ? { body } : {}) });
      const answer = Buffer.from(await upstream.arrayBuffer());
      seen.doneForwarded += done;
      const results = (parse(answer.toString()).frames ?? []).filter((entry) => entry.frame?.t === "result").length;
      if (down || res.destroyed) return void req.socket.destroy();
      if (results && lose === "result-response") {
        lose = undefined;
        seen.lost += 1;
        return void req.socket.destroy();
      }
      seen.resultsDelivered += results;
      const out: Record<string, string> = {};
      upstream.headers.forEach((value, name) => { if (!["content-length", "content-encoding", "transfer-encoding", "connection"].includes(name)) out[name] = value; });
      res.writeHead(upstream.status, { ...out, "content-length": String(answer.length) });
      res.end(answer);
    })().catch((error: Error) => {
      if (error.message.startsWith("the proxy has no route")) seen.unknown.push(error.message);
      req.socket.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    cut() { down = true; server.closeAllConnections(); },
    restore() { down = false; },
    loseOnce(what: Lose) { lose = what; },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function place(fixture: RestartableServer) {
  const { url, dataDir, planPath } = fixture;
  const plans: Record<string, unknown> = {};
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, { method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) });
    const answer = await response.json() as Json;
    expect(response.status, `${method} ${path}: ${JSON.stringify(answer)}`).toBe(200);
    return answer;
  };
  const links = async () => (await api("GET", "/api/linked-servers")).servers as LinkRow[];
  const cli = (...args: string[]) => runControlSeira([...args, "--url", url]) as Promise<Json>;
  return {
    server: fixture, dataDir, planPath, api, cli, links,
    plan(botId: string, plan: unknown) { plans[botId] = plan; writeFileSync(planPath, JSON.stringify(plans)); },
    turns: (botId: string) => (readJsonLines(`${planPath}.evidence.jsonl`) as Turn[]).filter((turn) => turn.botId === botId),
    linkState: async () => (await links())[0]?.state,
    async results(threadId: string) {
      const messages = (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as Message[];
      return messages.filter((message) => message.roomRequest?.phase === "result").map((message) => message.tool?.output ?? "");
    },
    /** This server's activity rows for hand-offs across the link, oldest first. */
    async rows() {
      const link = (await links())[0]!;
      const { entries } = await api("GET", `/api/admin-activity?what=linked-server&peer=${link.id}&limit=200`);
      return (entries as Entry[]).filter((entry) => entry.action === "linked-server.handoff").reverse()
        .map((entry) => `${entry.after?.direction}:${entry.after?.state}`);
    },
    async bot(name: string) {
      for (const starter of (await api("GET", "/api/bots?messages=0")).bots as Bot[]) {
        await api("PATCH", `/api/bots/${starter.id}/profile`, { name: "Fixture Starter" });
      }
      return (await cli("new-bot", "--name", name)).bot as Bot;
    },
  };
}
type Place = ReturnType<typeof place>;

interface Pair {
  head: Place;
  branch: Place;
  atlas: Bot;
  writer: Bot;
  proxy: Awaited<ReturnType<typeof faultProxy>>;
  /** Writer's conversation asks Atlas, on the other server, for a count. */
  ask(): Promise<void>;
  /** Waits for Writer's conversation to settle, then reads the results it was given. */
  settled(): Promise<string[]>;
  measure(step: string): Promise<void>;
}

/** `head` made the invite and does the work; `branch` joined through the proxy and asks for it. */
async function withPair(scenario: string, run: (pair: Pair) => Promise<void>): Promise<void> {
  const servers: RestartableServer[] = [];
  let proxy: Awaited<ReturnType<typeof faultProxy>> | undefined;
  try {
    servers.push(await launchRestartableServer({ scripted: true, env: { SEIRA_PUBLIC_URL: "https://head.example", SEIRA_TEST_LINKED_LOOPBACK: "1" } }));
    servers.push(await launchRestartableServer({ scripted: true, env: { SEIRA_TEST_LINKED_LOOPBACK: "1" } }));
    const head = place(servers[0]!), branch = place(servers[1]!);
    proxy = await faultProxy(servers[0]!.url);
    // A new bot's setup card costs one more engine call, which would take a reply scripted for its turns.
    for (const [side, computerName] of [[head, "Head office"], [branch, "Branch office"]] as const) {
      await side.api("PATCH", "/api/config", { computerName, features: { smartSetupChoices: false } });
    }
    const atlas = await head.bot("Atlas"), writer = await branch.bot("Writer");
    const invite = decodeInvite(String((await head.api("POST", "/api/linked-servers/invites")).invite));
    await branch.api("POST", "/api/linked-servers/join", { invite: encodeInvite({ ...invite!, origin: proxy.url }) });
    await expect.poll(() => head.linkState(), { timeout: 30_000 }).toBe("online");
    await head.api("PATCH", `/api/linked-servers/${(await head.links())[0]!.id}`, { exposed: [atlas.id] });
    await expect.poll(async () => (await branch.links())[0]?.bots.length, { timeout: 30_000 }).toBe(1);
    const address = (await branch.links())[0]!.bots[0]!.id;
    branch.plan(writer.id, { turns: [
      { steps: [{ tool: "coordinate_bots", arguments: { bot_ids: [address], request_key: "count", message: "Count this week's orders." } }], reply: "Asked Atlas." },
      { reply: "Writer has the count." },
      { reply: "Writer was resumed again." },
      { reply: "Writer was resumed a third time." },
    ] });
    const quiet = <T>(read: Promise<T>) => read.catch(() => "unreachable" as const);
    const node = (row: ReturnType<typeof readHandoffs>[number]) => ({ status: row.status, executions: row.executions, restarts: row.restarts, outcome: row.outcome });
    await run({
      head, branch, atlas, writer, proxy,
      async ask() {
        await branch.cli("send", "--bot", writer.id, "--task", writer.activeTaskId, "--text", "Ask Atlas for this week's order count.");
      },
      async settled() {
        await expect.poll(async () => (await branch.results(writer.activeTaskId)).length, { timeout: 100_000 }).toBeGreaterThan(0);
        await expect.poll(() => branch.turns(writer.id).length, { timeout: 60_000 }).toBeGreaterThanOrEqual(2);
        expect((await branch.cli("wait", "--bot", writer.id, "--task", writer.activeTaskId, "--timeout", "60")).status).toBe("settled");
        // A repeat of the result or of the work would follow within this time.
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        return branch.results(writer.activeTaskId);
      },
      async measure(step) {
        console.log(`LINK ${scenario} | ${step} | ${JSON.stringify({
          link: { head: await quiet(head.linkState()), branch: await quiet(branch.linkState()) },
          atlas: readHandoffs(head.dataDir).filter((row) => row.botId === atlas.id).map(node),
          branchRows: readHandoffs(branch.dataDir).map((row) => ({ bot: row.botId === writer.id ? "writer" : "remote", ...node(row) })),
          turns: { atlas: head.turns(atlas.id).length, writer: branch.turns(writer.id).length },
          results: await quiet(branch.results(writer.activeTaskId).then((results) => results.length)),
          activity: { head: await quiet(head.rows()), branch: await quiet(branch.rows()) },
          proxy: proxy!.seen,
        })}`);
      },
    });
    expect(proxy.seen.unknown).toEqual([]);
  } finally {
    await proxy?.close();
    await Promise.all(servers.map((server) => server.close()));
  }
}

const atlasRuns = (pair: Pair) => readHandoffs(pair.head.dataDir).filter((row) => row.botId === pair.atlas.id)
  .map((row) => ({ status: row.status, executions: row.executions, restarts: row.restarts }));
const ONE_RUN = [{ status: "completed", executions: 1, restarts: 0 }];
const HEAD_ROWS = ["received:started", "result-sent:done"];
const BRANCH_ROWS = ["sent:started", "result-received:done"];

/** Atlas's plan for a turn that stays open until `gateFile` exists, after it wrote `readyFile`. */
function heldAtlas(pair: Pair) {
  const readyFile = join(pair.head.dataDir, "atlas-ready"), gateFile = join(pair.head.dataDir, "atlas-go");
  return { readyFile, gateFile, turn: { reply: "Atlas counted 42 orders.", readyFile, gateFile } };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// The kills here rely on POSIX signals.
describe.skipIf(process.platform === "win32")("a hand-off to a linked server through an outage", () => {
  it("delivers work asked for while the connection was down, once", () => withPair("cut-before-taken", async (pair) => {
    const { head, branch, atlas, writer, proxy } = pair;
    head.plan(atlas.id, { turns: [{ reply: "Atlas counted 42 orders." }, { reply: "Atlas ran a second time." }] });
    proxy.cut();
    await expect.poll(() => branch.linkState(), { timeout: 30_000 }).toBe("offline");
    await expect.poll(() => head.linkState(), { timeout: 75_000 }).toBe("offline");
    await pair.ask();
    await expect.poll(() => branch.turns(writer.id).length, { timeout: 30_000 }).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await pair.measure("while cut");
    expect(atlasRuns(pair)).toEqual([]);
    expect(await branch.results(writer.activeTaskId)).toEqual([]);

    proxy.restore();
    const results = await pair.settled();
    await pair.measure("after restore");
    expect(results).toHaveLength(1);
    expect(results[0]).toContain("Atlas counted 42 orders.");
    expect(atlasRuns(pair)).toEqual(ONE_RUN);
    expect(branch.turns(writer.id)).toHaveLength(2);
    expect(await head.rows()).toEqual(HEAD_ROWS);
    expect(await branch.rows()).toEqual(BRANCH_ROWS);
    expect([await head.linkState(), await branch.linkState()]).toEqual(["online", "online"]);
  }), hostTimeout(300_000));

  it("runs work again once after the working server is killed during it, and returns one result", () => withPair("worker-killed", async (pair) => {
    const { head, branch, atlas, writer } = pair;
    const held = heldAtlas(pair);
    head.plan(atlas.id, {
      turns: [held.turn, { reply: "Atlas ran a second time." }],
      byPrompt: [{ promptIncludes: "Seira restarted while your previous turn", plan: { reply: "Atlas counted 42 orders after the restart." } }],
    });
    await pair.ask();
    await expect.poll(() => existsSync(held.readyFile), { timeout: 30_000 }).toBe(true);
    const engine = Number(readFileSync(join(`${head.planPath}.reserved`, `${encodeURIComponent(atlas.id)}.turn-0`), "utf8"));
    await head.server.kill();
    try { process.kill(engine, "SIGKILL"); } catch { /* it followed the server down already */ }
    await expect.poll(() => alive(engine), { timeout: 10_000 }).toBe(false);
    await expect.poll(() => branch.linkState(), { timeout: 30_000 }).toBe("offline");
    await pair.measure("worker down");

    await head.server.start();
    const results = await pair.settled();
    await expect.poll(() => head.linkState(), { timeout: 90_000 }).toBe("online");
    await pair.measure("after restart");
    expect(results).toHaveLength(1);
    expect(results[0]).toContain("after the restart");
    expect(atlasRuns(pair)).toEqual([{ status: "completed", executions: 2, restarts: 1 }]);
    expect(branch.turns(writer.id)).toHaveLength(2);
    expect(await head.rows()).toEqual(HEAD_ROWS);
    expect(await branch.rows()).toEqual(BRANCH_ROWS);
    expect(await branch.linkState()).toBe("online");
  }), hostTimeout(300_000));

  it("gets one result, from one run, after the asking server is killed while it waits", () => withPair("requester-killed", async (pair) => {
    const { head, branch, atlas, writer } = pair;
    const held = heldAtlas(pair);
    head.plan(atlas.id, { turns: [held.turn, { reply: "Atlas ran a second time." }] });
    await pair.ask();
    await expect.poll(() => existsSync(held.readyFile), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => readHandoffs(branch.dataDir).find((row) => row.botId === writer.id)?.status, { timeout: 30_000 }).toBe("waiting");
    await expect.poll(() => branch.turns(writer.id).length, { timeout: 30_000 }).toBe(1);
    await branch.server.kill();
    writeFileSync(held.gateFile, "go");
    await expect.poll(() => atlasRuns(pair)[0]?.status, { timeout: 30_000 }).toBe("completed");
    await expect.poll(() => head.linkState(), { timeout: 75_000 }).toBe("offline");

    await branch.server.start();
    const results = await pair.settled();
    await expect.poll(() => head.linkState(), { timeout: 90_000 }).toBe("online");
    await pair.measure("after restart");
    // Reported, not asserted: how this server describes its own restart in its record and to the resumed bot.
    const told = branch.turns(writer.id).slice(1).map((turn) => `${turn.system}\n${JSON.stringify(turn.prompt)}`.includes("A restart cut these teammates' turns"));
    console.log(`LINK requester-killed | observed | ${JSON.stringify({ sentRows: (await branch.rows()).filter((row) => row === "sent:started").length, toldTeammateWasCut: told })}`);
    expect(results).toHaveLength(1);
    expect(results[0]).toContain("Atlas counted 42 orders.");
    expect(atlasRuns(pair)).toEqual(ONE_RUN);
    expect(branch.turns(writer.id)).toHaveLength(2);
    expect(await head.rows()).toEqual(HEAD_ROWS);
    expect((await branch.rows()).filter((row) => row === "result-received:done")).toHaveLength(1);
    expect(await branch.linkState()).toBe("online");
  }), hostTimeout(300_000));

  for (const [what, title] of [["result-response", "the message that carries the result"], ["done-request", "the receipt for the result"]] as const) {
    it(`gets one result when the connection drops ${title}`, () => withPair(`lost-${what}`, async (pair) => {
      const { head, branch, atlas, writer, proxy } = pair;
      head.plan(atlas.id, { turns: [{ reply: "Atlas counted 42 orders." }, { reply: "Atlas ran a second time." }] });
      proxy.loseOnce(what);
      await pair.ask();
      const results = await pair.settled();
      await expect.poll(() => proxy.seen.lost, { timeout: 30_000 }).toBe(1);
      // The result crosses again only when the receipt was lost; a lost result crosses for the first time then.
      await expect.poll(() => proxy.seen.resultsDelivered, { timeout: 90_000 }).toBeGreaterThanOrEqual(what === "done-request" ? 2 : 1);
      await expect.poll(() => proxy.seen.doneForwarded, { timeout: 90_000 }).toBeGreaterThanOrEqual(1);
      await expect.poll(() => branch.linkState(), { timeout: 90_000 }).toBe("online");
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      await pair.measure("after the loss");
      expect(results).toHaveLength(1);
      expect(await branch.results(writer.activeTaskId)).toHaveLength(1);
      expect(atlasRuns(pair)).toEqual(ONE_RUN);
      expect(branch.turns(writer.id)).toHaveLength(2);
      expect(await head.rows()).toEqual(HEAD_ROWS);
      expect(await branch.rows()).toEqual(BRANCH_ROWS);
      expect(await head.linkState()).toBe("online");
    }), hostTimeout(300_000));
  }
});
