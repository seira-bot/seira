import { useEffect, useRef, type PointerEvent } from "react";

export const LONG_PRESS_MS = 500;
const MOVE_LIMIT = 8;

/** A touch held on one spot for half a second. The click that ends such a press is meant for the menu, so `held()` says to drop it. */
export function useLongPress(onLongPress: () => void) {
  const state = useRef<{ timer?: ReturnType<typeof setTimeout>; x: number; y: number; fired: boolean }>({ x: 0, y: 0, fired: false });
  const latest = useRef(onLongPress);
  latest.current = onLongPress;
  const clear = () => { clearTimeout(state.current.timer); state.current.timer = undefined; };
  useEffect(() => clear, []);
  return {
    held: () => { const fired = state.current.fired; state.current.fired = false; return fired; },
    handlers: {
      onPointerDown: (event: PointerEvent) => {
        clear();
        state.current.fired = false;
        if (event.pointerType !== "touch") return;
        state.current = { x: event.clientX, y: event.clientY, fired: false, timer: setTimeout(() => { state.current.fired = true; state.current.timer = undefined; latest.current(); }, LONG_PRESS_MS) };
      },
      onPointerMove: (event: PointerEvent) => {
        if (state.current.timer && Math.hypot(event.clientX - state.current.x, event.clientY - state.current.y) > MOVE_LIMIT) clear();
      },
      onPointerUp: clear,
      onPointerCancel: clear,
    },
  };
}
