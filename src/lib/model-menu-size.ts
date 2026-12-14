export const SIMPLE_POPOVER_WIDTH = 324;

const MODELS_ROOM = 280;
const USAGE_ROWS_FLOOR = 112;

export function modelMenuSize(simple: boolean) {
  return simple ? { width: SIMPLE_POPOVER_WIDTH, height: 640 } : { width: 420, height: 600 };
}

export function usageRowsMaxHeight(menuHeight: number | undefined): number | undefined {
  return menuHeight === undefined ? undefined : Math.max(USAGE_ROWS_FLOOR, menuHeight - MODELS_ROOM);
}
