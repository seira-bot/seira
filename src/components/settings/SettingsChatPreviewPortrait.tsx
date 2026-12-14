import { useEffect, useRef, useState } from "react";

import cast from "../../../brand/mascot/cast/cast.json";
import type { SeiraBot } from "../../../brand/mascot/runtime/bot.js";
import { CAST_CHARACTERS } from "../../../shared/cast-characters";
import { cn } from "@/lib/cn";
import { CarvedAvatar } from "../CarvedAvatar";

export type PreviewBot = "iris" | "milo" | "kiri";

export function previewCharacter(id: PreviewBot) {
  return CAST_CHARACTERS.find((bot) => bot.id === id)!;
}

export function PreviewPortrait({ id, happy = false, className }: { id: PreviewBot; happy?: boolean; className: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [bot, setBot] = useState<SeiraBot | null>(null);
  const [failed, setFailed] = useState(false);
  const face = happy ? "happy" : "idle";

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    let cancelled = false;
    let instance: SeiraBot | undefined;
    const preset = cast.find((entry) => entry.id === id)!;
    void import("../seira-character/kit").then(({ loadSeiraKit }) => loadSeiraKit()).then(async (kit) => {
      if (cancelled) return;
      const created = await kit.createBot(element, preset, {
        bases: kit.bases, stickers: kit.stickers, manual: true, reduced: true, seed: 73,
      });
      if (cancelled) { created.destroy(); return; }
      instance = created;
      setBot(created);
    }).catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; instance?.destroy(); };
  }, [id]);

  useEffect(() => {
    if (!bot) return;
    bot.express(happy ? "happy" : "calm");
    bot.tick(33);
  }, [bot, happy]);

  const character = previewCharacter(id);
  return (
    <span aria-hidden="true" data-character={id} data-expression={face}
      className={cn("pointer-events-none relative grid shrink-0 place-items-center select-none", className)}>
      {failed
        ? <CarvedAvatar body={character.mascotBody} color={character.color} accessories={character.mascotAccessories}
            animated={false} trackPointer={false} state={face} size={32} />
        : <canvas key={id} ref={canvas} data-ready={!!bot} className="absolute inset-0 size-full" />}
    </span>
  );
}
