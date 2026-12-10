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

/** The full text that a card shows for a write: the destination, every covered field as it will be sent, every other argument
 * that changes the request, and the files of a commit. For a public repository `showFiles` puts each file in full. */
export function githubReview(name: GithubAppToolName, args: Record<string, unknown>, fields: readonly string[], showFiles: boolean): { text: string; chars: number; fileChars: number } {
  const lines = [`Repository: ${String(args.repo)}`];
  if (typeof args.number === "number") lines.push(`${name === "GITHUB_APP_CREATE_COMMENT" ? "Comment on" : "Pull request"}: #${args.number}`);
  if (typeof args.branch === "string") lines.push(`Branch: ${args.branch}`);
  let chars = 0;
  for (const field of fields) {
    const value = String(args[field] ?? "");
    chars += value.length;
    lines.push("", `${FIELD_LABELS[field] ?? field}:`, value);
  }
  const others = Object.fromEntries(Object.entries(args).filter(([key]) => !fields.includes(key) && key !== "files" && key !== "repo"));
  if (Object.keys(others).length) lines.push("", `Other settings: ${JSON.stringify(others)}`);
  let fileChars = 0;
  if (Array.isArray(args.files)) {
    const files = args.files as FileEntry[];
    lines.push("", showFiles ? `Files (${files.length}). Each file is published exactly as shown:` : `Files (${files.length}). Their contents are published as they are:`);
    for (const file of files) {
      if (file.delete === true) { lines.push(`--- ${String(file.path)} (deleted)`); continue; }
      const content = String(file.content ?? "");
      lines.push(`--- ${String(file.path)} (${Buffer.byteLength(content)} B)`);
      if (showFiles) { fileChars += content.length; lines.push(content); }
    }
  }
  return { text: lines.join("\n"), chars, fileChars };
}
