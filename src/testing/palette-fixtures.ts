import { fullContext } from "@/components/settings/settings-index";
import type { PaletteFacts } from "@/lib/palette-places";
import type { Bot, Group } from "@/state/store";

/** A full desktop client: an admin in Advanced mode with every feature on and a bot chat open. */
export function fullFacts(over: Partial<PaletteFacts> = {}): PaletteFacts {
  return {
    phone: false, remoteClient: false, canAddBots: true, canChangeTeamSettings: true, canPublishPages: true, inbox: true, sharedFiles: true,
    teamPeople: 3, teamInvite: true, workflows: true, learn: true, threadsInSidebar: false,
    chat: { kind: "bot", threads: 3, teamSide: false },
    working: true,
    settings: fullContext({ organization: true, installations: true, skills: true }),
    placeName: "This computer",
    ...over,
  };
}

export function makeBot(id: string, name: string, tasks: Array<{ threadId: string; title: string; updatedAt?: number }> = []): Bot {
  return {
    id, threadId: `${id}-main`, name, title: "", description: "", color: "blue", notifications: false, unread: false, busy: false,
    messages: [], section: "", modelSelection: { instanceId: "claude", model: "fake" },
    tasks: tasks.map((task) => ({ createdAt: task.updatedAt ?? 1, ...task })),
  } as unknown as Bot;
}

export function makeRoom(id: string, name: string): Group {
  return { id, name, memberIds: [], tasks: [] } as unknown as Group;
}
