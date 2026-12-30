/** Every value at a dotted path; a list along the way is searched item by item unless the step is its index. */
function valuesAt(node: unknown, path: readonly string[]): unknown[] {
  if (!path.length) return Array.isArray(node) ? node : [node];
  const [step, ...rest] = path;
  if (Array.isArray(node)) {
    return /^\d+$/.test(step) ? valuesAt(node[Number(step)], rest) : node.flatMap((item) => valuesAt(item, path));
  }
  if (node && typeof node === "object" && Object.prototype.hasOwnProperty.call(node, step)) {
    return valuesAt((node as Record<string, unknown>)[step], rest);
  }
  return [];
}

/** The first filter field the payload does not match, or null when every field matches (or there is no filter). */
export function unmatchedPayloadField(filter: Record<string, string> | undefined, payload: unknown): string | null {
  for (const [field, expected] of Object.entries(filter ?? {})) {
    const want = expected.trim().toLowerCase();
    const found = valuesAt(payload, field.split(".")).some((value) =>
      (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null)
        && String(value).trim().toLowerCase() === want);
    if (!found) return field;
  }
  return null;
}
