import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-seira.ts";
import type { KnowledgeTurn } from "../shared/knowledge-activity.ts";
import type { WireBot } from "../shared/wire.ts";
import { createKnowledgeActivity } from "./knowledge-activity.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

it("projects a real turn only on an authorized pull, including after a skill is disabled and a client resumes its stream", async () => {
  const fixture = await launchVerificationServer();
  const { url, dataDir } = fixture.info;
  const streams: SseRecorder[] = [];
  const api = async <T>(path: string, method = "GET", body?: unknown, token?: string) => {
    const result = await fetch(url + path, {
      method, headers: { origin: url, "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(result.ok, `${method} ${path}: ${result.status}`).toBe(true);
    return await result.json() as T;
  };
  const pair = async (label: string, scopes: string[]) => {
    const { code } = await api<{ code: string }>("/api/auth/pairing", "POST", { label, scopes });
    return (await api<{ token: string }>("/api/auth/pair", "POST", { code, label })).token;
  };
  const connect = async (token: string, since?: string) => {
    const stream = await openSse(`${url}/api/events${since ? `?since=${encodeURIComponent(since)}` : ""}`, { origin: url, authorization: `Bearer ${token}` });
    streams.push(stream);
    return stream;
  };
  try {
    const owner = await pair("Owner", ["admin", "client"]);
    const reader = await pair("Viewer", ["client"]);
    const { bot } = await api<{ bot: WireBot }>("/api/bots", "POST", { name: "Scout" });
    const root = `/api/bots/${bot.id}`;
    const name = "meeting-notes";
    const description = "Prepare notes for a meeting.";
    const text = `---\nname: ${name}\ndescription: ${description}\n---\n\nFollow these instructions: BODY_ONLY_MARKER.\n`;
    await api(`${root}/skill-template`, "POST", { name, description, source: "template", text, enabled: true });
    const ownerStream = await connect(owner);
    const readerStream = await connect(reader);
    const readerCursor = (await readerStream.until((frame) => frame.kind === "hello")).cursor;
    const ownerCursor = (await ownerStream.until((frame) => frame.kind === "hello")).cursor;
    await api(`${root}/messages`, "POST", { threadId: bot.threadId, sendId: "context-fixture-000001", text: `/${name} Prepare an agenda.` }, owner);
    const settled = (frame: { kind: string; event?: { type: string; threadId: string } }) =>
      frame.kind === "runtime" && frame.event?.type === "turn.completed" && frame.event.threadId === bot.threadId;
    const { event } = await ownerStream.until(settled);
    const inspect = `${root}/activity?context=1&threadId=${bot.threadId}`;
    const activity = () => api<{ context: KnowledgeTurn[] }>(inspect, "GET", undefined, owner);
    const first = await activity();
    expect(first.context).toEqual([{
      at: expect.any(String), turnId: event.turnId, threadId: bot.threadId,
      skills: [{ name, source: "private", selection: "command", status: "delivered" }],
    }]);
    expect(JSON.stringify(first)).not.toContain("BODY_ONLY_MARKER");
    expect(await api(`${root}/activity`)).not.toHaveProperty("context");
    const denied = await fetch(url + inspect, { headers: { origin: url, authorization: `Bearer ${reader}` } });
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain(name);

    createKnowledgeActivity(dataDir).record({
      botId: bot.id, threadId: bot.threadId, turnId: first.context[0]!.turnId,
      name: "forbidden-marker", source: "private", id: "forbidden-identity", revision: "unavailable-revision",
      status: "read", selection: "automatic",
    });
    expect((await activity()).context).toEqual(first.context);
    const beforeRevocation = new Set(ownerStream.frames);
    await api(`${root}/skills/${name}`, "PATCH", { enabled: false });
    await ownerStream.until((frame) => !beforeRevocation.has(frame) && frame.kind === "bot" && frame.bot.id === bot.id);
    expect((await activity()).context).toEqual([]);
    const changed = (frame: { kind: string; bot?: { id: string; name: string } }) =>
      frame.kind === "bot" && frame.bot?.id === bot.id && frame.bot.name === "Updated";
    await api(root, "PATCH", { name: "Updated" });
    await Promise.all([ownerStream.until(changed), readerStream.until(changed)]);
    for (const [token, cursor] of [[reader, readerCursor], [owner, ownerCursor]] as const) {
      const replay = await connect(token, cursor);
      expect((await replay.until((frame) => frame.kind === "hello")).resumed).toBe(true);
      await replay.until(changed);
    }
    for (const stream of streams) {
      expect(JSON.stringify(stream.frames)).not.toMatch(/BODY_ONLY_MARKER|forbidden-marker|forbidden-identity|unavailable-revision|"selection":"command"/);
    }
    expect((await activity()).context).toEqual([]);
  } finally {
    for (const stream of streams) stream.close();
    await fixture.close();
  }
}, 60_000);
