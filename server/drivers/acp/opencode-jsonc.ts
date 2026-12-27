const STRING = String.raw`"[^"\\]*(?:\\[^][^"\\]*)*"?`;
const COMMENTS = new RegExp(String.raw`${STRING}|//[^\n\r]*|/\*[^]*?(?:\*/|$)`, "gu");
const LAST_COMMAS = new RegExp(String.raw`${STRING}|,(?=\s*[}\]])`, "gu");

/** OpenCode's configuration format: JSON with comments and trailing commas. Undefined when it is neither. */
export function parseJsonc(text: string): unknown {
  const without = (found: string) => found.startsWith('"') ? found : "";
  try {
    return JSON.parse(text.replace(/^\uFEFF/u, "").replace(COMMENTS, without).replace(LAST_COMMAS, without));
  } catch {
    return undefined;
  }
}
