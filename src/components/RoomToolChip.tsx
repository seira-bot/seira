import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { isStatusActivity } from "@/lib/activity-runs";
import { botEngine, failedTurnCause } from "@/lib/failed-turn";
import { openRoomThread, useStore, type Message } from "@/state/store";
import { BotAvatar } from "./Avatar";
import { FailedTurnRow } from "./ChatView";
import { DataResultChip } from "./DataResultChip";
import { HandoffChip } from "./HandoffReply";
import { StatusActivityRow } from "./StatusActivityRow";
import { TeammateChip } from "./TeammateChip";
import { ThreadChip } from "./ThreadChip";
import { ToolActivity } from "./ToolActivity";

export function RoomToolChip({ message, roomId, threadId, live = false }: { message: Message; roomId?: string; threadId?: string; live?: boolean }) {
  const { state, dispatch } = useStore();
  const tool = message.tool;
  if (!tool) return null;
  if (message.threadRef) return <ThreadChip message={message} threadId={threadId} />; if (message.relay) return <TeammateChip message={message} />;
  if (failedTurnCause(tool.name) !== null) {
    return <FailedTurnRow tool={tool} engine={botEngine(state.bots.find((b) => b.id === message.from?.botId), state.instances)} botId={message.from?.botId} messageAt={message.at} offer={message.bugOffer} />;
  }
  const comm = message.comm;
  if (comm && comm.groupId !== roomId) {
    return <HandoffChip message={message} bots={state.bots} threadId={threadId} title={t("room.openBot", { name: comm.withName })} onClick={() => openRoomThread(dispatch, comm, state.groups)} />;
  }
  if (!comm) return <ToolActivity tool={tool} live={live} source={threadId ? { threadId, messageId: message.id } : undefined} />;
  return (
    <div className="flex justify-start">
      <div
        className={cn(
          "ui-pill",
          tool.ok === false && "text-danger",
        )}
      >
        {comm && <BotAvatar bot={state.bots.find(b => b.id === comm.withBotId) ?? { name: comm.withName, color: comm.withColor }} state="happy" size={16} animated={false} />}
        <span className={cn("max-w-[480px] truncate", !comm && "font-mono")}>{tool.name}</span>
      </div>
    </div>
  );
}

/** One activity line of a room, in the group chat or in the thread it belongs to. */
export function RoomActivityRow({ message, roomId, threadId, live }: { message: Message; roomId: string; threadId: string; live: boolean }) {
  if (message.dataResult) return <DataResultChip message={message} />;
  if (isStatusActivity(message)) return <StatusActivityRow message={message} />;
  return <RoomToolChip message={message} roomId={roomId} threadId={threadId} live={live} />;
}
