export declare const RAIL_ARRANGE_FILE: "rail-arrange.json";
export declare const MAX_ARRANGED: 200;
/** The icon keys a place may show in place of its letters. The renderer maps each key to a Lucide icon. */
export declare const PLACE_ICONS: readonly [
  "briefcase", "building", "store", "shopping-bag", "code", "terminal", "rocket", "users", "heart", "star", "zap", "globe",
  "bot", "sparkles", "coffee", "book-open", "graduation-cap", "wrench", "flask-conical", "leaf", "palette", "music", "camera",
];
export type PlaceIcon = (typeof PLACE_ICONS)[number];
/** What this device keeps about the rail: the order the person chose, and an icon per place, both by place id. */
export interface RailArrangeRecord { v: 1; order: string[]; icons: Record<string, PlaceIcon> }
export type RailArrangeOutcome = { outcome: "saved" | "failed" };
export declare function isPlaceIcon(value: unknown): value is PlaceIcon;
export declare function parseArrange(raw: unknown): RailArrangeRecord;
export declare function arrangePlaces<T extends { id: string; group?: string }>(places: T[], record: RailArrangeRecord): Array<T & { icon?: PlaceIcon }>;
export interface RailArrange {
  record(): RailArrangeRecord;
  arranged(): boolean;
  setOrder(ids: string[], listedIds: Iterable<string>): RailArrangeOutcome;
  setIcon(id: string, key: PlaceIcon | null): RailArrangeOutcome;
  reset(): RailArrangeOutcome;
}
export declare function createRailArrange(input: { file: { read: () => unknown; write: (value: unknown) => void }; changed?: () => void }): RailArrange;
