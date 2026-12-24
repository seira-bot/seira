import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { AtSign, Plus } from "lucide-react";

import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { useStore, type Bot, type Group } from "@/state/store";
import { cleanMentionGroupName, MENTION_GROUP_NAME_MAX, MENTION_GROUPS_MAX, mentionGroupNameProblem, type MentionGroupNameProblem } from "../../../shared/room-mentions";
import type { RoomMentionGroup } from "../../../shared/wire";
import { BotPickerList } from "../BotPickerList";
import { buttonCls, Card, ColRow, NavRow, NoteRow } from "../bot-panel/rows";

const PROBLEM: Record<Exclude<MentionGroupNameProblem, "empty">, LocaleKey> = {
  long: "room.groups.problem.long",
  at: "room.groups.problem.at",
  reserved: "room.groups.problem.reserved",
  department: "room.groups.problem.department",
  member: "room.groups.problem.member",
  taken: "room.groups.problem.taken",
};

function GroupEditor({ group, members, original, onSave, onDelete, onClose }: {
  group: Group;
  members: Bot[];
  original?: RoomMentionGroup;
  onSave: (next: RoomMentionGroup) => void;
  onDelete?: () => void;
  onClose: () => void;
}) {
  const { state } = useStore();
  const [draft, setDraft] = useState(original?.name ?? "");
  const [picked, setPicked] = useState(() => new Set(original?.memberIds));
  const problemId = useId();
  const name = cleanMentionGroupName(draft);
  const problem = name === original?.name ? null : mentionGroupNameProblem(name, {
    departments: state.sections ?? [],
    members,
    others: (group.mentionGroups ?? []).flatMap((one) => one.name === original?.name ? [] : [one.name]),
  });
  const memberIds = group.memberIds.filter((id) => picked.has(id));
  const ready = !problem && memberIds.length > 0;
  const save = () => {
    if (ready) onSave({ name, memberIds });
  };
  const toggle = (id: string) => setPicked((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    event.preventDefault();
    onClose();
  };
  return (
    <div data-room-group-editor onKeyDown={onKeyDown}>
      <Card>
        <ColRow>
          <input
            autoFocus
            dir="auto"
            value={draft}
            placeholder={t("room.groups.namePlaceholder")}
            aria-label={t("room.groups.name")}
            aria-invalid={Boolean(problem && problem !== "empty")}
            aria-describedby={problem && problem !== "empty" ? problemId : undefined}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              save();
            }}
            className="h-9 w-full min-w-0 rounded-lg border border-hairline bg-inset px-2.5 text-[14px] text-ink outline-none placeholder:text-ink-tertiary focus:border-accent-border"
          />
          {problem && problem !== "empty" && (
            <p id={problemId} role="alert" className="text-[13px] leading-[1.35] text-danger">{t(PROBLEM[problem], { max: MENTION_GROUP_NAME_MAX })}</p>
          )}
          <div role="group" aria-label={t("room.groups.members")}>
            <BotPickerList bots={members} picked={picked} onToggle={toggle} emptyHint={t("room.members.emptyHint")} />
          </div>
          <div className="flex items-center gap-2">
            {onDelete && (
              <button type="button" data-room-group-delete onClick={onDelete} className="h-8 rounded-[8px] px-2 text-[13px] font-medium text-danger hover:bg-ink/[0.04]">
                {t("room.groups.delete")}
              </button>
            )}
            <span className="flex-1" />
            <button type="button" onClick={onClose} className="h-8 rounded-[8px] px-2.5 text-[13px] text-ink-secondary hover:bg-ink/[0.04] hover:text-ink">{t("common.cancel")}</button>
            <button type="button" data-room-group-save disabled={!ready} onClick={save} className={buttonCls}>{t("common.save")}</button>
          </div>
        </ColRow>
      </Card>
    </div>
  );
}

/** The room's named groups for the @ list: each reaches the bots picked for it here. */
export function GroupsPage({ group, members }: { group: Group; members: Bot[] }) {
  const { dispatch } = useStore();
  const [editing, setEditing] = useState<{ name?: string } | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const edited = useRef(false);
  const groups = group.mentionGroups ?? [];
  const original = groups.find((one) => one.name === editing?.name);
  const write = (mentionGroups: RoomMentionGroup[]) => {
    dispatch({ type: "patchGroup", groupId: group.id, patch: { mentionGroups } });
    setEditing(null);
  };
  useEffect(() => {
    if (editing) edited.current = true;
    else if (edited.current) {
      edited.current = false;
      pageRef.current?.querySelector<HTMLElement>("button")?.focus();
    }
  }, [editing]);

  if (editing && (original || editing.name === undefined)) {
    return (
      <GroupEditor
        group={group}
        members={members}
        original={original}
        onClose={() => setEditing(null)}
        onSave={(next) => write(original ? groups.map((one) => one === original ? next : one) : [...groups, next])}
        onDelete={original && (() => write(groups.filter((one) => one !== original)))}
      />
    );
  }
  return (
    <div ref={pageRef}>
      <Card>
        {groups.map((one) => {
          const inGroup = members.filter((member) => one.memberIds.includes(member.id));
          return (
            <NavRow
              key={one.name}
              data-panel-row="room-group"
              icon={AtSign}
              title={<span dir="auto">{one.name}</span>}
              hint={inGroup.length ? inGroup.map((member) => member.name).join(", ") : t("room.groups.noBots")}
              value={String(inGroup.length)}
              onClick={() => setEditing({ name: one.name })}
            />
          );
        })}
        {groups.length < MENTION_GROUPS_MAX
          ? <NavRow data-panel-row="new-room-group" icon={Plus} title={t("room.groups.new")} drill={false} onClick={() => setEditing({})} />
          : <NoteRow>{t("room.groups.full", { max: MENTION_GROUPS_MAX })}</NoteRow>}
      </Card>
    </div>
  );
}
