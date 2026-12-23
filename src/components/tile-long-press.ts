import { useEffect, useRef, type PointerEvent } from "react";

export const LONG_PRESS_MS = 500;
const MOVE_LIMIT = 8;

/** A touch held on one spot for half a second. The click that ends such a press is meant for the menu, so `held()` says to drop it. */
export function useLongPress(onLongPress: () => void) {
  const state = useRef<{ timer?: ReturnType<typeof setTimeout>; x: number; y: number; fired: boolean; moved: boolean }>({ x: 0, y: 0, fired: false, moved: false });
  const latest = useRef(onLongPress);
  latest.current = onLongPress;
  const clear = () => { clearTimeout(state.current.timer); state.current.timer = undefined; };
  useEffect(() => clear, []);
  return {
    /** False for the browser's own context menu of a hold that already opened one; otherwise that menu takes the hold's place. */
    claim: () => {
      if (state.current.fired) return false;
      state.current.fired = state.current.timer !== undefined;
      clear();
      return true;
    },
    held: () => { const fired = state.current.fired; state.current.fired = false; return fired; },
    /** Like `held()`, and also true when the finger moved away from its spot before the hold ended. */
    dropsLift: () => {
      const { fired, moved } = state.current;
      state.current.fired = state.current.moved = false;
      return fired || moved;
    },
    handlers: {
      onPointerDown: (event: PointerEvent) => {
        clear();
        state.current.fired = false;
        state.current.moved = false;
        if (event.pointerType !== "touch") return;
        state.current = { x: event.clientX, y: event.clientY, fired: false, moved: false, timer: setTimeout(() => { state.current.fired = true; state.current.timer = undefined; latest.current(); }, LONG_PRESS_MS) };
      },
      onPointerMove: (event: PointerEvent) => {
        if (state.current.timer && Math.hypot(event.clientX - state.current.x, event.clientY - state.current.y) > MOVE_LIMIT) { clear(); state.current.moved = true; }
      },
      onPointerUp: clear,
      onPointerCancel: clear,
    },
  };
}
