import { createHash } from "node:crypto";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { SkillsLibraryHost } from "./host/skills-library.ts";
import { namesPrivatePlace, skillExport } from "./skill-export.ts";
import type { SkillListing } from "./skills.ts";
import type { BotRecord } from "./store.ts";

const bot = { id: "kiwi", name: "Kiwi", threadId: "t-kiwi" } as BotRecord;

/** One bot's own skill, exported on its own and with its whole team. `stored`: what its file holds now, null when it is gone. */
function exported(body: string, stored?: string | null) {
  const text = `---\nname: report\ndescription: Report.\n---\n\n${body}\n`;
  const listing: SkillListing = {
    name: "report", description: "Report.", enabled: true, editable: true, source: "you", importedAt: "2026-01-01T00:00:00.000Z",
    sha256: createHash("sha256").update(text).digest("hex"), warnings: [], skippedFiles: [],
  };
  const host: Pick<SkillsLibraryHost, "listBotSkills" | "readBotSkillFile"> = {
    listBotSkills: () => [listing], readBotSkillFile: () => stored === undefined ? text : stored,
  };
  const { collectExportSkills, collectTeamSkills } = skillExport(host);
  const team = collectTeamSkills([bot], "all"), chosen = collectTeamSkills([bot], ["report"]);
  if (!team.ok) throw new Error(team.error);
  return {
    text, alone: () => collectExportSkills([bot], ["report"]).get(bot.id)?.map((skill) => skill.instructions),
    team: [...team.skillsByBot.values()].flat().map((skill) => skill.instructions), skipped: team.skipped, refusal: chosen.ok ? undefined : chosen.error,
  };
}

describe("exporting a bot's skill", () => {
  it.each([
    "Save the screenshot to /tmp/shot.png, then send it.",
    "Read /var/log/nginx/error.log and list the errors.",
    "Open C:\\Reports\\week.xlsx, or D:/Reports on the other computer.",
    "Look below /mnt/backup, /Volumes/Archive and /root/notes.",
    "Read help://automations or file:///etc/hosts first.",
    `See https://example.com${DATA_DIR}/index.html.`,
  ])("keeps the ordinary places it names: %s", (body) => {
    const { text, alone, team, skipped, refusal } = exported(body);
    expect(alone()).toEqual([text]);
    expect({ team, skipped, refusal }).toEqual({ team: [text], skipped: [], refusal: undefined });
  });

  it.each([
    "Read /home/ada/notes.md.", "Read `/Users/ada/notes.md`.", "Open C:\\Users\\ada\\notes.md.",
    "Follow skill://weekly-report/aZ19/SKILL.md.", `Write to "${join(DATA_DIR, "workspaces", "kiwi", "notes.md")}".`,
  ])("leaves out one that names a private place, and says why: %s", (body) => {
    const { alone, team, skipped, refusal } = exported(body);
    const why = 'Skill "report" names a folder of yours or a skill:// address. Take it out of the skill, then try again.';
    expect(alone).toThrow(why);
    expect({ team, skipped, refusal }).toEqual({ team: [], skipped: [{ part: "skills[report]", reason: "skill_private_place" }], refusal: why });
  });

  it.each([null, "Something else."])("leaves out one whose file changed or is gone, and says that: %s", (stored) => {
    const { alone, team, skipped, refusal } = exported("Write the report.", stored);
    const why = 'Skill "report" changed or is unavailable.';
    expect(alone).toThrow(why);
    expect({ team, skipped, refusal }).toEqual({ team: [], skipped: [{ part: "skills[report]", reason: "skill_changed" }], refusal: why });
  });
});

it("reads Seira's own folder as a path of its own only", () => {
  expect([`cd ${DATA_DIR}`, `(${DATA_DIR}/bots)`, `x ${DATA_DIR}s, then ${DATA_DIR}`].map(namesPrivatePlace)).toEqual([true, true, true]);
  expect([`${DATA_DIR}-old`, `${DATA_DIR}base`, `example.com${DATA_DIR}`].map(namesPrivatePlace)).toEqual([false, false, false]);
});
