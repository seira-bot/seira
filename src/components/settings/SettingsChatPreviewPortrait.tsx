import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";

import cast from "../../../brand/mascot/cast/cast.json";
import type { SeiraBot } from "../../../brand/mascot/runtime/bot.js";
import { mascotPersonality } from "../../../shared/bot-avatar";
import { CAST_CHARACTERS } from "../../../shared/cast-characters";
import { cn } from "@/lib/cn";
import { CarvedAvatar } from "../CarvedAvatar";

const loadKit = () => import("../seira-character/kit").then(({ loadSeiraKit }) => loadSeiraKit());
let pendingKit: ReturnType<typeof loadKit> | undefined;

function previewKit() {
  return pendingKit ??= loadKit().catch((error) => {
    pendingKit = undefined;
    throw error;
  });
}

export type PreviewBot = "iris" | "milo" | "kiri";

export function previewCharacter(id: PreviewBot) {
  return CAST_CHARACTERS.find((bot) => bot.id === id)!;
}

interface PortraitProps {
  id: PreviewBot;
  happy?: boolean;
  className: string;
}

export const PreviewPortrait = memo(function PreviewPortrait(props: PortraitProps) {
  return <CastPortrait key={props.id} {...props} />;
});

function CastPortrait({ id, happy = false, className }: PortraitProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [bot, setBot] = useState<SeiraBot | null>(null);
  const [failed, setFailed] = useState(false);
  const face = happy ? "happy" : "idle";

  useEffect(() => {
    const element = canvas.current;
    if (!element || failed) return;
    let cancelled = false;
    let instance: SeiraBot | undefined;
    const preset = cast.find((entry) => entry.id === id)!;
    void previewKit().then(async (kit) => {
      if (cancelled) return;
      const created = await kit.createBot(element, { ...preset, personality: mascotPersonality(preset.personality) }, {
        bases: kit.bases, stickers: kit.stickers, manual: true, reduced: true, seed: 73,
      });
      if (cancelled) { created.destroy(); return; }
      instance = created;
      setBot(created);
    }).catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; instance?.destroy(); };
  }, [id, failed]);

  useLayoutEffect(() => {
    if (!bot || failed) return;
    try {
      bot.express(happy ? "happy" : "calm");
      bot.tick(33);
    } catch {
      setFailed(true);
    }
  }, [bot, happy, failed]);

  const character = previewCharacter(id);
  return (
    <span aria-hidden="true" data-character={id} data-expression={face}
      className={cn("pointer-events-none relative grid shrink-0 place-items-center select-none", className)}>
      {failed
        ? <CarvedAvatar body={character.mascotBody} color={character.color} accessories={character.mascotAccessories}
            animated={false} trackPointer={false} state={face} size={32} />
        : <canvas ref={canvas} data-ready={!!bot} className="absolute inset-0 size-full" />}
    </span>
  );
}
