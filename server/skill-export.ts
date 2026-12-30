import { createHash } from "node:crypto";
import { maskHomePaths, redactSecretsInText } from "../shared/redact.ts";
import { BOT_PACKAGE_MAX_SKILLS } from "./bot-package.ts";
import { DATA_DIR } from "./config.ts";
import type { SkillsLibraryHost } from "./host/skills-library.ts";
import type { ExportablePackageSkill, TeamExportSkip } from "./package-export.ts";
import { LEARN_SOURCE_PREFIX } from "./skill-learn.ts";
import { isSkillName, type SkillListing } from "./skills.ts";
import type { BotRecord } from "./store.ts";

/** Seira's own folder as a path of its own, not as the end of a web address or the start of a longer name. */
const namesOwnFolder = (text: string) =>
  text.split(DATA_DIR).some((rest, index, parts) => index > 0 && !/[\w./\\-]$/.test(parts[index - 1]!) && !/^[\w.-]/.test(rest));

/** Whether a skill names a place that is only this person's or this Seira's: a home folder, Seira's own folder, or the
 * skill:// address a bot was given. `/tmp`, `/var/log` or `C:\Reports` are the same words on any computer. */
export const namesPrivatePlace = (text: string): boolean =>
  maskHomePaths(text) !== text || /\bskill:\/\//i.test(text) || namesOwnFolder(text);

/** The skill side of bot and team package export: which names may be exported, and each bot's exportable copies. */
export function skillExport(host: Pick<SkillsLibraryHost, "listBotSkills" | "readBotSkillFile">) {
  const { readBotSkillFile } = host;
  // A skill that lives in a folder of the person's (their ~/.claude/skills, a project's) is never packed.
  const listBotSkills = (bot: BotRecord) => host.listBotSkills(bot).filter((skill) => {
    const origin = (skill as { origin?: string }).origin;
    return origin === undefined || origin === "private" || origin === "library" || origin === "imported";
  });
  function exportedSkill(bot: BotRecord, listing: SkillListing): { skill: ExportablePackageSkill } | { refused: "skill_changed" | "skill_private_place"; why: string } {
    const instructions = readBotSkillFile(bot, listing.name);
    if (instructions === null || createHash("sha256").update(instructions).digest("hex") !== listing.sha256) {
      return { refused: "skill_changed", why: `Skill "${listing.name}" changed or is unavailable.` };
    }
    if (namesPrivatePlace(instructions)) {
      return { refused: "skill_private_place", why: `Skill "${listing.name}" names a folder of yours or a skill:// address. Take it out of the skill, then try again.` };
    }
    const source = listing.source;
    return { skill: {
      name: listing.name,
      description: listing.description,
      ...(source && !source.startsWith(LEARN_SOURCE_PREFIX) && !/^(?:[\\/]|file:)/i.test(source) &&
        !namesPrivatePlace(source) && redactSecretsInText(source) === source ? { source } : {}),
      ...(listing.license ? { license: listing.license } : {}),
      ...(listing.compatibility ? { compatibility: listing.compatibility } : {}),
      instructions,
    } };
  }
  function checkedExportSkillNames(
    value: unknown,
    bots: readonly BotRecord[],
  ): { ok: true; names: string[] } | { ok: false; error: string } {
    if (value === undefined) return { ok: true, names: [] };
    if (!Array.isArray(value) || value.some((name) => typeof name !== "string" || !isSkillName(name))) {
      return { ok: false, error: "skillIds must be a list of exact imported skill names" };
    }
    const names = [...value] as string[];
    if (new Set(names).size !== names.length) return { ok: false, error: "skillIds must not contain duplicates" };
    if (names.length > BOT_PACKAGE_MAX_SKILLS) return { ok: false, error: `skillIds must contain at most ${BOT_PACKAGE_MAX_SKILLS} names` };
    const available = new Set(bots.flatMap((bot) => listBotSkills(bot).map((skill) => skill.name)));
    const unknown = names.find((name) => !available.has(name));
    if (unknown) return { ok: false, error: `skillIds contains unknown imported skill "${unknown}"` };
    return { ok: true, names };
  }

  function collectExportSkills(
    bots: readonly BotRecord[],
    names: readonly string[],
  ): ReadonlyMap<string, readonly ExportablePackageSkill[]> {
    const selected = new Set(names);
    const byBot = new Map<string, ExportablePackageSkill[]>();
    if (!selected.size) return byBot;
    for (const bot of bots) {
      const assigned: ExportablePackageSkill[] = [];
      for (const listing of listBotSkills(bot)) {
        if (!selected.has(listing.name)) continue;
        const exported = exportedSkill(bot, listing);
        if ("refused" in exported) throw new Error(exported.why);
        assigned.push(exported.skill);
      }
      if (assigned.length) byBot.set(bot.id, assigned);
    }
    return byBot;
  }

  function collectTeamSkills(
    bots: readonly BotRecord[],
    selection: unknown,
  ): { ok: true; all: boolean; skillsByBot: Map<string, ExportablePackageSkill[]>; skipped: TeamExportSkip[]; available: string[] } | { ok: false; error: string; available: string[] } {
    const all = selection === undefined || selection === "all";
    const available = [...new Set(bots.flatMap((bot) => listBotSkills(bot).map((skill) => skill.name)))].sort();
    if (!all && (!Array.isArray(selection) || selection.some((name) => typeof name !== "string" || !isSkillName(name)))) {
      return { ok: false, error: "skills must be \"all\" or a list of skill names", available };
    }
    const chosen = new Set(all ? available : selection as string[]);
    const unknown = [...chosen].find((name) => !available.includes(name));
    if (unknown) return { ok: false, error: `This team has no skill named "${unknown}"`, available };
    const skillsByBot = new Map<string, ExportablePackageSkill[]>();
    const skipped: TeamExportSkip[] = [];
    for (const bot of bots) {
      const assigned: ExportablePackageSkill[] = [];
      for (const listing of listBotSkills(bot)) {
        if (!chosen.has(listing.name)) continue;
        const exported = exportedSkill(bot, listing);
        if ("refused" in exported) {
          if (!all) return { ok: false, error: exported.why, available };
          const part = `skills[${listing.name}]`;
          if (!skipped.some((skip) => skip.part === part)) skipped.push({ part, reason: exported.refused });
          continue;
        }
        assigned.push({ ...exported.skill, enabled: listing.enabled });
      }
      if (assigned.length) skillsByBot.set(bot.id, assigned);
    }
    return { ok: true, all, skillsByBot, skipped, available };
  }

  return { checkedExportSkillNames, collectExportSkills, collectTeamSkills };
}
