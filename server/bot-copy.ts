import type { UsageCapsConfig } from "./usage-caps-config.ts";
import { BOT_PROFILE_LIMITS } from "../shared/bot-profile.ts";
import { approvalModeFor } from "../shared/approval-mode.ts";
import { storedVisibility } from "./bot-visibility.ts";
import { appsFromCreator } from "./inherited-apps.ts";
import { privateUntilShared } from "./new-bot-sharing.ts";
import type { BotCopiedFields, BotCreateProfile } from "./store-bot-create.ts";
import type { BotRecord } from "./store.ts";

/** What a copy does with each field of its source: `same` takes the value as it is, `decided` is worked out in
 * `botCopy`, and `left` stays with the source. Security invariant: a field whose absence allows more than its value is
 * never `left`, and a new field of a bot does not compile until it is placed here. */
const COPY_RULES: Record<keyof BotRecord, "same" | "decided" | "left"> = {
  title: "same", description: "same", soul: "same", memberInstructions: "same", notifications: "same", modelSelection: "same", section: "same",
  avatarUrl: "same", avatarCrop: "same", avatarZoom: "same", avatarFocusX: "same", avatarFocusY: "same",
  replyStyle: "same", speakReplies: "same", voice: "same", liveVoice: "same", callSpeed: "same", callLanguage: "same", voiceNoteEveryReply: "same",
  memoryUpkeep: "same", cacheKeepWarm: "same", recordBrowserSteps: "same", parkDirectMessages: "same", startsTodos: "same",
  toolScope: "same", toolsOff: "same", helperModel: "same", memoryEnabled: "same", voiceNotes: "same", browser: "same", phoneApps: "same", keepsOwnLevel: "same",
  name: "decided", visibility: "decided", createdBy: "decided", approvalMode: "decided", autoApprove: "decided", folderAccess: "decided", outbound: "decided",
  composio: "decided", connectorTools: "decided", connectorScopes: "decided", mcpServers: "decided", browserProfile: "decided",
  computer: "decided", cloudBackend: "decided", autoStartVps: "decided", vpsAlias: "decided",
  access: "left", yourAccess: "left", onlyPeopleAdded: "left", reportsTo: "left", chiefOfStaff: "left", managedSections: "left",
  alwaysAllow: "left", approvalGrant: "left", xResearch: "left", teamFilesEdit: "left", fallback: "left", cwd: "left",
  color: "left", mascotBody: "left", mascotAccessories: "left", mascotExpression: "left", mascotPersonality: "left", mascotFaceColor: "left",
  id: "left", threadId: "left", mainThreadId: "left", mainThreadChoice: "left", tasks: "left", resumeCursors: "left", projects: "left", pinnedMessageId: "left",
  soulHash: "left", soulDrift: "left", unread: "left", rewound: "left", pinned: "left", hidden: "left", movedTo: "left", home: "left", createdAt: "left",
  busy: "left", activity: "left", waitingForTeammates: "left", defaultBot: "left", sidebarHidden: "left", welcomed: "left",
  playbooks: "left", installedPackage: "left", packageBase: "left", assignedSkills: "left",
  lastProfileRequestId: "left", lastTeamSetupReceipt: "left", createRetry: "left",
};

const SAME = (Object.keys(COPY_RULES) as Array<keyof BotRecord>).filter((field) => COPY_RULES[field] === "same");

function copyName(source: string, taken: ReadonlySet<string>): string {
  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? " copy" : ` copy ${n}`;
    const name = `${source.trim().slice(0, BOT_PROFILE_LIMITS.name - suffix.length).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}${suffix}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}

/** A folder listed as read-only narrows what the bot's department or engine would allow there, so it stays; a folder the
 * source may change does not. */
function copiedFolders({ folderAccess }: BotRecord): Pick<BotRecord, "folderAccess"> {
  const folders = structuredClone(folderAccess?.folders.filter((folder) => !folder.write) ?? []);
  return folderAccess?.limited || folders.length ? { folderAccess: { limited: folderAccess?.limited === true, folders } } : {};
}

/** The copy asks unless its source runs at a level a copy may start at: Custom belongs to one reviewed grant, and
 * Ask when it matters on this computer needs a warning that only the bot's Settings shows. Full access is left to the
 * workspace's own default, which is never above it. */
function copiedApproval(source: BotRecord): Pick<BotRecord, "approvalMode" | "autoApprove"> {
  const level = approvalModeFor(source);
  if (level === "full") return {};
  if (level === "edits" || (level === "auto" && source.computer !== "local")) return { approvalMode: level, autoApprove: level === "auto" };
  return { approvalMode: "ask", autoApprove: false };
}

export interface BotCopyPerson {
  /** Whether an admin of this place makes the copy; anyone else gets no server of the source's own. */
  admin: boolean;
  /** On a Team Cloud, the member who makes the copy. */
  email?: string;
  /** On a Team Cloud a copy starts private to its maker, whoever sees the source. */
  team: boolean;
}

/** The complete record of a copy, for one save. Its reach never exceeds the source's. */
export function botCopy(source: BotRecord, bots: readonly Pick<BotRecord, "name">[], person: BotCopyPerson): { profile: BotCreateProfile; fields: BotCopiedFields } {
  const same = Object.fromEntries(SAME.filter((field) => source[field] !== undefined).map((field) => [field, structuredClone(source[field])])) as Partial<BotRecord>;
  const visibility = person.team ? privateUntilShared(undefined, person.email ?? null).visibility : storedVisibility(source.visibility);
  const ownServer = person.admin || source.vpsAlias === undefined;
  return {
    profile: {
      title: source.title, description: source.description, soul: source.soul, section: source.section, modelSelection: source.modelSelection,
      name: copyName(source.name, new Set(bots.map((bot) => bot.name.trim().toLowerCase()))),
      ...(source.toolScope ? { toolScope: source.toolScope } : {}),
      ...(person.team ? {} : { visibility }),
      ...(person.email ? { createdBy: person.email } : {}),
    },
    fields: {
      ...same,
      ...copiedApproval(source),
      ...appsFromCreator(source, { visibility, ...(person.email ? { createdBy: person.email } : {}) }),
      ...copiedFolders(source),
      ...(source.outbound?.policy === "ask" ? { outbound: { policy: "ask" as const } } : {}),
      ...(source.browserProfile === "guest" ? { browserProfile: "guest" } : {}),
      ...(ownServer
        ? { computer: source.computer, cloudBackend: source.cloudBackend, ...(person.admin ? { autoStartVps: source.autoStartVps, vpsAlias: source.vpsAlias } : {}) }
        : { computer: "off" as const }),
    },
  };
}

/** The caps with the source's own cap set on its copy too; undefined when the source has none. */
export function capsWithCopy(caps: UsageCapsConfig | undefined, sourceId: string, copyId: string): UsageCapsConfig | undefined {
  const own = caps?.bots?.[sourceId];
  return own && Object.keys(own).length ? { ...caps, bots: { ...caps.bots, [copyId]: { ...own } } } : undefined;
}
