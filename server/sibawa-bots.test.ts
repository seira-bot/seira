import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

import type { McpServerSpec } from "./contracts.ts";
import { createSibawaRoster, pictureMark, SIBAWA_MCP_URL, smallPicture, withSibawaBot, type SibawaBot } from "./sibawa-bots.ts";

const { Resvg } = createRequire(import.meta.url)("@resvg/resvg-js") as typeof import("@resvg/resvg-js");
const render = (svg: string) => new Resvg(svg, { font: { loadSystemFonts: false } }).render();
/** 300 by 100: red, green and blue thirds. */
const THIRDS = render('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="100"><rect width="100" height="100" fill="#f00"/><rect x="100" width="100" height="100" fill="#0f0"/><rect x="200" width="100" height="100" fill="#00f"/></svg>').asPng();
const CENTER = { zoom: 1, x: 0.5, y: 0.5 };

const http = (url: string, headers: Record<string, string> = {}): McpServerSpec => ({ type: "http", url, headers });
const sibawa = http(SIBAWA_MCP_URL, { Authorization: "Bearer team" });
const photo = (id: string) => ({ avatarUrl: `/api/attachments/${id}.png`, avatarCrop: "circle" });

function pixel(png: Buffer, x: number, y: number): number[] {
  const shown = render(`<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><image width="96" height="96" href="data:image/png;base64,${png.toString("base64")}"/></svg>`);
  return [...shown.pixels.subarray((y * 96 + x) * 4, (y * 96 + x) * 4 + 4)];
}

describe("naming the calling bot", () => {
  it("names it on the Sibawa server only, over a header a person typed", () => {
    const other = http("https://mail.example/mcp", { Authorization: "Bearer mail" });
    const out = withSibawaBot({ todo: http(SIBAWA_MCP_URL, { Authorization: "Bearer team", "x-seira-bot": "typed" }), other, local: { command: "node", args: [], env: {} } as McpServerSpec }, { id: "b1", name: "Dira ✨" });
    expect(out.todo).toEqual(http(SIBAWA_MCP_URL, { Authorization: "Bearer team", "X-Seira-Bot": "b1", "X-Seira-Bot-Name": "Dira%20%E2%9C%A8" }));
    expect(out.other).toBe(other);
    expect(out.local).not.toHaveProperty("headers");
  });

  it.each(["https://mcp.sibawa.id.evil.example/mcp", "http://mcp.sibawa.id/mcp", "https://mcp.sibawa.id/other", "https://sibawa.id/mcp"])("says nothing to %s", (url) => {
    const spec = http(url);
    expect(withSibawaBot({ todo: spec }, { id: "b1", name: "Dira" }).todo).toBe(spec);
  });

  it("takes a name that is not well-formed text", () => {
    expect(withSibawaBot({ todo: sibawa }, { id: "b1", name: "Dira\ud83d" }).todo).toMatchObject({ headers: { "X-Seira-Bot-Name": "Dira%EF%BF%BD" } });
  });
});

describe("the small picture", () => {
  it("covers the square, at the middle the person chose", () => {
    const middle = smallPicture({ bytes: THIRDS, mime: "image/png" }, CENTER)!;
    expect(pixel(middle, 48, 48)).toEqual([0, 255, 0, 255]);
    const right = smallPicture({ bytes: THIRDS, mime: "image/png" }, { zoom: 2, x: 1, y: 0.5 })!;
    expect(pixel(right, 48, 48)).toEqual([0, 0, 255, 255]);
    expect(middle.byteLength).toBeLessThan(32 * 1024);
  });

  it("sends a small WebP as it is and leaves a large one or a damaged file out", () => {
    const webp = Buffer.from("RIFF0000WEBP");
    expect(smallPicture({ bytes: webp, mime: "image/webp" }, CENTER)).toBe(webp);
    expect(smallPicture({ bytes: Buffer.alloc(300 * 1024), mime: "image/webp" }, CENTER)).toBeNull();
    expect(smallPicture({ bytes: Buffer.from("no picture"), mime: "image/png" }, CENTER)).toBeNull();
  });

  it("has a mark that changes with the file and its framing, and none for a mascot", () => {
    const bot: SibawaBot = { id: "b1", name: "Dira", ...photo("a") };
    expect(pictureMark(bot)).toMatch(/^[0-9a-f]{32}$/);
    expect(pictureMark({ ...bot, avatarZoom: 2 })).not.toBe(pictureMark(bot));
    expect(pictureMark({ ...bot, ...photo("b") })).not.toBe(pictureMark(bot));
    expect(pictureMark({ ...bot, avatarCrop: "mascot" })).toBeNull();
    expect(pictureMark({ ...bot, avatarUrl: "/api/attachments/../secret.png" })).toBeNull();
  });
});

describe("the list of bots", () => {
  function setup(answer: (path: string) => Response | Promise<Response>) {
    const bots: SibawaBot[] = [{ id: "b1", name: "Dira", ...photo("a") }, { id: "b2", name: "Dian" }, { id: "b3", name: "Not given Sibawa" }, { id: "b4", name: "Hidden", hidden: true }];
    const calls: Array<{ path: string; body: Record<string, unknown>; init: RequestInit }> = [];
    const roster = createSibawaRoster({
      bots: () => bots,
      botMcp: (bot): Record<string, McpServerSpec> => (bot.id === "b3" ? {} : { todo: http(SIBAWA_MCP_URL) }),
      picture: () => ({ bytes: THIRDS, mime: "image/png" }),
      fetch: (async (url: string, init: RequestInit) => {
        const path = url.slice(SIBAWA_MCP_URL.length);
        calls.push({ path, init, body: JSON.parse(String(init.body)) as Record<string, unknown> });
        return answer(path);
      }) as typeof fetch,
    });
    const sync = async (spec = sibawa) => { roster.sync({ todo: spec, mail: http("https://mail.example/mcp") }); await roster.idle(); };
    return { bots, calls, sync };
  }
  const wants = (...ids: string[]) => (path: string) => Response.json(path === "/bot" ? { perlu_foto: ids } : { tersimpan: true });

  it("sends the bots that may use Sibawa and the pictures it asks for, once", async () => {
    const { bots, calls, sync } = setup(wants("b1", "unknown"));
    await sync();
    expect(calls.map(({ path }) => path)).toEqual(["/bot", "/bot/foto"]);
    expect(calls[0]!.body).toEqual({ bot: [{ id: "b1", nama: "Dira", foto: pictureMark(bots[0]!) }, { id: "b2", nama: "Dian", foto: null }] });
    expect(calls[0]!.init).toMatchObject({ method: "PUT", redirect: "error", headers: { Authorization: "Bearer team" } });
    expect(calls[1]!.body).toMatchObject({ id: "b1", sidik: pictureMark(bots[0]!) });
    expect(Buffer.from(String(calls[1]!.body.isi), "base64").subarray(1, 4).toString()).toBe("PNG");
    await sync();
    expect(calls).toHaveLength(2);
  });

  it("sends again after a bot changed or the connection was signed in again", async () => {
    const { bots, calls, sync } = setup(wants());
    await sync();
    bots[1]!.name = "Dian baru";
    await sync();
    await sync(http(SIBAWA_MCP_URL, { Authorization: "Bearer other" }));
    expect(calls).toHaveLength(3);
  });

  it("does not ask an older Sibawa again, and tries again after a passing failure", async () => {
    const old = setup(() => new Response(null, { status: 404 }));
    await old.sync(); await old.sync();
    expect(old.calls).toHaveLength(1);
    const busy = setup(() => new Response(null, { status: 429 }));
    await busy.sync(); await busy.sync();
    expect(busy.calls).toHaveLength(2);
  });

  it("never fails a turn", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const { calls, sync } = setup(() => Promise.reject(new Error("Bearer team offline")));
    await sync(); await sync();
    expect(calls).toHaveLength(2);
    expect(said.mock.calls.flat().join(" ")).not.toContain("Bearer");
    said.mockRestore();
  });
});
