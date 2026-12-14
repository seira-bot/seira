import { useRef, useState } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { MASCOT_PERSONALITIES, mascotPersonality, type MascotPersonality } from "../../../shared/bot-avatar";
import { botBodyId } from "../../../shared/bot-body";
import { mascotAccessories } from "../../../shared/mascot-accessories";
import type { AvatarPatch } from "../avatar-editing";
import { hairTint } from "../CarvedAvatar";
import { SeiraCharacter } from "../seira-character";

export function MovementPicker({ bot, showsImage, disabled, onPatch }: {
  bot: Bot;
  showsImage: boolean;
  disabled: boolean;
  onPatch(patch: AvatarPatch): void;
}) {
  const saved = mascotPersonality(bot.mascotPersonality);
  const selected = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState<{ saved: MascotPersonality; choice: MascotPersonality } | null>(null);
  const [greeting, setGreeting] = useState(0);
  if (draft && draft.saved !== saved) {
    setDraft(null);
    setGreeting(0);
  }
  const choice = draft?.choice ?? saved;

  return (
    <div className="flex flex-col items-center gap-2">
      <SeiraCharacter
        key={greeting}
        state={greeting ? "greet" : "idle"}
        personality={choice}
        hairStyle={botBodyId(bot.mascotBody)}
        hairColor={hairTint(bot.color) ? bot.color : undefined}
        accessories={mascotAccessories(bot.mascotAccessories)}
        size={112}
        label={bot.name}
      />
      <p className="text-center text-[12px] text-ink-secondary">
        {showsImage ? t("avatarEditor.keepPicture") : t("avatarEditor.tryMovement")}
      </p>
      <div role="group" aria-label={t("avatarEditor.movement")} className="grid w-full grid-cols-3 gap-1.5">
        {MASCOT_PERSONALITIES.map((id) => (
          <button
            key={id}
            ref={choice === id ? selected : undefined}
            type="button"
            disabled={disabled}
            data-avatar-movement={id}
            aria-pressed={choice === id}
            onClick={() => {
              setDraft({ saved, choice: id });
              if (!greeting) setGreeting(1);
            }}
            className={cn(
              "min-h-8 rounded-lg px-1 text-[12px] disabled:opacity-50",
              choice === id ? "bg-ink/[0.12] font-medium text-ink ring-1 ring-inset ring-ink/25" : "bg-ink/[0.04] text-ink-secondary hover:bg-ink/[0.08]",
            )}
          >
            {t(`avatarEditor.${id}`)}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap justify-center gap-2">
        <button type="button" className="ui-button" onClick={() => setGreeting((n) => n + 1)}>
          {t("avatarEditor.tryGreeting")}
        </button>
        <button
          type="button"
          className="ui-button ui-button-primary"
          disabled={disabled || choice === saved}
          data-save-movement
          onClick={(event) => {
            if (event.currentTarget === document.activeElement) selected.current?.focus();
            onPatch({ mascotPersonality: choice === "calm" ? null : choice });
          }}
        >
          {t("common.save")}
        </button>
      </div>
    </div>
  );
}
