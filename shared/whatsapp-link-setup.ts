import type { WhatsAppChatScope, WhatsAppHolder, WhatsAppNumberView, WhatsAppPick } from "./whatsapp-numbers.ts";
import { renamedNumber, WHATSAPP_DEFAULT_DAILY_LIMIT } from "./whatsapp-numbers.ts";

/** Who handles a number that was just linked. `several` means the person sets each role on the number page. */
export type WhatsAppHolderChoice = "bot" | "department" | "several";

export interface WhatsAppSetupBot {
  id: string;
  name: string;
}

export interface WhatsAppSetupDepartment {
  id: string;
  name: string;
  /** Names of the bots in the department, for the line under its name. */
  members: readonly string[];
}

/** What the server saves for a number that was just linked. Without a holder, nobody handles the number yet. */
export interface WhatsAppNumberSetup {
  /** Missing when the person gave no name. */
  name?: string;
  holder: { kind: "bot"; id: string; scope: WhatsAppChatScope } | { kind: "department"; id: string; scope: WhatsAppChatScope; pick: WhatsAppPick } | null;
}

/** What the person picks on the step after a number is linked. */
export interface WhatsAppLinkSetup {
  name: string;
  choice: WhatsAppHolderChoice;
  botId: string | null;
  departmentId: string | null;
  pick: WhatsAppPick;
  scope: WhatsAppChatScope;
}

export const WHATSAPP_HOLDER_CHOICES: readonly WhatsAppHolderChoice[] = ["bot", "department", "several"];
export const WHATSAPP_SETUP_SCOPES: readonly WhatsAppChatScope[] = ["all", "new", "chosen"];

/** The first answers of the step, before the person changes anything. */
export function initialLinkSetup(name: string, bots: readonly WhatsAppSetupBot[], departments: readonly WhatsAppSetupDepartment[]): WhatsAppLinkSetup {
  return {
    name,
    choice: departments.length > 0 ? "department" : "bot",
    botId: bots[0]?.id ?? null,
    departmentId: departments[0]?.id ?? null,
    pick: "free",
    scope: "all",
  };
}

/** True when the person can press Done: a bot or a department is chosen when the choice needs one. */
export function linkSetupReady(setup: WhatsAppLinkSetup, bots: readonly WhatsAppSetupBot[], departments: readonly WhatsAppSetupDepartment[]): boolean {
  if (setup.choice === "bot") return bots.some((bot) => bot.id === setup.botId);
  if (setup.choice === "department") return departments.some((department) => department.id === setup.departmentId);
  return true;
}

/** The holders a new number starts with. `several` starts with none: each role is set on the number page. */
export function holdersFromSetup(setup: WhatsAppLinkSetup, bots: readonly WhatsAppSetupBot[], departments: readonly WhatsAppSetupDepartment[], holderId: string): WhatsAppHolder[] {
  if (setup.choice === "bot") {
    const bot = bots.find((item) => item.id === setup.botId);
    return bot ? [{ id: holderId, name: bot.name, kind: "bot", role: "answers", scope: setup.scope }] : [];
  }
  if (setup.choice === "department") {
    const department = departments.find((item) => item.id === setup.departmentId);
    return department ? [{ id: holderId, name: department.name, kind: "department", role: "answers", scope: setup.scope, pick: setup.pick }] : [];
  }
  return [];
}

/** The request that saves the step. */
export function numberSetupOf(setup: WhatsAppLinkSetup): WhatsAppNumberSetup {
  const name = renamedNumber("", setup.name);
  const { scope, pick } = setup;
  const holder = setup.choice === "bot" && setup.botId !== null
    ? { kind: "bot" as const, id: setup.botId, scope }
    : setup.choice === "department" && setup.departmentId !== null
      ? { kind: "department" as const, id: setup.departmentId, scope, pick }
      : null;
  return { ...(name === "" ? {} : { name }), holder };
}

/** The number as the number page shows it right after linking. */
export function numberFromSetup(setup: WhatsAppLinkSetup, phone: string, id: string, bots: readonly WhatsAppSetupBot[], departments: readonly WhatsAppSetupDepartment[]): WhatsAppNumberView {
  return {
    id,
    name: renamedNumber(phone, setup.name),
    phone,
    status: { state: "connected" },
    holders: holdersFromSetup(setup, bots, departments, `${id}-h1`),
    rules: [],
    groups: "mentioned",
    privateCount: 0,
    dailyLimit: WHATSAPP_DEFAULT_DAILY_LIMIT,
  };
}
