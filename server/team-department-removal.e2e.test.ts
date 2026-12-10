import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlSeira } from "../scripts/control-seira.ts";
import { removeTempDir } from "./testing/cleanup.ts";

it("a Chief removes only an empty department through the real request path, and the result is saved with the removal", async () => {
  const gates = mkdtempSync(join(tmpdir(), "seira-department-removal-gates-"));
  const gate = join(gates, "finish");
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate });
  const api = async (method: string, path: string, body?: unknown, expected = 200, token?: string) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", origin: fixture.info.url, ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json() as any;
    expect(response.status, JSON.stringify(result)).toBe(expected); return result;
  };
  try {
    const catalog = (await api("GET", "/api/instances")).instances;
    const claude = catalog.find((item: any) => item.instanceId === "claude");
    const selection = { instanceId: "claude", model: claude.models.default };
    const chief = (await api("POST", "/api/bots", { name: "Clive", title: "Chief of Staff", section: "Operations", modelSelection: selection }, 201)).bot;
    await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, approvalMode: "ask" });
    const bots = async () => (await api("GET", "/api/bots")).bots as any[];
    const start = async (text: string) => {
      if (existsSync(gate)) unlinkSync(gate);
      await runControlSeira(["send", "--bot", chief.id, "--task", chief.threadId, "--text", text, "--url", fixture.info.url]);
      await expect.poll(() => existsSync(fixture.fixtureDumpPath) && JSON.stringify(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")).prompt).includes(text), { timeout: 15_000 }).toBe(true);
      return JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")).mcpConfig.mcpServers.agents.env.SEIRA_COMMS_TOKEN as string;
    };
    const finish = async () => {
      writeFileSync(gate, "finish");
      await expect.poll(async () => !(await bots()).find((bot) => bot.id === chief.id).busy, { timeout: 20_000 }).toBe(true);
    };
    const specialist = (name: string, section: string) => ({ action: "create", key: name, fields: { name, title: "Specialist", soul: "Finish the assigned work.", section, modelSelection: selection } });

    let token = await start("Set up the Temp and Keep departments.");
    await api("POST", "/api/internal/team-setup-requests", { plan: { reason: "Two departments", newTeams: ["Temp", "Keep"], operations: [specialist("Mira", "Temp"), specialist("Quill", "Keep")] } }, 201, token);
    const mira = (await bots()).find((bot) => bot.name === "Mira");
    const remove = (department: string, expected: number) => api("POST", "/api/internal/bot-deletion-requests", { department, reason: "The owner asked for it" }, expected, token);

    expect(JSON.stringify(await remove("Temp", 409))).toContain("still has bots");
    expect(await api("GET", "/api/sidebar-sections")).toMatchObject({ sections: expect.arrayContaining(["Temp", "Keep"]) });

    await api("PUT", "/api/sidebar-sections?section=Keep", { addBotIds: [mira.id], removeBotIds: [] });
    const room = (await api("POST", "/api/groups", { name: "Temp room", memberIds: [chief.id], section: "Temp" }, 201)).group;
    expect(JSON.stringify(await remove("Temp", 409))).toContain("group chats");

    await api("DELETE", `/api/groups/${room.id}`);
    const removed = await remove("Temp", 201);
    expect(removed).toMatchObject({ state: "applied", applied: true, result: { removedTeam: "Temp", bots: [] } });
    const after = await api("GET", "/api/sidebar-sections");
    expect(after.sections).not.toContain("Temp");
    expect(after.sections).toContain("Keep");
    const saved = await bots();
    expect(saved.find((bot) => bot.id === mira.id)).toMatchObject({ section: "Keep" });
    expect(saved.find((bot) => bot.name === "Quill")).toMatchObject({ section: "Keep" });
    const clive = saved.find((bot) => bot.id === chief.id);
    expect(clive.managedSections).not.toContain("Temp");
    expect(clive.managedSections).toContain("Keep");
    expect(clive.messages.find((message: any) => message.card?.requestId === removed.requestId).card)
      .toMatchObject({ autoApplied: true, answered: "allow", options: [], tool: "delete_department", teamSetupRequest: { result: { removedTeam: "Temp" } } });

    expect(JSON.stringify(await remove("Temp", 404))).toContain("no longer exists");
    await finish();
    expect(readFileSync(fixture.info.logPath, "utf8")).not.toMatch(/ReferenceError|change listener threw/);
  } finally {
    await fixture.close(); await removeTempDir(gates);
  }
}, 150_000);
