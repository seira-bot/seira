import { useMemo } from "react";
import { useSettingsContext, useSettingsPlace } from "@/components/settings/settings-context";
import { useCloudFilesReady } from "@/lib/cloud-files";
import { skillAuthoringEnabled } from "@/lib/feature-flags";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { teamPeoplePage } from "@/lib/app-links";
import type { SettingsContext } from "@/components/settings/settings-index";
import type { PaletteChat, PaletteFacts } from "@/lib/palette-places";
import { openTaskWorking } from "@/lib/group-routing";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { useShowThreads } from "@/lib/thread-preferences";
import { useInboxSupport } from "@/state/inbox";
import { currentTaskBot, useStore, type Bot } from "@/state/store";
import { listedSide, tasksOfSide } from "@/state/team-side";
import { useTeamPeople } from "@/state/team-people";
import { useWorkflowsUnavailable } from "@/state/workflows";

const supportsAgents = (instances: ReturnType<typeof useStore>["state"]["instances"], candidate?: Bot) =>
  Boolean(candidate && instances.find((instance) => instance.instanceId === candidate.modelSelection.instanceId)?.capabilities?.agentsMcp);

/** The conditions the screen uses to show its controls, read once per render. */
export function usePaletteFacts(): PaletteFacts {
  const { state } = useStore();
  const liveSettings = useSettingsContext();
  const place = useSettingsPlace();
  const phone = useMediaQuery(PHONE_LAYOUT, false);
  const owner = useOwnerOrAdmin();
  const inbox = useInboxSupport() !== "no";
  const sharedFiles = useCloudFilesReady();
  const team = useTeamPeople();
  const workflowsUnavailable = useWorkflowsUnavailable();
  const threadsInSidebar = useShowThreads();
  const remoteClient = typeof window !== "undefined" && window.ogb?.remoteClient?.active === true;
  const onChat = state.activeView === "chat";
  const bot = onChat ? state.bots.find((candidate) => candidate.id === state.selectedId) : undefined;
  const group = onChat && !bot ? state.groups.find((candidate) => candidate.id === state.selectedId) : undefined;
  const onTeam = Boolean(state.config?.team);
  const chat: PaletteChat | null = bot
    ? {
      kind: "bot",
      teamSide: onTeam && listedSide(bot, bot.threadId) === "team",
      threads: threadsInSidebar ? 0 : (onTeam ? tasksOfSide(bot, listedSide(bot, bot.threadId)) : bot.tasks ?? []).filter((task) => !task.routineRunId).length,
    }
    : group ? { kind: "group", dm: group.dm === true } : null;
  const working = Boolean(bot ? currentTaskBot(bot).busy : group && openTaskWorking(group));
  const members = group ? state.bots.filter((candidate) => group.memberIds.includes(candidate.id)) : [];
  const learn = skillAuthoringEnabled(state.config)
    && (group ? members.some((member) => supportsAgents(state.instances, member)) : supportsAgents(state.instances, bot));
  const teamInvite = Boolean(team?.admin && teamPeoplePage(state.config?.team));
  const { desktop, here, home, cloud, team: onTeamCloud, client, admin, adminDenied, places, plan, organization, environments, installations, skills, advanced } = liveSettings;
  const { sharing, phonePush, updatesConsent, textSize, talkShortcut, glance, deskStrip, weeklyUsage, together, approvalHistory } = liveSettings;
  const settings = useMemo<SettingsContext>(
    () => ({
      desktop, here, home, cloud, team: onTeamCloud, client, admin, adminDenied, places, plan, organization, environments, installations, skills, advanced,
      sharing, phonePush, updatesConsent, textSize, talkShortcut, glance, deskStrip, weeklyUsage, together, approvalHistory,
    }),
    [desktop, here, home, cloud, onTeamCloud, client, admin, adminDenied, places, plan, organization, environments, installations, skills, advanced,
      sharing, phonePush, updatesConsent, textSize, talkShortcut, glance, deskStrip, weeklyUsage, together, approvalHistory],
  );
  const chatKind = chat?.kind;
  const chatThreads = chat?.kind === "bot" ? chat.threads : 0;
  const chatSide = chat?.kind === "bot" ? chat.teamSide : chat?.dm === true;
  const stableChat = useMemo<PaletteChat | null>(
    () => (chatKind === "bot" ? { kind: "bot", threads: chatThreads, teamSide: chatSide } : chatKind === "group" ? { kind: "group", dm: chatSide } : null),
    [chatKind, chatThreads, chatSide],
  );
  const canAddBots = owner !== false || onTeam;
  const canChangeTeamSettings = owner !== false;
  const canPublishPages = owner === true && state.config?.pages?.offered !== false;
  const teamPeople = team?.people.length ?? 0;
  const workflows = !workflowsUnavailable;
  return useMemo<PaletteFacts>(() => ({
    phone, remoteClient, canAddBots, canChangeTeamSettings, canPublishPages, inbox, sharedFiles, teamPeople, teamInvite, workflows, learn,
    threadsInSidebar, chat: stableChat, working, settings, placeName: place.name,
  }), [phone, remoteClient, canAddBots, canChangeTeamSettings, canPublishPages, inbox, sharedFiles, teamPeople, teamInvite, workflows, learn, threadsInSidebar, stableChat, working, settings, place.name]);
}
