import { useEffect, useMemo, useState } from "react";
import { api, type Bot } from "@/state/store";
import type { ManualSkillCommands, SlashSkill } from "../../shared/skill-command";

const EMPTY: readonly SlashSkill[] = [];

export function useSlashSkills(bot: Bot | undefined, active: boolean): readonly SlashSkill[] {
  const botId = bot?.id;
  const threadId = bot?.threadId;
  const enabled = active && !bot?.awaitingThreadSnapshot && !bot?.switchingTo && bot?.yourAccess !== "view";
  const task = enabled ? bot?.tasks?.find((candidate) => candidate.threadId === threadId) : undefined;
  const selection = task?.modelSelection ?? bot?.modelSelection;
  const instanceId = selection?.instanceId;
  const model = selection?.model;
  const projectId = task?.projectId;
  const cwd = task?.cwd === undefined ? bot?.cwd : task.cwd;
  const request = useMemo(() => enabled && botId && threadId
    ? { botId, threadId, instanceId, model, projectId, cwd }
    : null, [enabled, botId, threadId, instanceId, model, projectId, cwd]);
  const [result, setResult] = useState<{ request: typeof request; commands: readonly SlashSkill[] } | null>(null);

  useEffect(() => {
    if (!request) {
      setResult(null);
      return;
    }
    const controller = new AbortController();
    api<ManualSkillCommands>(`/api/bots/${request.botId}/skills?view=commands&threadId=${encodeURIComponent(request.threadId)}`, { signal: controller.signal })
      .then((body) => {
        if (!controller.signal.aborted && Array.isArray(body?.commands)) setResult({ request, commands: body.commands });
      })
      .catch(() => { if (!controller.signal.aborted) setResult(null); });
    return () => controller.abort();
  }, [request]);

  return result && result.request === request ? result.commands : EMPTY;
}
