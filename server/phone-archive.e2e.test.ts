import { expect, it } from "vitest";

import { launchVerificationServer } from "../scripts/control-seira.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

it("offers archive only to a paired admin and sends both changes to another client", async () => {
  const fixture = await launchVerificationServer();
  const { url } = fixture.info;
  const streams: SseRecorder[] = [];
  const api = async (method: string, path: string, body?: unknown, token?: string) => {
    const response = await fetch(url + path, {
      method,
      headers: { origin: url, "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(response.ok, `${method} ${path}: ${response.status}`).toBe(true);
    return await response.json() as any;
  };
  const pair = async (scopes: string[]) => {
    const { code } = await api("POST", "/api/auth/pairing", { scopes, device: "phone" });
    const { token } = await api("POST", "/api/auth/pair", { code });
    expect(token).toBeTruthy();
    return token as string;
  };
  const connect = async (token?: string) => {
    const stream = await openSse(`${url}/api/events`, { origin: url, ...(token ? { authorization: `Bearer ${token}` } : {}) });
    streams.push(stream);
    return stream;
  };
  try {
    const admin = await pair(["admin", "client"]);
    const phone = await connect(admin);
    const reader = await connect(await pair(["client"]));
    const { bot } = await api("POST", "/api/bots", { name: "Archive probe" });
    const desktop = await connect();
    const hello = (stream: SseRecorder) => stream.until(frame => frame.kind === "hello");
    expect(await hello(phone)).toMatchObject({ botArchiveRestore: true, botChiefOfStaff: true, botDuplicate: true });
    for (const stream of [reader, desktop]) {
      const frame = await hello(stream);
      expect(frame).not.toHaveProperty("botArchiveRestore");
      expect(frame).not.toHaveProperty("botChiefOfStaff");
      expect(frame).not.toHaveProperty("botDuplicate");
    }
    const request = { retryKey: "duplicate-probe-0001" };
    const copy = await api("POST", `/api/bots/${bot.id}/duplicate`, request, admin);
    expect(copy.bot).toMatchObject({ name: "Archive probe copy" });
    await desktop.until(frame => frame.kind === "bot" && frame.bot.id === copy.bot.id);
    expect((await api("POST", `/api/bots/${bot.id}/duplicate`, request, admin)).bot.id).toBe(copy.bot.id);
    for (const hidden of [true, false]) {
      const saved = await api("PATCH", `/api/bots/${bot.id}`, { hidden }, admin);
      expect(saved.bot).toMatchObject({ id: bot.id, hidden });
      await desktop.until(frame => frame.kind === "bot" && frame.bot.id === bot.id && frame.bot.hidden === hidden);
      const refreshed = await api("GET", "/api/bots?messages=0", undefined, admin);
      expect(refreshed.bots).toContainEqual(expect.objectContaining({ id: bot.id, hidden }));
    }
  } finally {
    for (const stream of streams) stream.close();
    await fixture.close();
  }
}, 60_000);
