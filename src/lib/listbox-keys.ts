/** The option that ↑, ↓, Home or End moves to from `from` inside `listbox`, as WAI-ARIA's listbox pattern lists them; null for any other key. */
export function listboxStep(listbox: HTMLElement, from: HTMLElement, key: string): HTMLElement | null {
  const options = [...listbox.querySelectorAll<HTMLElement>("[role=option]")];
  const at = options.indexOf(from);
  if (at === -1) return null;
  const next = key === "ArrowDown" ? Math.min(options.length - 1, at + 1)
    : key === "ArrowUp" ? Math.max(0, at - 1)
    : key === "Home" ? 0 : key === "End" ? options.length - 1 : -1;
  return next === -1 ? null : options[next]!;
}
