import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, type AppConfig } from "../config.ts";
import { json, readBody } from "../harness/http.ts";
import { isNativeSkillEnabled } from "../native-skill-choices.ts";
import type { RequestAuth } from "../request-auth.ts";
import { installLibrarySkill, readLibrarySkillFile, setLibrarySkillEveryBot } from "../skill-library.ts";
import type { Store } from "../store.ts";
import { installSkill, listSkills, resolveBotSkills } from "../skills.ts";
import { fakeGitHub } from "../testing/fake-github.ts";
import { workspaceDir } from "../workspace.ts";
import { createBotSkillsRoutes, type BotSkillsRouteDeps } from "./bot-skills.ts";
import { dispatchRoutes } from "./table.ts";

const SKILL = "---\nname: pdf-forms\ndescription: Fills PDF forms.\n---\n\n# PDF forms\nRead references/fields.md, then run scripts/fill.py.\n";

const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serve(
  botId: string,
  {
    listManualSkillCommands = () => [],
    onSkillsChanged,
    auth = { kind: "loopback", scopes: ["admin"] },
  }: Partial<Pick<BotSkillsRouteDeps, "listManualSkillCommands" | "onSkillsChanged">> & { auth?: RequestAuth } = {},
) {
  const store = {
    bot: (id: string) => (id === botId ? { id, threadId: "main" } : undefined),
    taskByThread: (id: string, threadId: string) => id === botId && threadId === "project" ? { threadId } : undefined,
    bots: [],
  } as unknown as Store;
  const routes = [createBotSkillsRoutes({
    store,
    cfg: {} as AppConfig,
    listBotSkills: () => [],
    listManualSkillCommands,
    onSkillsChanged,
    readBotSkillFile: () => null,
    stagedSkillListing: (staged) => staged,
  })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) json(res, 404, {});
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("manual skill commands", () => {
  it("projects only the requested thread's command metadata, never reserved names or source files", async () => {
    const base = await serve("writer", { listManualSkillCommands: (_bot, threadId) => [
      { name: "summarize", description: threadId === "main" ? "A short summary" : "Project brief", file: "SKILL.md" },
      { name: "goal", description: "Reserved" },
      { name: "bad/name", description: "Not a command" },
    ] });
    const url = `${base}/api/bots/writer/skills?view=commands`;
    const main = await fetch(`${url}&threadId=main`);
    expect(await main.json()).toEqual({ commands: [{ name: "summarize", description: "A short summary" }] });
    const project = await fetch(`${url}&threadId=project&instanceId=other&mode=model&cwd=elsewhere`);
    expect(project.headers.get("cache-control")).toContain("no-store");
    expect(await project.json()).toEqual({ commands: [{ name: "summarize", description: "Project brief" }] });
  });

  it("does not substitute the main project for an absent, foreign or removed thread", async () => {
    const base = await serve("writer", { listManualSkillCommands: () => [{ name: "private", description: "Private notes" }] });
    for (const query of ["", "&threadId=", "&threadId=unknown"]) {
      const response = await fetch(`${base}/api/bots/writer/skills?view=commands${query}`);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "no such conversation" });
    }
  });

  it.each([
    { kind: "loopback", trust: "service", scopes: ["client"] },
    { kind: "session", scopes: ["client"] },
  ])("withholds commands from a non-owner $kind caller", async (auth) => {
    const base = await serve("writer", { auth: auth as RequestAuth, listManualSkillCommands: () => [{ name: "private", description: "Private notes" }] });
    const response = await fetch(`${base}/api/bots/writer/skills?view=commands&threadId=main`);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
  });
});

describe("importing a skill from GitHub into a bot", () => {
  it("stores the whole folder with its origin and says what arrived and what was left out", async () => {
    const botId = `route-bot-${Math.random().toString(36).slice(2, 10)}`;
    const changes: boolean[] = [];
    const base = await serve(botId, { onSkillsChanged(id) {
      changes.push(...listSkills(id).map((skill) => skill.enabled));
    } });
    const github = fakeGitHub({ "acme/skills": {
      "skills/pdf-forms/SKILL.md": SKILL,
      "skills/pdf-forms/references/fields.md": "# Fields\n",
      "skills/pdf-forms/scripts/fill.py": { content: "print('fill')\n", executable: true },
      "skills/pdf-forms/assets/form.pdf": Buffer.from("%PDF-1.7\n\u0000ÿ"),
      "skills/pdf-forms/shortcut.md": { link: "references/fields.md" },
    } }, { passThrough: fetch });
    vi.stubGlobal("fetch", github.fetch);

    const response = await fetch(`${base}/api/bots/${botId}/skills`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "https://github.com/acme/skills/tree/main/skills/pdf-forms" }),
    });
    expect(response.status).toBe(201);
    const body = await response.json() as { imported: unknown; installed: unknown };
    const commit = github.commitOf("acme/skills");
    expect(body.imported).toEqual([
      { name: "pdf-forms", files: 4, scripts: 1, skipped: [{ path: "shortcut.md", reason: "link" }], skippedCount: 1 },
    ]);
    expect(body.installed).toEqual([expect.objectContaining({
      name: "pdf-forms",
      enabled: false,
      files: ["assets/form.pdf", "references/fields.md", "scripts/fill.py"],
      github: { owner: "acme", repo: "skills", ref: "main", commit, path: "skills/pdf-forms" },
    })]);
    const folder = join(workspaceDir(botId), "skills", "pdf-forms");
    expect(readFileSync(join(folder, "references", "fields.md"), "utf8")).toBe("# Fields\n");
    expect(readFileSync(join(folder, "assets", "form.pdf"))).toEqual(Buffer.from("%PDF-1.7\n\u0000ÿ"));
    expect(existsSync(join(folder, "shortcut.md"))).toBe(false);
    expect(changes).toEqual([false]);

    const patch = (name: string) => fetch(`${base}/api/bots/${botId}/skills/${name}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: true }),
    });
    expect((await patch("missing")).status).toBe(404);
    expect((await patch("pdf-forms")).status).toBe(200);
    expect(changes).toEqual([false, true]);
  });
});

const learned = (name: string) => `---\nname: ${name}\ndescription: A skill.\n---\n\n# ${name}\n\nSteps.\n`;

describe("removing a skill from one bot", () => {
  it("deletes a bot-owned skill, unassigns a shared one from that bot only, and refuses an imported one", async () => {
    const owned = `owned-${Math.random().toString(36).slice(2, 8)}`;
    const shared = `shared-${Math.random().toString(36).slice(2, 8)}`;
    const brought = `brought-${Math.random().toString(36).slice(2, 8)}`;
    const first = `bot-${Math.random().toString(36).slice(2, 8)}`;
    const second = `bot-${Math.random().toString(36).slice(2, 8)}`;
    const third = `bot-${Math.random().toString(36).slice(2, 8)}`;
    const bots = new Map([
      [first, { id: first, name: "First", assignedSkills: [shared] as string[] | undefined }],
      [second, { id: second, name: "Second", assignedSkills: [shared] as string[] | undefined }],
      [third, { id: third, name: "Third" }],
    ]);
    const text = learned(shared);
    expect(installSkill(first, "private:test", [{ path: "SKILL.md", content: learned(owned) }])).toMatchObject({ name: owned });
    expect(installLibrarySkill({ name: shared, instructions: text, source: "lib", reviewState: "approved" })).toMatchObject({ name: shared });
    expect(setLibrarySkillEveryBot(shared, true)).toMatchObject({ everyBot: true });
    const store = {
      bot: (id: string) => bots.get(id),
      get bots() { return [...bots.values()]; },
      patchBot(id: string, patch: { assignedSkills?: string[] }) {
        const bot = bots.get(id);
        if (!bot) return null;
        Object.assign(bot, patch);
        return bot;
      },
    } as unknown as Store;
    const changes: { id: string; owned: boolean; shared: boolean; native: boolean }[] = [];
    const routes = [createBotSkillsRoutes({
      store,
      cfg: { features: { skillsLibrary: true } } as AppConfig,
      onSkillsChanged(id) {
        const visible = resolveBotSkills(id, store.bot(id)?.assignedSkills ?? []).map((skill) => skill.name);
        changes.push({ id, owned: visible.includes(owned), shared: visible.includes(shared), native: isNativeSkillEnabled(id, "engine-notes") });
      },
      listBotSkills: () => [
        { name: brought, origin: "imported" },
        { name: "engine-notes", origin: "native" },
      ] as never,
      listManualSkillCommands: () => [],
      readBotSkillFile: () => null,
      stagedSkillListing: (staged) => staged,
    })];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const auth = { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth;
      if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) json(res, 404, {});
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = async (method: string, path: string) => {
      const response = await fetch(`${base}${path}`, { method });
      return { status: response.status, body: await response.json() as { error?: string; skills?: Array<{ name: string }> } };
    };

    expect((await call("DELETE", `/api/bots/${first}/skills/${owned}`)).status).toBe(200);
    expect(listSkills(first).map((skill) => skill.name)).not.toContain(owned);

    expect((await call("DELETE", `/api/bots/${first}/skills/${shared}`)).status).toBe(200);
    expect(bots.get(first)!.assignedSkills).toEqual([]);
    expect(bots.get(second)!.assignedSkills).toEqual([shared]);
    expect(readLibrarySkillFile(shared)).toBe(text);
    expect(resolveBotSkills(first, []).map((skill) => skill.name)).not.toContain(shared);
    expect(resolveBotSkills(second, [shared]).map((skill) => skill.name)).toContain(shared);
    expect(resolveBotSkills(third, []).map((skill) => skill.name)).toContain(shared);
    expect((await call("GET", `/api/bots/${first}/skills`)).body.skills?.map((skill) => skill.name)).not.toContain(shared);

    const refused = await call("DELETE", `/api/bots/${first}/skills/${brought}`);
    expect(refused.status).toBe(404);
    expect(refused.body.error).toMatch(/can't be removed from one bot/);
    const native = await call("DELETE", `/api/bots/${first}/skills/engine-notes`);
    expect(native.status).toBe(404);
    expect(native.body.error).toMatch(/can't be removed here/);
    expect((await call("DELETE", `/api/bots/${first}/skills/missing-skill`)).status).toBe(404);

    const put = await fetch(`${base}/api/bots/${first}/skills-library`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ skills: [shared] }),
    });
    expect(put.status).toBe(200);
    const cleared = await fetch(`${base}/api/bots/${first}/skills-library`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ skills: [] }),
    });
    expect(cleared.status).toBe(200);
    expect(resolveBotSkills(first, []).map((skill) => skill.name)).toContain(shared);
    const disable = await fetch(`${base}/api/bots/${first}/skills/engine-notes`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
    });
    expect(disable.status).toBe(200);
    expect(changes).toEqual([
      { id: first, owned: false, shared: true, native: true },
      { id: first, owned: false, shared: false, native: true },
      { id: first, owned: false, shared: true, native: true },
      { id: first, owned: false, shared: true, native: true },
      { id: first, owned: false, shared: true, native: false },
    ]);
  });

  async function twinFixture(botId: string, name: string) {
    const bot = { id: botId, name: "Twin", assignedSkills: [name] as string[] | undefined };
    expect(installSkill(botId, "private:test", [{ path: "SKILL.md", content: learned(name) }])).toMatchObject({ name });
    expect(installLibrarySkill({ name, instructions: learned(name), source: "lib", reviewState: "approved" })).toMatchObject({ name });
    const store = {
      bot: (id: string) => (id === botId ? bot : undefined),
      get bots() { return [bot]; },
      patchBot(_id: string, patch: { assignedSkills?: string[] }) { return Object.assign(bot, patch); },
    } as unknown as Store;
    const routes = [createBotSkillsRoutes({
      store,
      cfg: { features: { skillsLibrary: true } } as AppConfig,
      listBotSkills: () => [],
      listManualSkillCommands: () => [],
      readBotSkillFile: () => null,
      stagedSkillListing: (staged) => staged,
    })];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const auth = { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth;
      if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) json(res, 404, {});
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const remove = async () => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/bots/${botId}/skills/${name}`, { method: "DELETE" });
      return { status: response.status, error: (await response.json() as { error?: string }).error };
    };
    return { bot, remove };
  }

  it("refuses a private skill it cannot remove instead of unassigning the shared skill of the same name", async () => {
    const { bot, remove } = await twinFixture("route-twin-unsafe-root", "twin-unsafe-root");
    const skillsRoot = join(workspaceDir(bot.id), "skills");
    renameSync(skillsRoot, `${skillsRoot}-real`);
    symlinkSync(`${skillsRoot}-real`, skillsRoot, process.platform === "win32" ? "junction" : "dir");

    expect(await remove()).toMatchObject({ status: 409, error: expect.stringMatching(/refusing to remove/) });
    expect(bot.assignedSkills).toEqual(["twin-unsafe-root"]);
    expect(listSkills(bot.id).map((skill) => skill.name)).toContain("twin-unsafe-root");
  });
});

describe("a bot's opt-outs from every-bot skills", () => {
  const optOutFile = (botId: string) => join(DATA_DIR, "skill-state", botId, "library-opt-out.json");

  it("keeps every-bot skills on for a bot whose opt-out list is damaged or can't be read", () => {
    const shared = "everyone-opt-out-check";
    expect(installLibrarySkill({ name: shared, instructions: learned(shared), source: "lib", reviewState: "approved" })).toMatchObject({ name: shared });
    expect(setLibrarySkillEveryBot(shared, true)).toMatchObject({ everyBot: true });
    mkdirSync(dirname(optOutFile("opt-out-damaged")), { recursive: true });
    writeFileSync(optOutFile("opt-out-damaged"), "[\"half-written");

    expect(resolveBotSkills("opt-out-none", []).map((skill) => skill.name)).toContain(shared);
    expect(resolveBotSkills("opt-out-damaged", []).map((skill) => skill.name)).toContain(shared);
    expect(resolveBotSkills("opt-out-damaged", [shared]).map((skill) => skill.name)).toContain(shared);

    if (process.platform === "win32" || process.getuid?.() === 0) return;
    mkdirSync(dirname(optOutFile("opt-out-unreadable")), { recursive: true });
    writeFileSync(optOutFile("opt-out-unreadable"), "[]");
    chmodSync(dirname(optOutFile("opt-out-unreadable")), 0o000);
    try {
      expect(resolveBotSkills("opt-out-unreadable", []).map((skill) => skill.name)).toContain(shared);
    } finally {
      chmodSync(dirname(optOutFile("opt-out-unreadable")), 0o700);
    }
  });
});
