import { cn } from "@/lib/cn";

/** One colour to pick. It keeps the focus where it is, so a person can change a colour while they type. */
export function WhiteboardSwatch({ name, color, chosen, onPick }: { name: string; color: string; chosen: boolean; onPick: () => void }) {
  return (
    <button type="button" data-wb-swatch aria-label={name} title={name} aria-pressed={chosen} onMouseDown={(event) => event.preventDefault()} onClick={onPick}
      className="flex size-8 shrink-0 items-center justify-center rounded-lg hover:bg-ink/[0.06] focus-visible:outline-2 focus-visible:outline-accent">
      <span aria-hidden className={cn("size-5 rounded-full border border-ink/15", chosen && "outline-2 outline-offset-2 outline-accent")} style={{ background: color }} />
    </button>
  );
}
