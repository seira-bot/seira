export const RAIL_ARRANGE_FILE = "rail-arrange.json";
export const MAX_ARRANGED = 200;
const MAX_ID_LENGTH = 200;

export const PLACE_ICONS = Object.freeze([
  "briefcase", "building", "store", "shopping-bag", "code", "terminal", "rocket", "users", "heart", "star", "zap", "globe",
  "bot", "sparkles", "coffee", "book-open", "graduation-cap", "wrench", "flask-conical", "leaf", "palette", "music", "camera",
]);

const empty = () => ({ v: 1, order: [], icons: {} });
const plainChars = value => { for (const char of value) { const code = char.codePointAt(0); if (code < 32 || code === 127) return false; } return true; };
const validId = value => typeof value === "string" && value.length >= 1 && value.length <= MAX_ID_LENGTH && plainChars(value);
export const isPlaceIcon = value => typeof value === "string" && PLACE_ICONS.includes(value);

const cleanOrder = ids => {
  const seen = new Set();
  for (const id of Array.isArray(ids) ? ids : []) if (validId(id) && seen.size < MAX_ARRANGED) seen.add(id);
  return [...seen];
};

export function parseArrange(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.v !== 1) return empty();
  const icons = {};
  if (raw.icons && typeof raw.icons === "object" && !Array.isArray(raw.icons)) {
    for (const [id, key] of Object.entries(raw.icons)) {
      if (Object.keys(icons).length >= MAX_ARRANGED) break;
      if (validId(id) && isPlaceIcon(key)) icons[id] = key;
    }
  }
  return { v: 1, order: cleanOrder(raw.order), icons };
}

export function arrangePlaces(places, record) {
  const at = new Map(record.order.map((id, index) => [id, index]));
  const out = [];
  for (let start = 0; start < places.length;) {
    let end = start + 1;
    while (end < places.length && places[end].group === places[start].group) end++;
    const run = places.slice(start, end).map((place, index) => ({ place, index }));
    run.sort((a, b) => {
      const x = at.get(a.place.id), y = at.get(b.place.id);
      if (x !== undefined && y !== undefined) return x - y;
      if (x !== undefined) return -1;
      if (y !== undefined) return 1;
      return a.index - b.index;
    });
    for (const { place } of run) {
      const icon = Object.hasOwn(record.icons, place.id) ? record.icons[place.id] : undefined;
      out.push(isPlaceIcon(icon) ? { ...place, icon } : place);
    }
    start = end;
  }
  return out;
}

export function createRailArrange({ file, changed = () => {} }) {
  let current = null;
  const load = () => {
    if (current) return current;
    try { current = parseArrange(file.read()); } catch { current = empty(); }
    return current;
  };
  const save = next => {
    try { file.write(next); } catch { return { outcome: "failed" }; }
    current = next;
    changed();
    return { outcome: "saved" };
  };
  return {
    record: () => load(),
    arranged: () => load().order.length > 0,
    setOrder(ids, listedIds) {
      const listed = new Set(listedIds), old = load();
      const order = cleanOrder([...cleanOrder(ids).filter(id => listed.has(id)), ...old.order.filter(id => !listed.has(id))]);
      return save({ ...old, order });
    },
    setIcon(id, key) {
      const old = load(), icons = { ...old.icons };
      if (key === null) delete icons[id];
      else if (Object.hasOwn(icons, id) || Object.keys(icons).length < MAX_ARRANGED) icons[id] = key;
      else return { outcome: "failed" };
      return save({ ...old, icons });
    },
    reset: () => save({ ...load(), order: [] }),
  };
}
