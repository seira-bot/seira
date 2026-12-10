import type { GithubAppToolName } from "../../shared/github-app.ts";

/** The most characters of final free text a card carries. A longer text is held, not cut. */
export const GITHUB_REVIEW_MAX = 20_000;
/** The most characters of file content a card of a public commit carries. */
export const GITHUB_FILES_REVIEW_MAX = 200_000;
export const GITHUB_REVIEW_TOO_LONG_MESSAGE = "This text is too long for the owner to review in full, so it was not sent. Make it shorter and try again.";
export const GITHUB_FILES_TOO_LONG_MESSAGE = "These files are too large for the owner to review in full, so nothing was sent. Commit fewer or smaller files.";
export const GITHUB_FILES_UNREADABLE_MESSAGE = "A file has content that the owner cannot read in a review, so nothing was sent.";

const FIELD_LABELS: Record<string, string> = { title: "Title", body: "Text", message: "Message" };
type FileEntry = { path?: unknown; content?: unknown; delete?: unknown };

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** Content that no review can show as text: a null character or a broken character. */
export const isUnreadableContent = (content: string): boolean => content.includes("\u0000") || LONE_SURROGATE.test(content);

/** Characters that render as nothing, as a blank, or change the order of text. A plain space, a tab and a newline stay. */
const HIDDEN = /(?![\n\t ])[\p{Cf}\p{Cc}\p{Default_Ignorable_Code_Point}\u2800\p{Zs}\p{Zl}\p{Zp}]/gu;
const MARK = /\p{M}/u;
const MARKS_PER_BASE = 3;
const escapeChar = (char: string): string => (char === "\r" ? "⟨CR⟩" : `⟨U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`);

/** A line of marks only has no base to carry them, and a long run on one base can hide the text: those marks show as escapes. */
function escapeMarks(line: string): string {
  const chars = [...line];
  const onlyMarks = chars.length > 0 && chars.every((char) => MARK.test(char));
  let run = 0;
  return chars.map((char) => {
    run = MARK.test(char) ? run + 1 : 0;
    return MARK.test(char) && (onlyMarks || run > MARKS_PER_BASE) ? escapeChar(char) : char;
  }).join("");
}

/** Every hidden character as a visible escape, so the review shows each character that is sent. */
export const showHidden = (text: string): string => text.replace(HIDDEN, escapeChar).split("\n").map(escapeMarks).join("\n");

export const REVIEW_MARK = "│ ";

/** One block of reviewed content: hidden characters escaped, every line behind the mark, so no line of content can pass for a header. */
export const quoteForReview = (text: string): string => showHidden(text).split("\n").map((line) => `${REVIEW_MARK}${line}`).join("\n");

/** The full text that a card shows for a write: the destination, every covered field as it will be sent, every other argument
 * that changes the request, and the files of a commit. For a public repository `showFiles` puts each file in full. Content
 * lines all start with the mark; only this code writes a line without it. */
export function githubReview(name: GithubAppToolName, args: Record<string, unknown>, fields: readonly string[], showFiles: boolean): { text: string; chars: number; fileChars: number } {
  const lines = [`Repository: ${showHidden(String(args.repo))}`];
  if (Array.isArray(args.files)) lines.push(`Files: ${args.files.length}`);
  if (typeof args.number === "number") lines.push(`${name === "GITHUB_APP_CREATE_COMMENT" ? "Comment on" : "Pull request"}: #${args.number}`);
  if (typeof args.branch === "string") lines.push(`Branch: ${showHidden(args.branch)}`);
  let chars = 0;
  for (const field of fields) {
    const value = showHidden(String(args[field] ?? ""));
    chars += value.length;
    lines.push("", `${FIELD_LABELS[field] ?? field}:`, quoteForReview(String(args[field] ?? "")));
  }
  const others = Object.fromEntries(Object.entries(args).filter(([key]) => !fields.includes(key) && key !== "files" && key !== "repo"));
  if (Object.keys(others).length) lines.push("", `Other settings: ${showHidden(JSON.stringify(others))}`);
  let fileChars = 0;
  if (Array.isArray(args.files)) {
    const files = args.files as FileEntry[];
    lines.push("", showFiles ? "Each file is published exactly as shown after the mark." : "Their contents are published as they are.");
    for (const file of files) {
      if (file.delete === true) { lines.push(`--- ${showHidden(String(file.path))} (deleted)`); continue; }
      const content = String(file.content ?? "");
      const count = content === "" ? 0 : content.split("\n").length;
      lines.push(`--- ${showHidden(String(file.path))} (${Buffer.byteLength(content)} B, ${count} ${count === 1 ? "line" : "lines"})`);
      if (showFiles) { fileChars += showHidden(content).length; lines.push(quoteForReview(content)); }
    }
  }
  return { text: lines.join("\n"), chars, fileChars };
}
