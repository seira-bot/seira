import { directMessageSent, roomMessageSent } from "@/lib/product-events";
import { TeamAudienceLabel } from "./TeamSideSwitch";
import { useComposerDictation } from "@/lib/use-composer-dictation";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type SetStateAction } from "react";
import { X } from "lucide-react"; import { ComposerMicButton, ComposerStopButton } from "./ComposerBarButtons";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select"; import { useStoreRef } from "@/state/store-ref"; import { sameDrawnBots } from "@/lib/drawn-bots";
import { visibleMessages, currentTaskBot, type Bot, type Group, type InstanceInfo, type Message } from "@/state/store";
import { cn } from "@/lib/cn";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { OneRowComposer } from "@/lib/composer-dock";
import { useMenuMotion } from "./MenuMotion";
import { ELEVATED_CARD, ELEVATED_FLOAT } from "./elevated";
import { useComposerFiles } from "./use-composer-files";
import { useMentionPicker } from "./use-mention-picker";
import { activeLocale, t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode"; import { usePanelLayout } from "@/lib/panel-layout";
import { imeComposing, sendKeyLabel, sendsMessage, useSendKey } from "@/lib/send-key";
import { runComposerFormat, type ComposerFormatEdit } from "@/lib/composer-format"; import { FormatToolbar, useFormatSelection } from "./ComposerFormatToolbar";
import { alternateSend, alternateSendLabel, chooseFollowUp, useChosenFollowUp, useFollowUpDefault } from "@/lib/follow-up"; import { followUpChoices, resolveFollowUp, type FollowUp } from "../../shared/follow-up";
import {
  draftRevision, draftWorkspace,
  appendDraftAttachments,
  forgetFailedComposerSend, keepDraftWorkspace,
  markDraftEdited,
  prependComposerDraft,
  recoverFailedComposerSend,
  rememberFailedComposerSend,
  restoredSendId,
  restoredRequestText,
  useComposerDraft,
  useComposerChannelMode,
  useFailedComposerSends,
  type ComposerSendSnapshot,
  type FailedComposerSend,
} from "@/lib/drafts";
import { MentionMenu } from "./MentionMenu"; import { useMayAct } from "./SharedQueueLine";
import { todoSlashCommand, useTodoCommand } from "./todo/TodoCommand";
import { SlashCommandMenu } from "./SlashCommandMenu";
import { MentionTextarea } from "./MentionTextarea"; import { EmojiMenu, useEmojiShortcodes } from "./EmojiMenu";
import { AttachmentCards, ComposerAttachments } from "./ComposerAttachments";
import { PointedChips } from "./app/PointedChips"; import { OpenPageChip } from "./page/OpenPageChip"; import { SetupRequestChip, setupRequestPlaceholder } from "./SetupOffer";
import { takePointedChips } from "@/lib/pointed-chips";
import { takePage } from "@/lib/open-page";
import { splitTranscriptCitations } from "@/lib/citations";
import { PlaceChip } from "./PlaceChip";
import { ApprovalModeSelector } from "./ApprovalModeSelector";
import { approvalModeFor } from "../../shared/approval-mode";
import { useOnCall } from "@/lib/call";
import { isLiveCallRunning, useLiveMedia } from "@/lib/live-call-media";
import {
  composeMessage,
  dataContextFor,
  composerTakesFocusOnOpen,
  replyTargetTakesFocus,
  type Attachment,
} from "@/lib/composer-attachments";
import { botTakesImages, goalCoordinatorForComposer, jevRoomRoutingOn, openTaskWorking, roomTakesImages } from "@/lib/group-routing";
import { composerPlaceholder, QUIET_CALL, SIMPLE_CARD_ONE_LINE, SIMPLE_COMPOSER, SIMPLE_CONTROL, slotColors } from "./composer-simple"; import { ComposerSlot, type SlotState } from "./ComposerSlot"; import { ComposerSendButton, ComposerWhenToSend, type FollowUpMenu } from "./ComposerSendButton"; import { ComposerContextMenu } from "./ComposerContextMenu";
import { ConnectedInstallLine } from "./ConnectedInstallLine";
import { PendingApprovalActions, PendingApprovalPanel, pendingApprovals } from "./PendingApproval"; import { PanelNeedsYou } from "./panel/PanelNeedsYou";
import { CallButton } from "./CallView";
import { GroupCallButton } from "./GroupCallView";
import { ApprovalChip, ComposerPlusMenu } from "./ComposerPlusMenu"; import { ComposerModeChip, useOpenBlank } from "./ComposerModeChip"; import { ComposerDictationBar } from "./ComposerDictationBar";
import { isMakeKind, MAKE_KINDS, MODE_COPY, modeRequestText, wireMode, type ComposerMode, type MakeKind } from "@/lib/composer-modes";
import { PhonePlus } from "./PhonePlus";
import { useThreadApproval } from "./thread-approval";
import { useTallPill } from "./composer-wrap";
import { ComposerReplyStrip } from "./ReplyQuote"; import { useGroupTagConfirm } from "./GroupTagConfirm";
import { escapeCancelsReply } from "@/lib/replies";
import { useThreadRefs } from "./ThreadRefs";
import {
  QueuedComposerMessages,
  composerCanSteerQueuedMessages,
  doubleEnterSteerWindowExpiresAt,
  doubleEnterSteersQueue,
  roomSteersQueued,
} from "./ComposerQueuedMessages";
import { skillAuthoringEnabled } from "@/lib/feature-flags";
import { mentionPicksFor, restoreMentionPicks } from "@/lib/mention-picks";
import { serializeThreadRefs } from "@/lib/thread-refs";
import {
  composerSlashTrigger,
  goalTextFromComposer,
  builtInCommandText,
  replaceComposerSlashTrigger,
  skillSlashCommands,
  slashCommandMatches,
  type ComposerSlashCommand,
} from "@/lib/composer-commands";
import { useSlashSkills } from "@/lib/use-slash-skills";
import { randomUuid } from "@/lib/random-uuid"; import { useGhostSuggestion } from "@/lib/ghost-suggestion";

const supportsAgents = (instances: InstanceInfo[], candidate?: Bot) =>
  Boolean(candidate && instances.find((instance) => instance.instanceId === candidate.modelSelection.instanceId)?.capabilities?.agentsMcp);

interface ComposerDraftSnapshot extends ComposerSendSnapshot {
  reply: Message | null;
}

export function Composer({
  bot: profile,
  modelPicker,
  group,
  members,
  onEditLast,
  replyTo,
  onClearReply,
  onConsumeReply,
  onRestoreReply,
  locked: setupLocked = false,
}: {
  bot?: Bot;
  modelPicker?: ReactNode;
  group?: Group;
  members?: Bot[];
  onEditLast?: () => void;
  replyTo?: Message | null;
  onClearReply?: () => void;
  onConsumeReply?: () => void;
  onRestoreReply?: (message: Message, threadId: string) => void;
  locked?: boolean;
}) {
  const bot = profile ? currentTaskBot(profile) : undefined;
  const locked = setupLocked || Boolean(bot?.awaitingThreadSnapshot);
  const state = useStoreSelector((s) => ({ instances: s.instances, config: s.config, queued: s.pendingQueued[group?.threadId ?? bot?.threadId ?? ""] }), sameFields), dispatch = useStoreDispatch(), store = useStoreRef(), bots = useStoreSelector((s) => s.bots, sameDrawnBots);
  const { threads, currentBotId } = useThreadRefs();
  // Panel's chat takes Simple's composer, with the model picker inside and no context chip.
  const panelChat = usePanelLayout(), advanced = useAdvancedMode() && !panelChat;
  // On a phone the composer is a dock: a round + (attach and every other tool), then one pill with the field, the mic and the voice button.
  const phoneLayout = useMediaQuery(PHONE_LAYOUT), oneRowPane = useContext(OneRowComposer);
  const singleRow = phoneLayout || oneRowPane;
  // Simple mode on a wider screen: one pill holding a round +, the field, the mic and one round button in the bot's colour.
  const simpleDock = !advanced && !singleRow;
  const card = !singleRow;
  const sendKey = useSendKey(); const followUpDefault = useFollowUpDefault();
  const sendLabel = sendKeyLabel(sendKey);
  const remoteClient = window.ogb?.remoteClient?.active === true;
  const threadId = group?.threadId ?? bot?.threadId ?? "";
  const currentGroupTask = group?.tasks?.find((task) => task.threadId === threadId);
  const groupBusyBotId = currentGroupTask?.busyBotId ?? (currentGroupTask?.working ? group?.busyBotId : (group?.threadId === threadId ? group?.busyBotId : null));
  const groupWorking = group ? openTaskWorking(group) : false;
  const busy = group ? Boolean(groupWorking || groupBusyBotId) : Boolean(bot?.busy);
  const ghost = useGhostSuggestion(group ? undefined : bot?.messages, busy);
  const steerInstanceId = group
    ? members?.find((member) => member.id === groupBusyBotId)?.modelSelection.instanceId
    : bot?.modelSelection.instanceId;
  const canSteer =
    state.instances.find((i) => i.instanceId === steerInstanceId)?.capabilities?.queueing === true;
  const composerTask = profile?.tasks?.find((task) => task.threadId === threadId);
  // Visible branch only: an approval left on an abandoned branch must not block the composer.
  const approvals = pendingApprovals(group ? group.messages : bot ? visibleMessages(bot) : []);
  const approval = approvals[0];
  // A Turn on card can wait while the person walks to their computer: they can still write meanwhile.
  const blocking = Boolean(approval && !approval.message.card?.computerAsk);
  const asker = useStoreSelector((s) => s.bots.find((one) => one.id === approval?.message.inbox?.from.botId)), approvalBot = group
    ? members?.find((member) => member.id === approval?.message.from?.botId) ??
      members?.find((member) => member.id === groupBusyBotId)
    : asker ?? bot;
  const busyName = group
    ? (members?.find((b) => b.id === groupBusyBotId)?.name ??
      (groupWorking ? t("composer.busy.team") : t("composer.busy.aBot")))
    : (bot?.name ?? t("composer.busy.theBot"));
  const draftId = group
    ? `group:${group.id}:${group.threadId}`
    : `bot:${bot?.id ?? ""}:${bot?.threadId ?? ""}`;
  const [text, setText, attachments, setAttachments] = useComposerDraft(
    draftId,
    !group && bot && !state.config?.team ? `bot:${bot.id}` : undefined,
  );
  const failedSends = useFailedComposerSends(draftId); const picks = mentionPicksFor(draftId);
  const [channelMode, setChannelMode] = useComposerChannelMode(draftId);
  const editText = useCallback(
    (next: string) => {
      markDraftEdited(draftId);
      setText(next);
    },
    [draftId, setText],
  );
  const editAttachments = useCallback(
    (next: SetStateAction<Attachment[]>) => {
      markDraftEdited(draftId);
      setAttachments(next);
    },
    [draftId, setAttachments],
  );
  const restoreDraft = useCallback(
    (sent: ComposerDraftSnapshot) => {
      if (recoverFailedComposerSend(sent) === "restored") {
        restoreMentionPicks(sent.draftId, sent.mentions); if (sent.reply) onRestoreReply?.(sent.reply, sent.threadId);
        if (sent.followUp === "restart") chooseFollowUp(sent.threadId, "restart", sent.turn);
      }
    },
    [onRestoreReply],
  );
  const { recording, ready: micReady, speechError, toggle: toggleMic, stop: stopDictation, discard: discardDictation } = useComposerDictation({ draftId, text, onText: editText });
  const [caret, setCaret] = useState(0);
  const shellRef = useRef<HTMLDivElement>(null);
  const tall = useTallPill(shellRef, card, SIMPLE_CARD_ONE_LINE);
  const multiline = card && (tall || text.includes("\n"));
  const [highlight, setHighlight] = useState(0);
  const [dismissedSlashAt, setDismissedSlashAt] = useState<number | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null), groupTag = useGroupTagConfirm(group);
  const draftIdRef = useRef(draftId);
  draftIdRef.current = draftId;
  // Touch screens are skipped: focusing there pops the on-screen keyboard over the conversation.
  useEffect(() => {
    if (window.matchMedia?.("(hover: none) and (pointer: coarse)").matches) return;
    const frame = requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input || input.disabled || !composerTakesFocusOnOpen(document.activeElement, input)) return;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  const replyToId = replyTo?.id ?? null;
  const focusedReplyRef = useRef(replyToId);
  useEffect(() => {
    const previous = focusedReplyRef.current;
    focusedReplyRef.current = replyToId;
    if (!replyTargetTakesFocus(previous, replyToId)) return;
    if (window.matchMedia?.("(hover: none) and (pointer: coarse)").matches) return;
    const frame = requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input || input.disabled || !composerTakesFocusOnOpen(document.activeElement, input)) return;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, [replyToId]);
  const commandListRef = useRef<HTMLDivElement>(null);

  const imageTargetsSupport = (message: string, mode: "chat" | "goal") => {
    if (!group) return botTakesImages(state.instances, bot);
    if (mode === "goal") {
      return botTakesImages(state.instances, goalCoordinatorForComposer(message, members ?? [], group, picks.ids(message)) ?? undefined);
    }
    return roomTakesImages(message, members ?? [], group, state.instances, picks.ids(message));
  };
  const typedGoalText = !group?.dm ? goalTextFromComposer(text) : null;
  const effectiveText = typedGoalText ?? text;
  const effectiveMode = typedGoalText !== null ? "goal" : channelMode, effectiveChannelMode = wireMode(effectiveMode);
  const engineSupportsImages = imageTargetsSupport(effectiveText, effectiveChannelMode);

  const slash = composerSlashTrigger(text, caret);
  const locale = activeLocale();
  const slashSkills = useSlashSkills(group ? undefined : bot?.id, threadId, Boolean(slash) && slash?.start !== dismissedSlashAt);
  const agents = group ? (members ?? []).some((member) => supportsAgents(state.instances, member)) : supportsAgents(state.instances, bot);
  const canLearn = skillAuthoringEnabled(state.config) && agents, canMake = agents && !group?.dm, chatName = group ? group.name : (bot?.name ?? "");
  const commandCandidates = useMemo(() => {
    if (!slash || slash.start === dismissedSlashAt) return [];
    const available: ComposerSlashCommand[] = [];
    const builtIns = slash.start === 0; // Built-in commands only work at the start of a message; skills can be named anywhere.
    const modeCommand = (id: ComposerMode): ComposerSlashCommand => ({ kind: "command", id, label: `/${id}`, title: t(MODE_COPY[id].name), description: t(MODE_COPY[id].note, { name: chatName }) });
    if (builtIns && !group?.dm) available.push(modeCommand("goal"));
    if (builtIns && canLearn) available.push(modeCommand("learn"));
    if (builtIns && !group && canMake) available.push({ kind: "command", id: "burst", label: "/burst", title: t("composer.command.burst"), description: t("composer.command.burstNote") });
    if (builtIns) available.push(todoSlashCommand());
    if (builtIns && !group && canMake) available.push({ kind: "command", id: "setup", label: "/setup", title: t("composer.command.setup", { name: chatName }), description: t("composer.command.setupNote", { name: chatName }) });
    if (builtIns && canMake) available.push(...MAKE_KINDS.map(modeCommand));
    available.push(...skillSlashCommands(slashSkills, agents));
    return available.filter((command) => slashCommandMatches(command, slash.query));
  }, [slash, dismissedSlashAt, group, agents, canLearn, canMake, chatName, locale, slashSkills]);
  const commandPickerOpen = commandCandidates.length > 0;

  const editAt = (next: string, at: number) => { editText(next); setCaret(at); };
  const mention = useMentionPicker({ text, caret, onEdit: editAt, inputRef, picks, bot, group, members });
  const files = useComposerFiles({
    draftId, text, caret, onEdit: (next, at) => { editAt(next, at); mention.reopen(); }, attachments, setAttachments: editAttachments,
    allowImages: engineSupportsImages, inputRef, onError: (message) => dispatch({ type: "error", message }),
  });
  const emoji = useEmojiShortcodes({ text, caret, blocked: commandPickerOpen || mention.open, inputRef, onEdit: editAt });
  const commandMotion = useMenuMotion(commandPickerOpen);

  useEffect(
    () => setHighlight(0),
    [slash?.start, slash?.query],
  );

  useEffect(() => {
    if (!commandPickerOpen) return;
    setHighlight((current) => Math.min(current, commandCandidates.length - 1));
  }, [commandCandidates.length, commandPickerOpen]);

  useEffect(() => {
    if (!commandPickerOpen) return;
    commandListRef.current
      ?.querySelector<HTMLElement>(`[data-command-index="${highlight}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [highlight, commandPickerOpen]);

  const pickCommand = (command: ComposerSlashCommand | undefined) => {
    if (!slash || !command) return;
    const spaceAfter = /^\s/.test(text.slice(slash.end)) ? "" : " ";
    const replacement = command.kind === "skill" ? `${command.label}${spaceAfter}`
      : builtInCommandText(command.id);
    const next = replaceComposerSlashTrigger(text, slash, replacement);
    editText(next.text);
    setCaret(next.caret);
    setDismissedSlashAt(slash.start);
    if (command.kind === "command") setChannelMode(command.id === "burst" || command.id === "setup" || command.id === "todo" ? "chat" : command.id);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(next.caret, next.caret);
    });
  };
  const sharedChat = Boolean(state.config?.team && !group && profile?.tasks?.some((task) => task.threadId === threadId && !task.private));
  const queuedMessages = sharedChat ? [] : state.queued ?? [];
  const pendingCount = queuedMessages.length;
  const canSteerQueued = composerCanSteerQueuedMessages(
    busy,
    locked,
    pendingCount,
    blocking,
  );
  const roomSteers = Boolean(group) && roomSteersQueued(canSteer, groupBusyBotId);
  const turn = bot?.turnStartedAt ?? 0;
  const chosenFollowUp = useChosenFollowUp(threadId, busy && !group ? turn : undefined);
  /** The waiting message on its way into the running turn, or "all" for the whole queue. */
  const [steering, setSteering] = useState<string | null>(null);
  const interruptTurn = () => {
    if (group) dispatch({ type: "interruptGroup", groupId: group.id, threadId });
    else if (bot) dispatch({ type: "interrupt", botId: bot.id, threadId });
  };
  const queueHeadId = queuedMessages[0]?.queueId;
  const steerQueued = (only?: string) => {
    const queueId = only ?? queueHeadId;
    if (!queueId) return;
    setSteering(only ?? "all");
    const settle = () => setSteering(null);
    if (group) {
      if (roomSteers) dispatch({ type: "steerGroupQueued", groupId: group.id, threadId, queueId, onError: settle, onSettled: settle });
      else settle();
    } else if (bot && canSteer) {
      dispatch({ type: "steerQueued", botId: bot.id, threadId, queueId, only: only !== undefined, onError: settle, onSettled: settle });
    } else if (bot) {
      dispatch({ type: "interrupt", botId: bot.id, threadId, onError: settle });
    }
  };
  useEffect(() => setSteering(null), [threadId, queueHeadId]);
  // Only a confirmed removal hands the words back, so a message that already drained into a turn is never resent.
  const editQueued = (queueId: string) => {
    const queued = queuedMessages.find((item) => item.queueId === queueId);
    if (!queued) return;
    const targetDraftId = draftId, inPlace = keepDraftWorkspace();
    const onCancelled = () => {
      const cited = splitTranscriptCitations(queued.text);
      inPlace(() => { if (cited.display) prependComposerDraft(targetDraftId, cited.display); appendDraftAttachments(targetDraftId, cited.citations); });
      if (targetDraftId !== draftIdRef.current) return;
      requestAnimationFrame(() => {
        const input = inputRef.current;
        if (!input) return;
        input.focus();
        input.setSelectionRange(cited.display.length, cited.display.length);
      });
    };
    if (group) dispatch({ type: "cancelGroupQueued", groupId: group.id, threadId, queueId, onCancelled });
    else if (bot) dispatch({ type: "cancelQueued", botId: bot.id, threadId, queueId, onCancelled });
  };
  const steerAgainUntilRef = useRef(0);
  const prevPendingCountRef = useRef(pendingCount);
  useEffect(() => {
    const expiresAt = doubleEnterSteerWindowExpiresAt(
      prevPendingCountRef.current,
      pendingCount,
      busy,
      group ? roomSteers : canSteer,
    );
    if (expiresAt !== null) steerAgainUntilRef.current = expiresAt;
    prevPendingCountRef.current = pendingCount;
  }, [pendingCount, busy, canSteer, group, roomSteers]);
  useEffect(() => {
    if (!busy || pendingCount === 0) {
      setSteering(null);
      return;
    }
    if (!steering) return;
    const timeout = window.setTimeout(() => setSteering(null), 20_000);
    return () => window.clearTimeout(timeout);
  }, [busy, pendingCount, steering]);
  const modeBot = group ? undefined : bot;
  const { choice: approvalChoice, dialogs: approvalDialogs } = useThreadApproval(modeBot);
  // Teach a task needs no words: on its own it learns from this chat.
  const hasContent = Boolean(effectiveText.trim()) || attachments.length > 0 || effectiveMode === "learn";
  const todo = useTodoCommand({ text, bots, botId: group ? undefined : bot?.id, groupId: group?.id, threadId, onDone: () => { editText(""); picks.clear(); } });
  const onCall = useOnCall();
  const media = useLiveMedia();
  const callTarget = group?.id ?? bot?.id;
  const calling = callTarget !== undefined && (onCall === callTarget || (isLiveCallRunning(media.phase) && media.botId === callTarget));
  const mayAct = useMayAct(), mayStop = !sharedChat || mayAct(profile?.tasks?.find((task) => task.threadId === threadId)?.askedBy);
  const stoppable = (busy || Boolean(!group && bot?.waitingForTeammates)) && mayStop;
  const callShown = !hasContent || locked || calling;
  const slot = slotColors(bot?.color, Boolean(group));
  // A one-to-one bot at work: Enter does the choice beside Send and Ctrl/⌘ with it the other one. Rooms keep their own queue.
  const followUpFor = (alternate: boolean) => resolveFollowUp({ running: busy && !group && Boolean(bot), alternate, preferred: followUpDefault, chosen: chosenFollowUp, canSteer }) ?? undefined;
  const followUpNow = followUpFor(false), followUpOther = followUpFor(true);
  const whenMenu: FollowUpMenu | undefined = followUpNow && {
    choices: followUpChoices(canSteer), current: followUpNow, alternate: followUpOther === followUpNow ? undefined : followUpOther,
    name: busyName, sendKey: sendLabel, alternateKey: alternateSendLabel(sendKey),
  };
  const retryFailedSend = (failed: FailedComposerSend) => {
    const failedMode = wireMode(failed.channelMode ?? "chat");
    if (failed.requestText.includes("<attached-image ") && !imageTargetsSupport(failed.requestText, failedMode)) {
      dispatch({ type: "error", message: t("composer.error.noImages") });
      return;
    }
    forgetFailedComposerSend(draftId, failed.id); const inPlace = keepDraftWorkspace();
    const retry = {
      sendId: failed.sendId,
      text: failed.requestText,
      replyToId: failed.replyToId,
      threadId: failed.threadId, mentions: failed.mentions,
      onError: () => {
        inPlace(() => rememberFailedComposerSend(draftId, {
          sendId: failed.sendId,
          text: failed.text,
          requestText: failed.requestText,
          replyToId: failed.replyToId,
          threadId: failed.threadId, mentions: failed.mentions,
          channelMode: failed.channelMode,
          followUp: failed.followUp,
        }));
      },
    };
    if (group) {
      dispatch({ type: "sendGroup", groupId: group.id, mode: failedMode, ...retry });
    } else if (bot) {
      dispatch({ type: "send", typed: true, botId: bot.id, mode: failedMode, followUp: failed.followUp, ...retry });
    }
  };
  const send = (followUp: FollowUp | undefined = followUpFor(false), confirmed = false) => {
    if (locked || files.pending || !hasContent) return;
    if (todo.run()) return;
    if (
      attachments.some((attachment) => attachment.kind === "image") &&
      !imageTargetsSupport(effectiveText, effectiveChannelMode)
    ) {
      dispatch({ type: "error", message: t("composer.error.noImages") });
      return;
    }
    const composed = modeRequestText(effectiveMode, composeMessage(serializeThreadRefs(effectiveText, threads, currentBotId), attachments));
    if (!composed) return;
    const body = restoredRequestText(draftId) ?? composed;
    if (!confirmed && effectiveChannelMode !== "goal" && groupTag.asks(body, picks.ids(body))) return;
    stopDictation();
    const dataContext = dataContextFor(body, store.state().computerOpen ? store.state().dataView : null, !group && bot ? { botId: bot.id, threadId } : undefined);
    const sentDraft: ComposerDraftSnapshot = {
      draftId,
      revision: draftRevision(draftId), workspace: draftWorkspace(),
      sendId: restoredSendId(draftId) ?? randomUuid(),
      text,
      requestText: body,
      attachments: [...attachments],
      reply: replyTo ?? null,
      replyToId: replyTo?.id,
      threadId,
      channelMode: effectiveMode, mentions: picks.ids(body), followUp, turn,
    };
    if (group) {
      const points = effectiveChannelMode === "goal" ? null : takePointedChips(threadId);
      dispatch({
        type: "sendGroup",
        groupId: group.id,
        text: body,
        sendId: sentDraft.sendId,
        replyToId: replyTo?.id,
        threadId,
        mode: effectiveChannelMode, mentions: sentDraft.mentions,
        ...(points ? { pointed: points.pointed } : {}),
        onError: () => { points?.restore(); restoreDraft(sentDraft); },
      });
      roomMessageSent(effectiveChannelMode, busy);
    } else if (bot) {
      const points = effectiveChannelMode === "goal" ? null : takePointedChips(threadId);
      const page = effectiveChannelMode === "goal" ? undefined : takePage(threadId);
      dispatch({
        type: "send", typed: true, botId: bot.id, text: body, sendId: sentDraft.sendId, replyToId: replyTo?.id, threadId, dataContext, mode: effectiveChannelMode, mentions: sentDraft.mentions,
        ...(points ? { pointed: points.pointed } : {}), ...(page ? { openPage: page } : {}), ...(followUp ? { followUp } : {}),
        onError: () => { points?.restore(); restoreDraft(sentDraft); },
      });
      directMessageSent(state.instances, bot.modelSelection?.instanceId, busy && followUp !== "steer");
    }
    setText("");
    setAttachments([]); picks.clear();
    onConsumeReply?.();
    setChannelMode("chat");
    if (followUp === "restart") chooseFollowUp(threadId, undefined);
  };

  const focusAt = (at: number) => requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.setSelectionRange(at, at); });
  const openBlank = useOpenBlank(threadId);
  const mode = effectiveMode === "chat" ? undefined : effectiveMode;
  const modes: ComposerMode[] = [...(group?.dm ? [] : ["goal" as const]), ...(canLearn ? ["learn" as const] : []), ...(group?.dm || !threadId ? [] : MAKE_KINDS)];
  /** Turns a mode on, or off when it is on. The words already typed stay, less the command of the mode that ends. */
  const toggleMode = (next: ComposerMode) => {
    // A bot with no tools can't make one: the person still gets an empty one to fill in.
    if (isMakeKind(next) && !canMake) return openBlank(next);
    const at = Math.max(0, caret - (text.length - effectiveText.length));
    if (typedGoalText !== null) { editText(typedGoalText); setCaret(at); } else markDraftEdited(draftId);
    setChannelMode(mode === next ? "chat" : next);
    focusAt(at);
  };
  const startBlank = (kind: MakeKind) => { markDraftEdited(draftId); setChannelMode("chat"); openBlank(kind); };
  const modeChip = mode && !locked && <ComposerModeChip mode={mode} onOff={() => toggleMode(mode)} onBlank={startBlank} touch={singleRow} />;

  const stopControl = stoppable && !locked && <ComposerStopButton name={group ? group.name : busyName} onStop={interruptTurn} touch={singleRow} />;
  // Dictation starts while a bot works too; once there are words, the choice of when to send takes its room.
  const micControl = !state.config?.macAppStore && !locked && !(busy && hasContent) && micReady && <ComposerMicButton onStart={toggleMic} simple={card} />;
  const dictationBar = recording && !locked && <ComposerDictationBar onCancel={() => { discardDictation(); focusAt(text.length); }} onDone={() => { toggleMic(); focusAt(text.length); }} touch={singleRow} />;
  const slotState: SlotState = hasContent && !locked ? "send" : "voice";
  const loudCall = slotState === "voice" && !stopControl;
  const callFill = singleRow ? undefined : loudCall ? slot.fill : QUIET_CALL.fill;
  const callInk = loudCall ? slot.ink : QUIET_CALL.ink;
  const callControl = !state.config?.macAppStore && callShown && (
    <>
      {bot && !group && <CallButton bot={bot} placement="composer" fill={callFill} ink={callInk} inverse={singleRow} />}
      {group && !advanced && <GroupCallButton group={group} members={members ?? []} placement="composer" fill={singleRow ? slot.fill : callFill} ink={callInk} />}
    </>
  );
  const sendControl = hasContent && !locked && (
    <ComposerSendButton sendKey={sendLabel} waits={busy} look={slot.button} disabled={files.pending}
      onSend={(alternate) => send(followUpFor(alternate))} menu={whenMenu} />
  );
  const whenControl = hasContent && !locked && busy && (whenMenu
    ? <ComposerWhenToSend menu={whenMenu} touch={singleRow} onChoose={(choice) => { chooseFollowUp(threadId, choice, turn); requestAnimationFrame(() => inputRef.current?.focus()); }} />
    : <span className={cn("shrink-0 font-medium text-ink-secondary", singleRow ? "text-[15px]" : "text-[13px]")}>{t("composer.when.queue")}</span>);
  const formatEdit = (edit: ComposerFormatEdit) => { editText(edit.text); setCaret(edit.end); }, format = useFormatSelection(inputRef, text);
  const formatToolbar = !locked && <FormatToolbar selection={format} inputRef={inputRef} text={text} onEdit={formatEdit} disabled={blocking} dock={singleRow} />;
  const slotContent = slotState === "send" ? sendControl : callControl;

  // Where a bot works and what it asks about say nothing on something it makes here, so the chip has the room.
  const setup = !(mode && isMakeKind(mode));
  const leading = !locked && !singleRow && (
    <div className={cn("flex items-center gap-1", card ? "col-start-1 -ms-2 min-w-0 flex-wrap" : "flex-wrap")}>
      <ComposerPlusMenu onAttach={files.browse} modes={modes} mode={mode} onMode={toggleMode} name={chatName} />
      {modeChip}
      {modelPicker}
      {setup && advanced && approvalChoice && <ApprovalModeSelector {...approvalChoice} chip />}
      {setup && simpleDock && approvalChoice && profile && bot && approvalModeFor(bot) !== approvalModeFor(profile) && <ApprovalChip choice={approvalChoice} />}
      {setup && modeBot && !remoteClient && advanced && (
        <PlaceChip
          bot={modeBot}
          task={composerTask}
          live={Boolean(modeBot.busy)}
          disabled={Boolean(modeBot.busy)}
          chip
          onPin={(surface) => dispatch({ type: "updateTask", botId: modeBot.id, threadId: modeBot.threadId, patch: { surface } })}
        />
      )}
    </div>
  );

  return (
    <div className={cn("pointer-events-none relative px-5", card ? "pb-4" : "pb-3")}>
      {speechError && (
        <div className="pointer-events-auto mb-2 w-full rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">
          {speechError}
        </div>
      )}
      <div className="pointer-events-auto relative w-full">
        {card && <span aria-hidden data-composer-fade className="pointer-events-none absolute -inset-x-5 bottom-full h-8 bg-linear-to-t from-app to-transparent" />}
        {failedSends.map((failed) => (
          <div
            key={failed.id}
            className="mb-2 flex items-center gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[13px] text-danger"
          >
            <span className="min-w-0 flex-1 truncate">
              {t("composer.failed.notSent", {
                text: failed.text.trim() || t("composer.failed.attachment"),
              })}
            </span>
            <button
              type="button"
              onClick={() => retryFailedSend(failed)}
              className="shrink-0 rounded px-2 py-1 font-medium hover:bg-danger/10"
            >
              {t("chat.retry")}
            </button>
            <button
              type="button"
              onClick={() => forgetFailedComposerSend(draftId, failed.id)}
              aria-label={t("composer.failed.dismissAria")}
              title={t("composer.failed.dismiss")}
              className="flex size-5 shrink-0 items-center justify-center rounded hover:bg-danger/10"
            >
              <X size={13} strokeWidth={2.5} />
            </button>
          </div>
        ))}
        <SlashCommandMenu listRef={commandListRef} motion={commandMotion} commands={commandCandidates} highlight={highlight}
          onPick={pickCommand} onHighlight={setHighlight} />
        <MentionMenu {...mention.menu} />
        <EmojiMenu {...emoji.menu} />
        {approval && (
          <div className={cn("mb-2 overflow-hidden rounded-[18px]", panelChat ? "bg-app" : advanced ? ELEVATED_FLOAT : ELEVATED_CARD)}><PanelNeedsYou kind="approval" active>
            <PendingApprovalPanel
              key={approval.requestId}
              pending={approval}
              threadId={threadId}
              botName={approvalBot?.name} asker={advanced && !group ? undefined : approvalBot}
              count={approvals.length}
              index={0}
              locale={activeLocale()}
              actions={<PendingApprovalActions part="primary" pending={approval} threadId={threadId} bot={approvalBot} onCancelTurn={interruptTurn} />}
              more={approval.message.inbox ? undefined : <PendingApprovalActions part="more" pending={approval} threadId={threadId} bot={approvalBot} onCancelTurn={interruptTurn} />}
            /></PanelNeedsYou>
          </div>
        )}
        {!group && <OpenPageChip threadId={threadId} />}<PointedChips threadId={threadId} />{!group && bot && <SetupRequestChip bot={bot} threadId={threadId} />}
        <ComposerAttachments {...files.tray} cards={false} />
        <QueuedComposerMessages
          items={queuedMessages}
          oneThreadPerBot={state.config?.cloudStarter === true}
          onSeePlans={() => dispatch({ type: "toggleAppSettings", open: true, section: "cloudAccount" })}
          name={group ? group.name : busyName}
          working={busy}
          dock={singleRow}
          onSteer={canSteerQueued && (!group || roomSteers) ? (queueId) => steerQueued(!group && canSteer ? queueId : undefined) : undefined}
          steerInterrupts={!group && !canSteer}
          nextOnly={Boolean(group)}
          steering={steering}
          onCancel={(queueId) => {
            if (group) dispatch({ type: "cancelGroupQueued", groupId: group.id, threadId, queueId });
            else if (bot) dispatch({ type: "cancelQueued", botId: bot.id, threadId, queueId });
          }}
          onEdit={locked ? undefined : editQueued}
        /><TeamAudienceLabel bot={bot} group={group} />{todo.preview}
        <div className="relative">
          {/* Plain canvas behind the composer and the strip below it. Simple mode starts it at the composer's top edge
              and fades the transcript out above it; Advanced starts at its middle. */}
          <div aria-hidden data-composer-backdrop className={cn("pointer-events-none absolute -left-5 -right-5 bg-app", card ? "-bottom-4 top-0" : "-bottom-3 top-0")} />
        {singleRow && (stopControl || whenControl) && (
          <div data-composer-working className="relative z-[1] mb-2 flex items-center justify-between gap-2">{stopControl}<span className="flex-1" />{whenControl}</div>
        )}
        <div ref={shellRef} data-tour="composer" data-look="composer" data-multiline={multiline ? "" : undefined} className={cn("@container/composer relative z-[1]", singleRow ? "flex flex-wrap items-end gap-2" : cn(SIMPLE_COMPOSER, multiline ? "rounded-[18px]" : "rounded-[22px]"))}>
        {singleRow && modeChip && <div className="flex basis-full items-center gap-1">{modeChip}</div>}
        {singleRow && !locked && !recording && (
          <div className="flex shrink-0 items-center">
            <PhonePlus
              onAttach={files.browse} modes={modes} mode={mode} onMode={toggleMode} name={chatName}
              approval={approvalChoice && modeBot && { name: modeBot.name, choice: approvalChoice }}
              place={modeBot && !remoteClient && advanced ? {
                bot: modeBot,
                task: composerTask,
                disabled: Boolean(modeBot.busy),
                onPin: (surface) => dispatch({ type: "updateTask", botId: modeBot.id, threadId: modeBot.threadId, patch: { surface } }),
              } : undefined}
            />
          </div>
        )}
        <div className={singleRow ? cn("min-w-0 flex-1 rounded-[26px] px-3 py-1.5", ELEVATED_FLOAT) : "contents"}>
        {replyTo && <ComposerReplyStrip message={replyTo} fallbackName={bot?.name} onClear={onClearReply} />}
        {attachments.length > 0 && <div className="mb-2 -ms-1.5"><AttachmentCards {...files.tray} /></div>}
        <div data-composer-row className={card ? "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-1.5" : "flex items-end gap-1"}>
          <input {...files.picker} />
          {singleRow && leading}
          <MentionTextarea
          wrapperClassName={card ? "col-span-2 mb-2" : undefined}
          inputRef={inputRef}
          maxRows={card ? 8 : 6}
          peers={mention.peers}
          everyone={mention.everyone}
          dir="auto"
          rows={1}
          value={text}
          {...emoji.input}
          onChange={(e) => {
            if (recording) stopDictation();
            emoji.change(e.target.value, e.target.selectionStart ?? e.target.value.length, (e.nativeEvent as Partial<InputEvent>).inputType);
            mention.reopen();
            setDismissedSlashAt(null);
          }}
          onPaste={files.onPaste}
          onKeyUp={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
          onClick={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
          onKeyDown={(e) => {
            // An input method's confirming Enter and arrows pick its own candidates, not a mention or command.
            if (imeComposing(e.nativeEvent)) return;
            if (runComposerFormat(e, text, formatEdit)) return;
            if (e.key === "Escape" && format.range) { e.preventDefault(); format.dismiss(); return; }
            if (emoji.keyDown(e) || (!commandPickerOpen && !mention.open && ghost.keyDown(e, text, (next) => { editText(next); setCaret(next.length); }))) return;
            if (commandPickerOpen) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const delta = e.key === "ArrowDown" ? 1 : -1;
                setHighlight((current) =>
                  (current + delta + commandCandidates.length) % commandCandidates.length,
                );
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                pickCommand(commandCandidates[highlight]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setDismissedSlashAt(slash?.start ?? null);
                return;
              }
            }
            if (mention.keyDown(e)) return;
            if (onClearReply && escapeCancelsReply(e.nativeEvent, { replying: Boolean(replyTo), recording })) {
              e.preventDefault();
              onClearReply();
              return;
            }
            if (e.key === "ArrowUp" && !hasContent && onEditLast) {
              e.preventDefault();
              onEditLast();
              return;
            }
            if (sendsMessage(e.nativeEvent, sendKey)) {
              e.preventDefault();
              if (
                (group ? roomSteers : canSteer) &&
                doubleEnterSteersQueue(steerAgainUntilRef.current, Date.now(), pendingCount, hasContent)
              ) {
                steerAgainUntilRef.current = 0;
                steerQueued();
                return;
              }
              send(followUpFor(alternateSend(e.nativeEvent, sendKey)));
            }
            if (e.key === "Escape" && recording) stopDictation();
          }}
          // Not disabled during an upload: a disabled element drops keyboard focus for good. send() refuses while one
          // is pending.
          disabled={blocking || locked}
          aria-busy={bot?.awaitingThreadSnapshot || undefined}
          placeholder={(!replyTo && !recording && !files.pending && ghost.placeholder) || composerPlaceholder({
            simple: !advanced, locked: setupLocked, approval: blocking, attaching: files.pending, listening: recording,
            replying: Boolean(replyTo), busy, group, members: members ?? [],
            jevOn: jevRoomRoutingOn(state.config), mode, botName: bot?.name ?? "",
            setupHint: group ? null : setupRequestPlaceholder(bot, threadId),
          })}
          aria-label={t("composer.placeholder.bot", { name: group ? group.name : (bot?.name ?? "") })}
            className={cn(
              "block max-h-[9rem] w-full resize-none overflow-y-auto bg-transparent placeholder:text-ink-tertiary focus:outline-none",
              !card && "px-1 text-[15px]",
              card ? "max-h-[11rem] min-h-[22px] p-0 text-[15px] leading-[22px]" : "min-h-6 py-1 leading-6",
            )}
          />
          {card && formatToolbar}{card && !recording && leading}
          <div data-composer-actions className={cn("flex min-w-0 items-center", card ? recording ? "col-span-2 gap-1.5" : "col-start-2 gap-1.5" : "gap-1")}>
            {card && dictationBar ? <>{dictationBar}{stopControl}</> : !(singleRow && recording) && <>
            {!locked && !panelChat && <ComposerContextMenu bot={bot} group={group} members={members} chip={advanced && card} className={advanced && card ? undefined : cn("size-8", singleRow ? "text-ink-secondary hover:bg-raised hover:text-ink" : SIMPLE_CONTROL)} />}
            {micControl}
            {singleRow ? <>{callControl}{sendControl}</> : <>
              {slotState !== "voice" && callControl}
              {whenControl}
              {stopControl}
              {slotContent ? <ComposerSlot state={slotState}>{slotContent}</ComposerSlot> : stopControl && <span aria-hidden="true" className="size-8 shrink-0" />}
            </>}
            </>}
          </div>
        </div>
        {singleRow && dictationBar && <div className="flex pb-1 pt-1.5">{dictationBar}</div>}
        </div>
        {singleRow && formatToolbar}
        </div>
        </div>
      </div>
      <ConnectedInstallLine />
      <div className="pointer-events-auto">
      {approvalDialogs}{groupTag.dialog(() => send(undefined, true), inputRef)}
      </div>
    </div>
  );
}
