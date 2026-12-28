import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ToolScope } from "../shared/tool-scope.ts";
import type { AppConfig } from "./config.ts";
import { createSkillsLibraryHost } from "./host/skills-library.ts";
import { knowledgeIndex, knowledgePage, knowledgeResources, knowledgeTurn, productContext, readKnowledge, skillFinder } from "./knowledge.ts";
import { applyStagedSkillWrite, INDEX_MAX_BYTES, INDEX_MAX_SKILLS, setSkillEnabled, stageSkillWrite } from "./skills.ts";
import type { BotRecord, Store } from "./store.ts";

const name = "agenda";
const skillMd = `---\nname: ${name}\ndescription: Summarize decisions from this week's meeting.\n---\n\nUse references/format.md for the summary.\n`;
const engine = { instanceId: "test", driverKind: "openai-compat", model: "test" };

function fixture() {
  const bot: BotRecord = { id: randomUUID(), name: "Writer", threadId: randomUUID(), modelSelection: engine, title: "", description: "", notifications: true,
    resumeCursors: {}, color: "blue", unread: false, createdAt: 1 };
  const host = createSkillsLibraryHost({ store: { bot: () => bot, messagesFor: () => [], taskByThread: () => undefined } as unknown as Store,
    cfg: {} as AppConfig, appendSkillRequestCard: () => ({ requestId: "", summary: "" }) });
  const turn = knowledgeTurn(engine, {}, undefined, true, false);
  function install(action: "create" | "update", reference: string) {
    const staged = stageSkillWrite(bot.id, { action, source: "learn:conversation", files: [
      { path: "SKILL.md", content: skillMd }, { path: "references/format.md", content: reference },
    ], ...(action === "update" ? { targetName: name } : {}) });
    if ("error" in staged) throw new Error(staged.error);
    expect(applyStagedSkillWrite(bot.id, staged.id, { expectedSha256: staged.sha256 })).not.toHaveProperty("error");
  }
  install("create", "First reviewed format.");
  const grants = (threadId = bot.threadId) => knowledgeResources(host, bot, threadId, turn, []);
  return { grants, host, bot, install };
}

describe("knowledge grants", () => {
  it("registers reviewed references only, invalidates both handles on a reference-only change and excludes disabled skills", () => {
    const { grants, install, bot } = fixture();
    const uri = String(grants().listing(false, true).find((row) => row.name === name)?.uri);
    const main = grants().read(uri);
    expect(main?.text).toContain(skillMd);
    const ref = main!.text.match(/references\/format\.md: (skill:\/\/\S+)/)?.[1];
    expect(grants().read(ref!)?.text).toBe("First reviewed format.");
    for (const suffix of ["/../SKILL.md", "/references/format.md", "/%2e%2e", "/.env", "?path=SKILL.md"]) expect(grants().read(uri + suffix)).toBeUndefined();
    expect(grants(randomUUID()).read(uri)).toBeUndefined();
    install("update", "New reviewed format.");
    expect(grants().read(ref!)).toBeUndefined();
    expect(grants().read(uri)).toBeUndefined();
    const replacement = String(grants().listing(false, true).find((row) => row.name === name)?.uri);
    expect(grants().read(replacement)?.text).toContain(skillMd);
    setSkillEnabled(bot.id, name, false);
    expect(grants().read(replacement)).toBeUndefined();
    expect(grants().listing(false, true).some((row) => row.name === name)).toBe(false);
  });

  it("reads skills, help and product pages only for a turn that may read, though seira_read is there to find skills", () => {
    const { grants, bot } = fixture();
    const skill = String(grants().listing(false, true).find((row) => row.name === name)?.uri);
    const read = (uri: string, scope?: ToolScope) =>
      readKnowledge({ uri }, "turn", productContext(knowledgeTurn(engine, {}, scope, true, false), bot, false), grants, () => {});
    for (const uri of [skill, "help://settings", "seira://features"]) {
      for (const scope of [undefined, { deny: ["mcp:agents:skills_list"] }, { allow: ["mcp:agents:seira_read"] }]) expect(read(uri, scope)?.text, uri).toBeTruthy();
      for (const scope of [{ deny: ["mcp:agents:seira_read"] }, { allow: ["mcp:agents:skills_list"] }]) expect(read(uri, scope), uri).toBeUndefined();
    }
    const found = grants().listing(false, false);
    expect(found).toContainEqual(expect.objectContaining({ name, enabled: true }));
    expect(JSON.stringify(found)).not.toContain("skill://");
  });

  it("asks a person about colliding sources instead of choosing a body or reporting use", () => {
    const { bot, host } = fixture();
    const built = { directory: "agenda", instructions: "unrequested", manifest: { id: name, name, description: "Built in", version: "1.0.0", defaultEnabled: true, requiredCapabilities: [], triggerTerms: [name] } };
    const run = (text: string, lines = [{ sendId: "person-line", text }]) => host.prepareSkillCommand(bot, bot.threadId, text, engine, lines, true, false, undefined, [built]);
    const result = run("/agenda please");
    expect(result.text).toContain("Ask the user");
    expect(result.text).not.toContain("unrequested");
    expect(result.selected).toEqual([]);
    expect(run("/document /agenda please"), "the question stands alone, with no document to make").toMatchObject({ text: result.text, selected: [], clarification: true });
    const unattended = run("/agenda please", []);
    expect(unattended, "in a routine nobody can answer").toMatchObject({ selected: [expect.objectContaining({ name, source: "private" })], clarification: false });
    expect(unattended.text).not.toContain("Ask the user");
    expect(host.manualCommands(bot, bot.threadId, engine, true, [built]).some((s) => s.name === name)).toBe(false);
  });

  it("continues exactly at UTF-8 boundaries and rejects cursors for another turn, revision or resource", () => {
    const text = "k".repeat(8191) + "海é".repeat(3000);
    const first = knowledgePage("help://settings", text, undefined, "a")!;
    const second = knowledgePage("help://settings", text, first.nextCursor, "a")!;
    const last = knowledgePage("help://settings", text, second.nextCursor, "a")!;
    expect(first.text + second.text + last.text).toBe(text);
    expect(last.nextCursor).toBeUndefined();
    expect(knowledgePage("help://settings", text, first.nextCursor, "b")).toBeUndefined();
    expect(knowledgePage("help://settings", text + "!", first.nextCursor, "a")).toBeUndefined();
    expect(knowledgePage("help://skills", text, first.nextCursor, "a")).toBeUndefined();
  });

  it.each([0, 1, 30, 31, 100])("bounds a stable index including search guidance for %i entries", (count) => {
    const rows = Array.from({ length: count }, (_, index) => ({ name: `topic-${index}`, uri: `skill://topic-${index}/rev`, description: "Ringkas keputusan" }));
    const long = rows.map((row) => ({ ...row, description: "資料".repeat(150) }));
    for (const finder of [skillFinder(true), skillFinder(false)]) {
      expect(knowledgeIndex(rows, finder).match(/skill:\/\//g)?.length ?? 0).toBe(Math.min(count, INDEX_MAX_SKILLS));
      const multilingual = knowledgeIndex(long, finder);
      expect(Buffer.byteLength(multilingual)).toBeLessThanOrEqual(INDEX_MAX_BYTES);
      if (count >= 30) expect(multilingual).toContain(`Search ${finder} for more.`);
    }
    expect(knowledgeIndex(long)).not.toContain("Search");
  });
});

describe("the skill calls of a turn", () => {
  const find = "mcp:agents:skills_list", read = "mcp:agents:seira_read", write = "mcp:agents:skill_manage";
  const listed = { SEIRA_SKILL_AUTHORING_ENABLED: "1" };
  function calls(env: NodeJS.ProcessEnv, authoring: boolean, skills = true, turnScope?: ToolScope, botScope?: ToolScope) {
    const { tools, reader, finder } = productContext(knowledgeTurn(engine, env, turnScope, skills, false), { id: "scout", toolScope: botScope } as BotRecord, authoring);
    return { tools: ["seira_read", "skills_list", "skill_manage"].filter((tool) => tools.has(tool)), reader, finder };
  }

  it("go by what the conversation lists and what this turn may do", () => {
    expect(calls({}, false)).toEqual({ tools: ["seira_read"], reader: true, finder: true });
    expect(calls({}, false, false)).toEqual({ tools: ["seira_read"], reader: true, finder: false });
    expect(calls(listed, true)).toEqual({ tools: ["seira_read", "skills_list", "skill_manage"], reader: true, finder: true });
    // The conversation keeps its list on a turn that may not write, so the names it shows still work there.
    expect(calls(listed, false)).toEqual({ tools: ["seira_read", "skills_list"], reader: true, finder: true });
    // A turn that sees no skill, a guest's or a member's, may still propose one.
    expect(calls(listed, true, false)).toEqual({ tools: ["seira_read", "skill_manage"], reader: true, finder: false });
    expect(calls({ SEIRA_WHATSAPP: "chat" }, false)).toEqual({ tools: [], reader: false, finder: false });
  });

  it.each<[ToolScope, { bare: string[]; authoring: string[]; reader: boolean; finder: boolean }]>([
    [{ deny: [find] }, { bare: ["seira_read"], authoring: ["seira_read", "skill_manage"], reader: true, finder: false }],
    [{ deny: [read] }, { bare: ["seira_read"], authoring: ["skills_list", "skill_manage"], reader: false, finder: true }],
    [{ deny: [find, read] }, { bare: [], authoring: ["skill_manage"], reader: false, finder: false }],
    [{ allow: [find] }, { bare: ["seira_read"], authoring: ["skills_list"], reader: false, finder: true }],
    [{ allow: [read] }, { bare: ["seira_read"], authoring: ["seira_read"], reader: true, finder: false }],
    [{ allow: [write] }, { bare: [], authoring: ["skill_manage"], reader: false, finder: false }],
  ])("keep the meaning of the saved selection %j, held by the turn or changed on the bot since", (scope, { bare, authoring, reader, finder }) => {
    for (const held of [[scope, undefined], [undefined, scope]] as const) {
      expect(calls({}, false, true, ...held)).toEqual({ tools: bare, reader, finder });
      expect(calls(listed, true, true, ...held)).toEqual({ tools: authoring, reader, finder });
    }
  });

  it("need both the turn's selection and the bot's present one", () => {
    expect(calls({}, false, true, { allow: [find] }, { allow: [read] })).toEqual({ tools: [], reader: false, finder: false });
    expect(calls({}, false, true, { deny: [find] }, { deny: [read] })).toEqual({ tools: [], reader: false, finder: false });
  });
});
